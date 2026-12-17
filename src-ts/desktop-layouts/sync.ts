import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  MAX_LAYOUT_INDEX_BYTES, MAX_LAYOUT_PROFILE_BYTES, nextLayoutRetry, parseLayoutIndex,
  parseLayoutProfile, selectLayoutCandidates, sha256,
  type LayoutIdentity, type LayoutIndex, type LayoutIndexEntry, type LayoutProfile, type LayoutRetry,
} from "./profile";

const CACHE_SCHEMA = "agent-bridge.desktop-layout-cache.v1";
const RETRY_BUDGET_MS = 60 * 60_000;
const REFRESH_INTERVAL_MS = 5 * 60_000;
const IO_TIMEOUT_MS = 15_000;
const INDEX_PATH = "/bridge/desktop-layouts/v1/index.json";
const PROFILE_PREFIX = "/bridge/desktop-layouts/v1";

export type LayoutPublicReader = (publisherAid: string, path: string, maxBytes: number, signal?: AbortSignal) => Promise<Uint8Array>;

export interface CachedLayoutCandidate {
  entry: LayoutIndexEntry;
  profile: LayoutProfile;
  sha256: string;
  source: "cache" | "network" | "builtin" | "local";
}

export interface LayoutSyncResult {
  status: "synced" | "cached" | "sync-pending" | "retry-wait" | "not-found";
  candidates: CachedLayoutCandidate[];
  indexRevision?: number;
  retry?: LayoutRetry;
  errorCode?: string;
  policies?: LayoutIndex["policies"];
}

export interface DesktopLayoutSyncOptions {
  dataDir: string;
  publisherAid: string;
  readPublic: LayoutPublicReader;
  now?: () => number;
  random?: () => number;
  refreshIntervalMs?: number;
}

interface SyncState {
  schema: typeof CACHE_SCHEMA;
  key: string;
  lastRefreshAt: number;
  retry?: LayoutRetry;
  lastErrorCode?: string;
  successfulHashes: string[];
  rejectedHashes?: string[];
}

interface Flight {
  controller: AbortController;
  promise: Promise<LayoutSyncResult>;
  waiters: number;
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  if (error && typeof error === "object" && "name" in error && error.name === "AbortError") return "ABORTED";
  if (error instanceof TypeError) return "NETWORK_ERROR";
  if ((error as { name?: string })?.name === "TimeoutError") return "TIMEOUT";
  return "LAYOUT_SYNC_FAILED";
}

function retryAfter(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("retryAfterMs" in error)) return undefined;
  const value = error.retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isTemporary(error: unknown): boolean {
  const code = errorCode(error);
  return code === "RATE_LIMITED" || code === "UPSTREAM_UNAVAILABLE" || code === "NETWORK_ERROR" || code === "TIMEOUT";
}

function sameIdentity(left: LayoutIdentity, right: LayoutIdentity): boolean {
  return left.pluginId === right.pluginId && left.desktopVersion === right.desktopVersion
    && left.platform === right.platform && left.channel === right.channel && left.language === right.language;
}

function stateIsValid(value: unknown, key: string): value is SyncState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  if (state.schema !== CACHE_SCHEMA || state.key !== key || !Number.isSafeInteger(state.lastRefreshAt) || Number(state.lastRefreshAt) < 0) return false;
  if (!Array.isArray(state.successfulHashes) || state.successfulHashes.some(item => typeof item !== "string" || !/^[a-f0-9]{64}$/.test(item))) return false;
  if (state.rejectedHashes !== undefined && (!Array.isArray(state.rejectedHashes) || state.rejectedHashes.length > 128 || state.rejectedHashes.some(item => typeof item !== "string" || !/^[a-f0-9]{64}$/.test(item)))) return false;
  if (state.lastErrorCode !== undefined && (typeof state.lastErrorCode !== "string" || state.lastErrorCode.length > 64)) return false;
  if (state.retry !== undefined) {
    const retry = state.retry as Record<string, unknown>;
    if (!retry || typeof retry !== "object" || !Number.isSafeInteger(retry.firstFailureAt) || !Number.isSafeInteger(retry.deadlineAt)
      || !Number.isSafeInteger(retry.nextAttemptAt) || !Number.isSafeInteger(retry.attempts) || Number(retry.attempts) < 1
      || typeof retry.lastCode !== "string" || retry.lastCode.length > 64
      || Number(retry.deadlineAt) <= Number(retry.firstFailureAt)) return false;
  }
  return true;
}

export class DesktopLayoutSynchronizer {
  private readonly flights = new Map<string, Flight>();
  private root?: Promise<string>;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly options: DesktopLayoutSyncOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  resolve(identity: LayoutIdentity, signal?: AbortSignal): Promise<LayoutSyncResult> {
    return this.run(identity, signal, false);
  }

  /** Owner 或本机管理入口显式重试时才开始新的退避预算。 */
  retry(identity: LayoutIdentity, signal?: AbortSignal): Promise<LayoutSyncResult> {
    return this.run(identity, signal, true);
  }

  async markSuccessful(identity: LayoutIdentity, profileHash: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(profileHash)) throw new Error("布局哈希无效");
    const key = this.key(identity);
    const state = await this.loadState(key);
    if (!state.successfulHashes.includes(profileHash)) {
      state.successfulHashes = [...state.successfulHashes, profileHash].slice(-32);
      await this.saveState(key, state);
    }
  }

  cancelAll(): void {
    for (const flight of this.flights.values()) flight.controller.abort(new DOMException("布局同步已停止", "AbortError"));
    this.flights.clear();
  }

  private run(identity: LayoutIdentity, signal: AbortSignal | undefined, resetRetry: boolean): Promise<LayoutSyncResult> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("布局同步已取消", "AbortError"));
    const key = this.key(identity);
    let flight = this.flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const created: Flight = { controller, waiters: 0, promise: Promise.resolve({ status: "sync-pending", candidates: [] }) };
      created.promise = this.sync(identity, key, controller.signal, resetRetry).finally(() => {
        if (this.flights.get(key) === created) this.flights.delete(key);
      });
      this.flights.set(key, created);
      flight = created;
    }
    return this.waitForFlight(flight, signal);
  }

  private waitForFlight(flight: Flight, signal?: AbortSignal): Promise<LayoutSyncResult> {
    flight.waiters++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        flight.waiters--;
      };
      const onAbort = (): void => {
        finish();
        if (flight.waiters === 0) flight.controller.abort(signal?.reason ?? new DOMException("布局同步已取消", "AbortError"));
        reject(signal?.reason ?? new DOMException("布局同步已取消", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      flight.promise.then(value => { if (!settled) { finish(); resolve(value); } }, error => { if (!settled) { finish(); reject(error); } });
    });
  }

  private async sync(identity: LayoutIdentity, key: string, signal: AbortSignal, resetRetry: boolean): Promise<LayoutSyncResult> {
    const state = await this.loadState(key);
    const now = this.now();
    if (resetRetry) state.retry = undefined;
    const cachedIndex = await this.loadIndex(key);
    const cachedCandidates = cachedIndex ? await this.loadCandidates(identity, key, cachedIndex, state.successfulHashes) : [];
    if (!resetRetry && state.retry) {
      if (now >= state.retry.deadlineAt) return this.result("sync-pending", cachedCandidates, cachedIndex, state.retry, "LAYOUT_PROFILE_SYNC_TIMEOUT");
      if (now < state.retry.nextAttemptAt) return this.result("retry-wait", cachedCandidates, cachedIndex, state.retry, state.lastErrorCode);
    }
    const refreshInterval = Math.max(0, this.options.refreshIntervalMs ?? REFRESH_INTERVAL_MS);
    if (!resetRetry && state.lastErrorCode && !state.retry && now - state.lastRefreshAt < refreshInterval) return this.result("sync-pending", cachedCandidates, cachedIndex, undefined, state.lastErrorCode);
    if (resetRetry) state.rejectedHashes = [];
    if (!resetRetry && cachedIndex && now - state.lastRefreshAt < refreshInterval && cachedCandidates.length) {
      return this.result("cached", cachedCandidates, cachedIndex);
    }

    try {
      const indexBytes = await this.readWithTimeout(this.options.publisherAid, INDEX_PATH, MAX_LAYOUT_INDEX_BYTES, signal, state.retry?.deadlineAt);
      let index: LayoutIndex;
      try { index = parseLayoutIndex(indexBytes, this.options.publisherAid); }
      catch (error) { throw Object.assign(error as Error, { code: "LAYOUT_INDEX_INVALID" }); }
      await this.saveIndex(key, indexBytes);
      state.lastRefreshAt = now;
      const entries = selectLayoutCandidates({ identity, index, previouslySuccessfulHashes: state.successfulHashes });
      const candidates: CachedLayoutCandidate[] = [];
      let transient: unknown;
      let permanentCode: string | undefined;
      for (const entry of entries) {
        if (state.rejectedHashes?.includes(entry.sha256)) { permanentCode ??= "LAYOUT_PROFILE_INVALID"; continue; }
        try {
          const candidate = await this.loadProfile(key, identity, entry);
          if (candidate) { candidates.push({ ...candidate, source: "cache" }); continue; }
          const path = `${PROFILE_PREFIX}${entry.path}`;
          const bytes = await this.readWithTimeout(this.options.publisherAid, path, MAX_LAYOUT_PROFILE_BYTES, signal, state.retry?.deadlineAt);
          const profile = this.validateProfile(bytes, identity, entry);
          await this.saveProfile(key, entry.sha256, bytes);
          candidates.push({ entry, profile, sha256: entry.sha256, source: "network" });
        } catch (error) {
          if (signal.aborted || errorCode(error) === "ABORTED") throw error;
          if (isTemporary(error)) transient ??= error;
          else {
            permanentCode ??= errorCode(error);
            state.rejectedHashes = [...new Set([...(state.rejectedHashes ?? []), entry.sha256])].slice(-128);
          }
        }
      }
      if (transient) {
        const retry = this.recordFailure(state, transient, now, resetRetry);
        state.lastErrorCode = errorCode(transient);
        await this.saveState(key, state);
        return this.result("sync-pending", candidates, index, retry, state.lastErrorCode);
      }
      state.retry = undefined;
      state.lastErrorCode = permanentCode;
      await this.saveState(key, state);
      if (!entries.length) return this.result("not-found", [], index, undefined, permanentCode);
      if (!candidates.length) return this.result("sync-pending", [], index, undefined, permanentCode ?? "LAYOUT_PROFILE_INVALID");
      return this.result("synced", candidates, index, undefined, permanentCode);
    } catch (error) {
      if (signal.aborted || errorCode(error) === "ABORTED") throw error;
      const code = errorCode(error);
      if (!isTemporary(error)) {
        state.retry = undefined;
        state.lastErrorCode = code;
        state.lastRefreshAt = now;
        await this.saveState(key, state);
        return this.result("sync-pending", cachedCandidates, cachedIndex, undefined, code);
      }
      const retry = this.recordFailure(state, error, now, resetRetry);
      state.lastErrorCode = code;
      await this.saveState(key, state);
      return this.result("sync-pending", cachedCandidates, cachedIndex, retry, code);
    }
  }

  private recordFailure(state: SyncState, error: unknown, now: number, reset: boolean): LayoutRetry | undefined {
    let retry = !reset ? state.retry : undefined;
    if (!retry || now >= retry.deadlineAt) {
      if (retry && !reset) return retry;
      retry = { firstFailureAt: now, deadlineAt: now + RETRY_BUDGET_MS, nextAttemptAt: now, attempts: 0, lastCode: errorCode(error) };
    }
    retry = { ...retry, attempts: retry.attempts + 1, lastCode: errorCode(error), nextAttemptAt: now };
    const next = nextLayoutRetry(retry, now, this.random(), retryAfter(error));
    if (next === undefined) {
      retry.nextAttemptAt = retry.deadlineAt;
      state.retry = retry;
      return retry;
    }
    retry.nextAttemptAt = next;
    state.retry = retry;
    return retry;
  }

  private async readWithTimeout(publisherAid: string, path: string, maxBytes: number, parent: AbortSignal, deadlineAt?: number): Promise<Uint8Array> {
    if (parent.aborted) throw parent.reason ?? new DOMException("布局同步已取消", "AbortError");
    const remaining = deadlineAt === undefined ? IO_TIMEOUT_MS : Math.min(IO_TIMEOUT_MS, deadlineAt - this.now());
    if (remaining <= 0) throw Object.assign(new Error("布局同步已到固定截止时间"), { code: "TIMEOUT" });
    const timeout = AbortSignal.timeout(remaining);
    const signal = AbortSignal.any([parent, timeout]);
    // 即使读取适配器未响应取消，也及时释放当前同步任务。
    return new Promise((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve().then(() => { signal.throwIfAborted(); return this.options.readPublic(publisherAid, path, maxBytes, signal); })
        .then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private validateProfile(bytes: Uint8Array, identity: LayoutIdentity, entry: LayoutIndexEntry): LayoutProfile {
    try {
    if (bytes.byteLength !== entry.size_bytes || sha256(bytes) !== entry.sha256) throw new Error("布局 profile 哈希或大小与索引不匹配");
    const profile = parseLayoutProfile(bytes, this.options.publisherAid);
    if (!sameIdentity(profile.identity, identity) && !sameIdentity(profile.identity, entry.identity)) throw new Error("布局 profile 身份与请求不匹配");
    if (!sameIdentity(profile.identity, entry.identity) || profile.revision !== entry.revision || profile.min_plugin_version !== entry.min_plugin_version) throw new Error("布局 profile 元数据与索引不匹配");
    return profile;
    } catch (error) { throw Object.assign(error as Error, { code: "LAYOUT_PROFILE_INVALID" }); }
  }

  private async loadCandidates(identity: LayoutIdentity, key: string, index: LayoutIndex, successfulHashes: readonly string[]): Promise<CachedLayoutCandidate[]> {
    const entries = selectLayoutCandidates({ identity, index, previouslySuccessfulHashes: successfulHashes });
    const result: CachedLayoutCandidate[] = [];
    for (const entry of entries) {
      const candidate = await this.loadProfile(key, identity, entry);
      if (candidate) result.push({ ...candidate, source: "cache" });
    }
    return result;
  }

  private async loadProfile(key: string, identity: LayoutIdentity, entry: LayoutIndexEntry): Promise<Omit<CachedLayoutCandidate, "source"> | undefined> {
    const file = await this.file(key, `profile-${entry.sha256}.json`);
    const bytes = await this.readBounded(file, MAX_LAYOUT_PROFILE_BYTES, true);
    if (!bytes) return undefined;
    try {
      const profile = this.validateProfile(bytes, identity, entry);
      return { entry, profile, sha256: entry.sha256 };
    } catch {
      await this.quarantine(file);
      return undefined;
    }
  }

  private async loadIndex(key: string): Promise<LayoutIndex | undefined> {
    const file = await this.file(key, "index.json");
    const bytes = await this.readBounded(file, MAX_LAYOUT_INDEX_BYTES, true);
    if (!bytes) return undefined;
    try { return parseLayoutIndex(bytes, this.options.publisherAid); }
    catch { await this.quarantine(file); return undefined; }
  }

  private async loadState(key: string): Promise<SyncState> {
    const file = await this.file(key, "state.json");
    const bytes = await this.readBounded(file, 32 * 1024, true);
    if (bytes) {
      try {
        const state: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (stateIsValid(state, key)) return state;
      } catch { /* 损坏状态隔离后建立不延长旧预算的空状态。 */ }
      await this.quarantine(file);
    }
    return { schema: CACHE_SCHEMA, key, lastRefreshAt: 0, successfulHashes: [] };
  }

  private async saveState(key: string, state: SyncState): Promise<void> {
    await this.writeAtomic(await this.file(key, "state.json"), new TextEncoder().encode(JSON.stringify(state)));
  }

  private async saveIndex(key: string, bytes: Uint8Array): Promise<void> {
    await this.writeAtomic(await this.file(key, "index.json"), bytes);
  }

  private async saveProfile(key: string, hash: string, bytes: Uint8Array): Promise<void> {
    await this.writeAtomic(await this.file(key, `profile-${hash}.json`), bytes);
  }

  private result(status: LayoutSyncResult["status"], candidates: CachedLayoutCandidate[], index?: LayoutIndex, retry?: LayoutRetry, errorCodeValue?: string): LayoutSyncResult {
    return { status, candidates, ...(index ? { indexRevision: index.revision, policies: structuredClone(index.policies) } : {}), ...(retry ? { retry: { ...retry } } : {}), ...(errorCodeValue ? { errorCode: errorCodeValue } : {}) };
  }

  private key(identity: LayoutIdentity): string {
    return sha256(new TextEncoder().encode(JSON.stringify({ publisherAid: this.options.publisherAid, identity })));
  }

  private async file(key: string, name: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(key) || !/^(?:index|state)\.json$|^profile-[a-f0-9]{64}\.json$/.test(name)) throw new Error("布局缓存文件名无效");
    const root = await this.cacheRoot();
    return join(root, `${key}.${name}`);
  }

  private async cacheRoot(): Promise<string> {
    this.root ??= this.initializeRoot();
    const root = await this.root;
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("桌面布局缓存目录被替换或不再是普通目录");
    return root;
  }

  private async initializeRoot(): Promise<string> {
    const base = await realpath(this.options.dataDir);
    const root = join(base, "desktop-layouts");
    try { await mkdir(root, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("桌面布局缓存目录不能是符号链接或普通文件");
    return root;
  }

  private async readBounded(file: string, maxBytes: number, quarantineInvalid: boolean): Promise<Uint8Array | undefined> {
    const root = await this.cacheRoot();
    if (dirname(file) !== root) throw new Error("布局缓存路径越出专用目录");
    let handle;
    try { handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      if (code === "ELOOP" && quarantineInvalid) { await this.quarantine(file); return undefined; }
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) {
        await handle.close(); handle = undefined;
        if (quarantineInvalid) await this.quarantine(file);
        return undefined;
      }
      return new Uint8Array(await handle.readFile());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP" && quarantineInvalid) { await this.quarantine(file); return undefined; }
      throw error;
    } finally { await handle?.close(); }
  }

  private async writeAtomic(file: string, bytes: Uint8Array): Promise<void> {
    const root = await this.cacheRoot();
    if (dirname(file) !== root) throw new Error("布局缓存路径越出专用目录");
    const temporary = join(root, `.layout-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close(); handle = undefined;
      const current = await lstat(file).catch(error => (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : Promise.reject(error));
      if (current?.isSymbolicLink()) throw new Error("拒绝替换符号链接形式的布局缓存");
      await rename(temporary, file);
    } finally {
      await handle?.close().catch(() => {});
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  private async quarantine(file: string): Promise<void> {
    const root = await this.cacheRoot();
    if (dirname(file) !== root) throw new Error("布局缓存路径越出专用目录");
    const info = await lstat(file).catch(error => (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : Promise.reject(error));
    if (!info) return;
    if (info.isSymbolicLink() || info.isFile()) await rename(file, join(root, `.corrupt-${randomUUID()}.json`));
    else throw new Error("布局缓存节点不是普通文件");
  }
}

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isValidAid } from "../aid-pattern";
import type { AunDesktopLayoutsPort } from "../plugins/aun/desktop-layouts";
import { compareDesktopVersion, LAYOUT_INDEX_SCHEMA, LAYOUT_SCHEMA, MAX_LAYOUT_PROFILE_BYTES, nextLayoutRetry, parseLayoutIdentity, parseLayoutIndex, parseLayoutProfile, sha256,
  type LayoutIdentity, type LayoutIndex, type LayoutIndexEntry, type LayoutOperation, type LayoutRelease, type LayoutRetry, type LayoutVerification } from "./profile";
import type { DesktopLayoutAdapter, DesktopLayoutVersions } from "./service";

export const DESKTOP_LAYOUT_PUBLISH_INDEX = "/bridge/desktop-layouts/v1/index.json";
const BUDGET = 3_600_000, MAX_STATE = 4 * 1024 * 1024;
const OPERATIONS: readonly LayoutOperation[] = ["chat", "new-session", "resume-session", "attachment", "interaction", "history"];
export type LayoutPublisherAdapter = DesktopLayoutAdapter;
export type LayoutPublishStage = "waiting-idle" | "awaiting-verification" | "verified" | "uploading" | "retry-wait" | "published" | "failed";
export interface LayoutCandidate {
  id: string; identity: LayoutIdentity; profileBytes: Uint8Array; profileHash: string;
  revision: number; sampledAt: number; sourceCommit: string; verification?: LayoutVerification;
}
export interface LayoutPublishRecord {
  id: string; publisherAid: string; pluginId: string; identity: LayoutIdentity; versions: DesktopLayoutVersions;
  stage: LayoutPublishStage; updatedAt: number; candidate?: Omit<LayoutCandidate, "profileBytes">;
  verificationId?: string; path?: string; errorCode?: string; retry?: LayoutRetry;
  pendingIndex?: LayoutIndex; expectedIndexRevision?: number;
  retryPhase?: "scan" | "publish";
}
export interface LayoutPublisherOptions {
  stateDir: string; publisherAid?: string; enabled?: boolean; adapters: ReadonlyMap<string, DesktopLayoutAdapter>;
  port?: () => AunDesktopLayoutsPort | undefined; pluginVersions?: ReadonlyMap<string, string>;
  sourceCommit?: string; now?: () => number; random?: () => number;
  /** 宿主核对本地真实执行及认证回包；不能只相信管理请求中的字段。 */
  verifyEvidence?: (verification: LayoutVerification) => Promise<boolean>;
}
const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  return JSON.stringify(value);
}
const sameIdentity = (a: LayoutIdentity, b: LayoutIdentity): boolean => canonical(a) === canonical(b);
type Target = Pick<LayoutIdentity, "pluginId" | "platform" | "channel" | "language">;
const sameTarget = (a: Target, b: Target): boolean => a.pluginId === b.pluginId && a.platform === b.platform && a.channel === b.channel && a.language === b.language;
const recordKey = (aid: string, identity: LayoutIdentity): string => sha256(encode([aid, canonical(identity)]));
function code(error: unknown): string {
  const value = (error as { code?: unknown })?.code;
  return typeof value === "string" && /^[A-Z0-9_]{1,64}$/.test(value) ? value : error instanceof TypeError ? "NETWORK_ERROR" : (error as { name?: string })?.name === "TimeoutError" ? "TIMEOUT" : "LAYOUT_PUBLISH_FAILED";
}
function temporary(error: unknown): boolean { return ["RATE_LIMITED", "UPSTREAM_UNAVAILABLE", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "TIMEOUT", "NETWORK_ERROR", "PUBLISH_CONFLICT"].includes(code(error)); }
const fault = (code: string, message: string, statusCode = 409): Error => Object.assign(new Error(message), { code, statusCode });

/** 候选、验收与上传共用持久账本；串行修改保证扫描不覆盖发布中的状态。 */
export class DesktopLayoutPublisher {
  private readonly records = new Map<string, LayoutPublishRecord>();
  private readonly candidates = new Map<string, Uint8Array>();
  private loaded?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private controller = new AbortController();
  constructor(private readonly options: LayoutPublisherOptions) {}
  close(): void { this.controller.abort(new DOMException("桌面布局发布已取消", "AbortError")); }
  private serial<T>(action: () => Promise<T>): Promise<T> { const next = this.queue.catch(() => {}).then(action); this.queue = next; return next; }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private signal(signal?: AbortSignal): AbortSignal { return signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal; }
  private enabled(): string { if (!this.options.enabled || !isValidAid(this.options.publisherAid)) throw fault("PUBLISH_DISABLED", "布局发布未启用或缺少发布 AID"); return this.options.publisherAid; }
  async state(): Promise<LayoutPublishRecord[]> { await this.queue.catch(() => {}); await this.load(); return structuredClone([...this.records.values()]); }
  async candidate(id: string): Promise<LayoutCandidate | undefined> { await this.load(); return this.getCandidate(id); }
  async authorize(release: LayoutRelease, publisherAid: string): Promise<boolean> {
    await this.load();
    if (!this.options.enabled || this.options.publisherAid !== publisherAid || this.controller.signal.aborted) return false;
    return [...this.records.values()].some(record => record.publisherAid === publisherAid && record.stage === "uploading" && record.verificationId === release.verificationRecordId
      && record.candidate?.profileHash === sha256(release.profileBytes) && canonical(record.pendingIndex) === canonical(release.index)
      && record.expectedIndexRevision === release.expectedIndexRevision && record.pendingIndex?.entries.some(entry => canonical(entry) === canonical(release.entry)));
  }
  private getCandidate(id: string): LayoutCandidate | undefined {
    const record = this.records.get(id), bytes = this.candidates.get(id);
    return record?.candidate && bytes ? { ...structuredClone(record.candidate), profileBytes: new Uint8Array(bytes) } : undefined;
  }

  scan(signal?: AbortSignal): Promise<void> { return this.serial(async () => {
    await this.load();
    if (!this.options.enabled || !this.options.publisherAid) return;
    const aid = this.enabled(), combined = this.signal(signal);
    for (const [pluginId, adapter] of this.options.adapters) {
      combined.throwIfAborted();
      const versions = await adapter.versions(combined);
      for (const identity of [versions.installed, versions.running]) if (identity && parseLayoutIdentity(identity).pluginId !== pluginId) throw fault("LAYOUT_IDENTITY_INVALID", "版本元数据来自其他插件");
      const known = versions.running ?? versions.installed;
      if (!known) continue;
      const id = recordKey(aid, known);
      let record = this.records.get(id);
      if (!record) {
        if (this.records.size >= 128) throw fault("LAYOUT_PUBLISH_LEDGER_FULL", "布局发布账本已满");
        record = { id, publisherAid: aid, pluginId, identity: known, versions, stage: "waiting-idle", updatedAt: this.now() };
        this.records.set(id, record);
      }
      record.versions = structuredClone(versions);
      if (record.retryPhase === "scan" && record.retry) {
        if (this.now() >= record.retry.deadlineAt) { record.stage = "failed"; record.errorCode = "LAYOUT_PUBLISH_TIMEOUT"; continue; }
        if (this.now() < record.retry.nextAttemptAt) continue;
      }
      if (["verified", "uploading", "retry-wait"].includes(record.stage)) {
        try { await this.publishRecord(record, combined); } catch (error) { if (combined.aborted) throw error; }
        continue;
      }
      if (record.stage === "failed") continue;
      if (versions.installed && versions.running && !sameIdentity(versions.installed, versions.running)) { record.errorCode = "DESKTOP_PROCESS_VERSION_STALE"; continue; }
      const inspection = await adapter.inspect(combined);
      if (inspection.state !== "idle") { record.errorCode = inspection.state === "busy" ? "DESKTOP_BUSY" : "CDP_UNAVAILABLE"; continue; }
      if (!sameIdentity(parseLayoutIdentity(inspection.identity), known)) { record.errorCode = "DESKTOP_PROCESS_VERSION_STALE"; continue; }
      if (!Object.keys(inspection.controls).length) { record.errorCode = "LAYOUT_CAPTURE_UNCONFIRMED"; continue; }
      const minVersion = this.options.pluginVersions?.get(pluginId) ?? "0.0.0", previous = this.getCandidate(id);
      if (previous) {
        const old = parseLayoutProfile(previous.profileBytes, aid);
        if (canonical(old.controls) === canonical(inspection.controls) && old.min_plugin_version === minVersion && previous.sourceCommit === (this.options.sourceCommit ?? "unknown")) { record.errorCode = undefined; continue; }
      }
      try {
        const index = await this.readIndex(combined);
        // 路径不包含平台或语言，同一插件及桌面版本的修订号必须共用命名空间。
        const revision = Math.max(0, previous?.revision ?? 0, ...index.entries.filter(entry => entry.identity.pluginId === known.pluginId && entry.identity.desktopVersion === known.desktopVersion).map(entry => entry.revision)) + 1;
        const bytes = encode({ schema: LAYOUT_SCHEMA, publisher_aid: aid, identity: known, revision, min_plugin_version: minVersion, controls: inspection.controls });
        parseLayoutProfile(bytes, aid); combined.throwIfAborted();
        this.candidates.set(id, bytes);
        record.candidate = { id, identity: structuredClone(known), profileHash: sha256(bytes), revision, sampledAt: this.now(), sourceCommit: this.options.sourceCommit ?? "unknown" };
        record.stage = "awaiting-verification"; record.verificationId = undefined; record.errorCode = undefined; record.retry = undefined; record.retryPhase = undefined; record.updatedAt = this.now();
      } catch (error) {
        if (combined.aborted) throw error;
        record.errorCode = code(error); record.retryPhase = "scan";
        const now = this.now();
        record.retry ??= { firstFailureAt: now, deadlineAt: now + BUDGET, nextAttemptAt: now, attempts: 0, lastCode: record.errorCode };
        record.retry.attempts++; record.retry.lastCode = record.errorCode;
        const next = temporary(error) ? nextLayoutRetry(record.retry, now, this.options.random?.() ?? Math.random(), (error as { retryAfterMs?: number }).retryAfterMs) : undefined;
        record.retry.nextAttemptAt = next ?? record.retry.deadlineAt;
        if (next === undefined) record.stage = "failed";
      }
    }
    await this.persist();
  }); }

  registerVerification(verification: LayoutVerification): Promise<string> { return this.serial(async () => {
    await this.load(); const aid = this.enabled();
    const value = verification as unknown as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["candidateHash", "identity", "operations", "sourceCommit", "peerAid", "peerRequestId", "resultReceivedAt"].includes(key))
      || !/^[a-f0-9]{64}$/.test(verification.candidateHash) || !/^[a-f0-9]{40}$/.test(verification.sourceCommit)
      || !isValidAid(verification.peerAid) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(verification.peerRequestId)
      || !Number.isSafeInteger(verification.resultReceivedAt) || verification.resultReceivedAt <= 0 || verification.resultReceivedAt > this.now()
      || !Array.isArray(verification.operations) || !verification.operations.length || new Set(verification.operations).size !== verification.operations.length || verification.operations.some(op => !OPERATIONS.includes(op))) throw fault("VERIFICATION_INVALID", "布局验收证据格式无效", 422);
    const identity = parseLayoutIdentity(verification.identity), id = recordKey(aid, identity), record = this.records.get(id), candidate = this.getCandidate(id);
    if (!record || !candidate) throw fault("CANDIDATE_NOT_FOUND", "布局候选不存在", 404);
    if (candidate.profileHash !== verification.candidateHash || candidate.sourceCommit !== verification.sourceCommit || verification.resultReceivedAt < candidate.sampledAt) throw fault("CANDIDATE_CHANGED", "布局候选哈希、源码或版本已改变");
    if (record.stage !== "awaiting-verification") throw fault("VERIFICATION_STATE_INVALID", "候选不处于待验收阶段");
    const adapter = this.options.adapters.get(identity.pluginId);
    if (!adapter || verification.operations.some(op => !adapter.operations.includes(op))) throw fault("VERIFICATION_INVALID", "验收操作超出插件支持范围", 422);
    if (!this.options.verifyEvidence || !await this.options.verifyEvidence(structuredClone(verification))) throw fault("VERIFICATION_EVIDENCE_MISSING", "缺少本地真实执行与认证 Peer 回包证据", 422);
    this.controller.signal.throwIfAborted();
    record.candidate!.verification = structuredClone(verification); record.verificationId = randomUUID(); record.stage = "verified"; record.updatedAt = this.now();
    await this.persist();
    return record.verificationId!;
  }); }

  publish(pluginId: string, signal?: AbortSignal): Promise<LayoutPublishRecord> { return this.serial(async () => {
    await this.load(); const aid = this.enabled();
    const records = [...this.records.values()].filter(record => record.pluginId === pluginId && record.publisherAid === aid && ["verified", "uploading", "retry-wait"].includes(record.stage));
    if (records.length !== 1) throw fault("VERIFICATION_REQUIRED", "布局候选尚未完成真实验收或待发布版本不唯一");
    await this.publishRecord(records[0], this.signal(signal)); return structuredClone(records[0]);
  }); }

  private async publishRecord(record: LayoutPublishRecord, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted(); const aid = this.enabled(), now = this.now();
    if (record.retry) {
      if (now >= record.retry.deadlineAt) { record.stage = "failed"; record.errorCode = "LAYOUT_PUBLISH_TIMEOUT"; await this.persist(); return; }
      if (now < record.retry.nextAttemptAt) return;
    }
    const candidate = this.getCandidate(record.id);
    if (!candidate?.verification || !record.verificationId || candidate.profileHash !== sha256(candidate.profileBytes)) throw fault("VERIFICATION_REQUIRED", "布局候选缺少有效验收");
    if (candidate.sourceCommit !== this.options.sourceCommit || !this.options.verifyEvidence || !await this.options.verifyEvidence(candidate.verification)) {
      record.stage = "awaiting-verification"; record.verificationId = undefined; record.pendingIndex = undefined; record.expectedIndexRevision = undefined;
      record.errorCode = "VERIFICATION_EVIDENCE_MISSING"; await this.persist(); return;
    }
    try {
      const adapter = this.options.adapters.get(record.pluginId);
      const versions = await adapter?.versions(signal);
      if (!adapter || !versions?.running || !sameIdentity(versions.running, candidate.identity) || versions.installed && !sameIdentity(versions.installed, candidate.identity)) {
        record.errorCode = "DESKTOP_PROCESS_VERSION_STALE"; await this.persist(); return;
      }
      const inspection = await adapter.inspect(signal);
      if (inspection.state !== "idle") { record.errorCode = inspection.state === "busy" ? "DESKTOP_BUSY" : "CDP_UNAVAILABLE"; await this.persist(); return; }
      const profile = parseLayoutProfile(candidate.profileBytes, aid);
      if (!sameIdentity(inspection.identity, candidate.identity) || canonical(profile.controls) !== canonical(inspection.controls)) {
        record.stage = "awaiting-verification"; record.verificationId = undefined; record.candidate!.verification = undefined;
        record.pendingIndex = undefined; record.expectedIndexRevision = undefined; record.errorCode = "CANDIDATE_CHANGED";
        await this.persist(); return;
      }
      const port = this.options.port?.();
      if (!port) throw fault("UPSTREAM_UNAVAILABLE", "AUN 布局端口尚未就绪");
      if (!record.pendingIndex) {
        const index = await this.readIndex(signal);
        const entry: LayoutIndexEntry = { identity: candidate.identity, path: "/" + candidate.identity.pluginId + "/" + candidate.identity.desktopVersion + "/r" + candidate.revision + "/layout.json", revision: candidate.revision, sha256: candidate.profileHash, size_bytes: candidate.profileBytes.byteLength, min_plugin_version: profile.min_plugin_version, status: "published", compatible_versions: [] };
        if (index.entries.some(item => item.path === entry.path && item.sha256 !== entry.sha256)) throw fault("PUBLISH_REVISION_CONFLICT", "布局修订已被使用，需要重新采集和验收");
        const entries = [...index.entries.filter(item => item.path !== entry.path), entry], oldPolicy = index.policies.find(policy => sameTarget(policy, candidate.identity));
        const latest = entries.filter(item => item.status === "published" && sameTarget(item.identity, candidate.identity)).reduce((version, item) => compareDesktopVersion(candidate.identity.pluginId, item.identity.desktopVersion, version) === 1 ? item.identity.desktopVersion : version, oldPolicy?.latest_verified_version ?? candidate.identity.desktopVersion);
        const { desktopVersion: _version, ...target } = candidate.identity;
        record.pendingIndex = { ...index, revision: index.revision + 1, entries, policies: [...index.policies.filter(policy => !sameTarget(policy, candidate.identity)), { ...target, latest_verified_version: latest, recommended_version: latest, ...(oldPolicy?.min_supported_version ? { min_supported_version: oldPolicy.min_supported_version } : {}) }] };
        parseLayoutIndex(encode(record.pendingIndex), aid); record.expectedIndexRevision = index.revision;
      }
      record.stage = "uploading"; record.updatedAt = now; await this.persist();
      const release: LayoutRelease = { entry: record.pendingIndex.entries.find(entry => entry.sha256 === candidate.profileHash)!, profileBytes: candidate.profileBytes, index: record.pendingIndex, expectedIndexRevision: record.expectedIndexRevision!, verificationRecordId: record.verificationId };
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(15_000, (record.retry?.deadlineAt ?? now + BUDGET) - now)));
      await port.publish(aid, release, AbortSignal.any([signal, timeout])); signal.throwIfAborted();
      record.stage = "published"; record.path = release.entry.path; record.errorCode = undefined; record.retry = undefined; record.retryPhase = undefined; record.pendingIndex = undefined; record.expectedIndexRevision = undefined; record.updatedAt = this.now();
      await this.persist();
    } catch (error) {
      if (signal.aborted) throw error;
      const when = this.now(), lastCode = code(error), retry = record.retry ?? { firstFailureAt: when, deadlineAt: when + BUDGET, nextAttemptAt: when, attempts: 0, lastCode };
      retry.attempts++; retry.lastCode = lastCode;
      const next = temporary(error) ? nextLayoutRetry(retry, when, this.options.random?.() ?? Math.random(), (error as { retryAfterMs?: number }).retryAfterMs) : undefined;
      record.retry = retry; record.retryPhase = "publish"; record.errorCode = lastCode; record.updatedAt = when;
      if (lastCode === "PUBLISH_CONFLICT") { record.pendingIndex = undefined; record.expectedIndexRevision = undefined; }
      record.stage = next === undefined ? "failed" : "retry-wait"; retry.nextAttemptAt = next ?? retry.deadlineAt;
      await this.persist(); throw error;
    }
  }

  private async readIndex(signal: AbortSignal): Promise<LayoutIndex> {
    const aid = this.enabled(), port = this.options.port?.();
    if (!port) throw fault("UPSTREAM_UNAVAILABLE", "AUN 布局端口未就绪");
    try { return parseLayoutIndex(await port.readPublic(aid, DESKTOP_LAYOUT_PUBLISH_INDEX, 128 * 1024, AbortSignal.any([signal, AbortSignal.timeout(15_000)])), aid); }
    catch (error) { if ((error as { code?: string }).code === "NOT_FOUND") return { schema: LAYOUT_INDEX_SCHEMA, publisher_aid: aid, revision: 0, entries: [], policies: [] }; throw error; }
  }
  private async load(): Promise<void> {
    this.loaded ??= (async () => {
      let data: Buffer;
      try { data = await readFile(join(this.options.stateDir, "desktop-layouts", "publisher.json")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      if (data.byteLength > MAX_STATE) throw new Error("桌面布局发布账本超过字节预算");
      const input = JSON.parse(data.toString("utf8"));
      if (input.schema !== "agent-bridge.desktop-layout-publisher.v1" || !Array.isArray(input.records) || input.records.length > 128 || !Array.isArray(input.candidates) || input.candidates.length > 128) throw new Error("桌面布局发布账本无效");
      for (const record of input.records as LayoutPublishRecord[]) {
        if (!isValidAid(record.publisherAid) || recordKey(record.publisherAid, parseLayoutIdentity(record.identity)) !== record.id || record.pluginId !== record.identity.pluginId || this.records.has(record.id)
          || !["waiting-idle", "awaiting-verification", "verified", "uploading", "retry-wait", "published", "failed"].includes(record.stage)) throw new Error("桌面布局发布记录无效");
        if (record.retry && (!Number.isSafeInteger(record.retry.firstFailureAt) || record.retry.deadlineAt !== record.retry.firstFailureAt + BUDGET || !Number.isFinite(record.retry.nextAttemptAt) || record.retry.nextAttemptAt > record.retry.deadlineAt || !Number.isSafeInteger(record.retry.attempts) || record.retry.attempts < 1)) throw new Error("桌面布局发布重试记录无效");
        this.records.set(record.id, record);
      }
      for (const item of input.candidates) {
        const record = this.records.get(item.id), bytes = typeof item.bytes === "string" ? new Uint8Array(Buffer.from(item.bytes, "base64")) : undefined;
        if (!record?.candidate || !bytes || bytes.byteLength > MAX_LAYOUT_PROFILE_BYTES || Buffer.from(bytes).toString("base64") !== item.bytes || sha256(bytes) !== record.candidate.profileHash || this.candidates.has(item.id)) throw new Error("桌面布局候选字节无效");
        const profile = parseLayoutProfile(bytes, record.publisherAid);
        if (!sameIdentity(profile.identity, record.identity) || profile.revision !== record.candidate.revision) throw new Error("桌面布局候选版本不匹配");
        this.candidates.set(item.id, bytes);
      }
      if ([...this.records.values()].some(record => record.candidate && !this.candidates.has(record.id))) throw new Error("桌面布局发布账本缺少候选字节");
    })(); return this.loaded;
  }
  private async persist(): Promise<void> {
    const bytes = encode({ schema: "agent-bridge.desktop-layout-publisher.v1", records: [...this.records.values()], candidates: [...this.candidates].map(([id, value]) => ({ id, bytes: Buffer.from(value).toString("base64") })) });
    if (bytes.byteLength > MAX_STATE) throw new Error("桌面布局发布账本已满");
    const dir = join(this.options.stateDir, "desktop-layouts"); await mkdir(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, "publisher.json"), temporary = target + "." + randomUUID() + ".tmp";
    try { await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" }); await rename(temporary, target); } finally { await rm(temporary, { force: true }); }
  }
}

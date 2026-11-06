import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

export type AbilityOperationState = "pending_confirmation" | "executing" | "succeeded" | "failed" | "unknown";
const confirmationLifetimeMs = 12 * 60 * 60 * 1000;

export interface AbilityOperationInput {
  providerAid: string;
  authenticatedCaller: string;
  operationId: string;
  callId: string;
  path: string;
  definitionId: string;
  params: Record<string, unknown>;
  effects: string[];
  executionTarget: Record<string, unknown>;
  dedupeRetentionSeconds: number;
  expiresAt: number;
  async?: boolean;
}

export interface AbilityOperationEntry extends AbilityOperationInput {
  key: string;
  fingerprint: string;
  confirmationFingerprint: string;
  confirmationExpiresAt: number;
  state: AbilityOperationState;
  createdAt: number;
  updatedAt: number;
  retainUntil: number;
  /** 保存完整协议响应，回投失败时只重投，不重跑 handler。 */
  result?: Record<string, unknown>;
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function canonical(value: unknown, parents = new Set<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (!value || typeof value !== "object" || parents.has(value)) throw failure("params_invalid", "操作数据必须是有效 JSON");
  parents.add(value);
  try {
    if (Array.isArray(value)) return `[${Array.from(value, item => canonical(item, parents)).join(",")}]`;
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw failure("params_invalid", "操作数据必须是普通 JSON 对象");
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key], parents)}`).join(",")}}`;
  } finally { parents.delete(value); }
}

function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }

export function abilityOperationKey(input: Pick<AbilityOperationInput, "providerAid" | "authenticatedCaller" | "operationId">): string {
  return digest([input.providerAid, input.authenticatedCaller, input.operationId]);
}

function operationFingerprint(input: AbilityOperationInput): string {
  return digest({ providerAid: input.providerAid, authenticatedCaller: input.authenticatedCaller, operationId: input.operationId,
    path: input.path, definitionId: input.definitionId, params: input.params, effects: input.effects, executionTarget: input.executionTarget, async: input.async ?? false });
}

function confirmationFingerprint(input: AbilityOperationInput, fingerprint: string, confirmationExpiresAt: number): string {
  return digest({ key: abilityOperationKey(input), fingerprint, expiresAt: input.expiresAt, confirmationExpiresAt });
}

function legacyConfirmationFingerprint(input: AbilityOperationInput, fingerprint: string): string {
  return digest({ key: abilityOperationKey(input), fingerprint, expiresAt: input.expiresAt });
}

function validateInput(input: AbilityOperationInput): void {
  for (const field of ["providerAid", "authenticatedCaller", "operationId", "callId", "path", "definitionId"] as const) {
    if (typeof input[field] !== "string" || !input[field] || input[field].length > 512 || /[\u0000-\u001f\u007f]/.test(input[field])) throw failure("params_invalid", `操作字段 ${field} 无效`);
  }
  if (!input.params || typeof input.params !== "object" || Array.isArray(input.params)
    || !input.executionTarget || typeof input.executionTarget !== "object" || Array.isArray(input.executionTarget)
    || !Array.isArray(input.effects) || !input.effects.length || !input.effects.every(item => typeof item === "string" && item.length > 0)
    || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0
    || !Number.isSafeInteger(input.dedupeRetentionSeconds) || input.dedupeRetentionSeconds <= 0
    || !Number.isSafeInteger(input.dedupeRetentionSeconds * 1000)
    || (input.async !== undefined && typeof input.async !== "boolean")) throw failure("params_invalid", "操作契约、参数或过期时间无效");
  if (Buffer.byteLength(canonical(input.params)) > 256 * 1024) throw failure("params_invalid", "操作参数超过 256 KiB");
  canonical(input.executionTarget);
}

function response(entry: AbilityOperationEntry, code: string, message: string, executionState = "not_executed"): Record<string, unknown> {
  return { type: "ability", role: "result", call_id: entry.callId, operation_id: entry.operationId, ability_path: entry.path, definition_id: entry.definitionId,
    ok: false, execution_state: executionState, error: { code, message } };
}

function validEntry(value: unknown): value is AbilityOperationEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as AbilityOperationEntry;
  const legacy = raw.confirmationExpiresAt === undefined;
  const entry = legacy ? { ...raw, confirmationExpiresAt: raw.expiresAt } : raw;
  try {
    validateInput(entry);
    if (entry.key !== abilityOperationKey(entry) || entry.fingerprint !== operationFingerprint(entry)
      || !Number.isSafeInteger(entry.confirmationExpiresAt) || entry.confirmationExpiresAt <= 0
      || entry.confirmationFingerprint !== (legacy ? legacyConfirmationFingerprint(entry, entry.fingerprint) : confirmationFingerprint(entry, entry.fingerprint, entry.confirmationExpiresAt))
      || !["pending_confirmation", "executing", "succeeded", "failed", "unknown"].includes(entry.state)
      || ![entry.createdAt, entry.updatedAt, entry.retainUntil].every(Number.isSafeInteger)
      || entry.createdAt < 0 || entry.updatedAt < entry.createdAt || entry.retainUntil < entry.createdAt + entry.dedupeRetentionSeconds * 1000) return false;
    if (["succeeded", "failed", "unknown"].includes(entry.state) && (!entry.result || typeof entry.result !== "object" || Array.isArray(entry.result))) return false;
    if (["pending_confirmation", "executing"].includes(entry.state) && entry.result !== undefined) return false;
    if (entry.result !== undefined) canonical(entry.result);
    return true;
  } catch { return false; }
}

export class AbilityOperationStore {
  private entries = new Map<string, AbilityOperationEntry>();
  private writes: Promise<unknown> = Promise.resolve();
  private constructor(private readonly file: string, private readonly now: () => number) {}

  static async open(file: string, options: { now?: () => number } = {}): Promise<AbilityOperationStore> {
    const store = new AbilityOperationStore(file, options.now ?? Date.now);
    let raw: string;
    try { raw = await readFile(file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return store; throw error; }
    let snapshot: { version?: unknown; entries?: unknown };
    try { snapshot = JSON.parse(raw); }
    catch { throw failure("operation_store_corrupt", "操作账本损坏，已停止新的执行"); }
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.entries) || !snapshot.entries.every(validEntry)) throw failure("operation_store_corrupt", "操作账本格式无效，已停止新的执行");
    let migrated = false;
    for (const saved of snapshot.entries) {
      const legacy = saved.confirmationExpiresAt === undefined;
      const entry: AbilityOperationEntry = legacy ? { ...saved, confirmationExpiresAt: saved.expiresAt,
        confirmationFingerprint: confirmationFingerprint(saved, saved.fingerprint, saved.expiresAt) } : saved;
      if (store.entries.has(entry.key)) throw failure("operation_store_corrupt", "操作账本含重复幂等键");
      const legacyExpired = (entry.result?.error as Record<string, unknown> | undefined)?.code === "expired";
      if (legacyExpired) {
        const result = structuredClone(entry.result!);
        result.error = { ...(result.error as Record<string, unknown>), code: "message_expired" };
        store.entries.set(entry.key, { ...entry, result });
        migrated = true;
      } else store.entries.set(entry.key, entry);
      migrated ||= legacy;
    }
    if (migrated) await store.persist(new Map(store.entries));
    await store.interruptExecuting();
    return store;
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.writes.catch(() => undefined).then(run);
    this.writes = next;
    return next;
  }

  private async persist(next: Map<string, AbilityOperationEntry>): Promise<void> {
    const directory = dirname(this.file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    const data = `${JSON.stringify({ version: 1, entries: [...next.values()] })}\n`;
    try {
      const handle = await open(temp, "wx", 0o600);
      try { await handle.writeFile(data, "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temp, this.file);
      this.entries = next;
    } finally { await rm(temp, { force: true }); }
  }

  private expirePending(entries: Map<string, AbilityOperationEntry>, now: number): { entries: Map<string, AbilityOperationEntry>; changed: boolean } {
    const next = new Map(entries);
    let changed = false;
    for (const entry of entries.values()) {
      if (entry.state !== "pending_confirmation" || now < entry.confirmationExpiresAt) continue;
      next.set(entry.key, { ...entry, state: "failed", updatedAt: Math.max(entry.updatedAt, now),
        retainUntil: Math.max(entry.retainUntil, now + entry.dedupeRetentionSeconds * 1000),
        result: response(entry, "confirmation_expired", "Owner 确认申请已过期，不会执行") });
      changed = true;
    }
    return { entries: next, changed };
  }

  draft(input: AbilityOperationInput): Promise<{ created: boolean; entry: AbilityOperationEntry }> {
    return this.serial(async () => {
      validateInput(input);
      const copied = JSON.parse(canonical(input)) as AbilityOperationInput;
      const key = abilityOperationKey(copied);
      const fingerprint = operationFingerprint(copied);
      const now = this.now();
      const expired = this.expirePending(this.entries, now);
      const next = new Map([...expired.entries].filter(([, item]) => !["succeeded", "failed"].includes(item.state) || item.retainUntil > now));
      const existing = next.get(key);
      if (existing) {
        if (expired.changed) await this.persist(next);
        if (existing.fingerprint !== fingerprint) throw failure("idempotency_conflict", "相同 operation_id 的请求内容已改变");
        return { created: false, entry: structuredClone(existing) };
      }
      const retainUntil = now + copied.dedupeRetentionSeconds * 1000;
      const confirmationExpiresAt = now + confirmationLifetimeMs;
      if (!Number.isSafeInteger(retainUntil) || !Number.isSafeInteger(confirmationExpiresAt)) throw failure("params_invalid", "操作保留期无效");
      const entry: AbilityOperationEntry = { ...copied, key, fingerprint, confirmationExpiresAt, confirmationFingerprint: confirmationFingerprint(copied, fingerprint, confirmationExpiresAt),
        state: "pending_confirmation", createdAt: now, updatedAt: now, retainUntil };
      next.set(key, entry);
      await this.persist(next);
      return { created: true, entry: structuredClone(entry) };
    });
  }

  approve(key: string, fingerprint: string): Promise<{ started: boolean; entry: AbilityOperationEntry }> {
    return this.confirm(key, fingerprint, true);
  }

  reject(key: string, fingerprint: string): Promise<{ started: boolean; entry: AbilityOperationEntry }> {
    return this.confirm(key, fingerprint, false);
  }

  private confirm(key: string, fingerprint: string, approve: boolean): Promise<{ started: boolean; entry: AbilityOperationEntry }> {
    return this.serial(async () => {
      const expired = this.expirePending(this.entries, this.now());
      if (expired.changed) await this.persist(expired.entries);
      const existing = this.entries.get(key);
      if (!existing) throw failure("operation_not_found", "操作记录不存在");
      if (existing.confirmationFingerprint !== fingerprint) throw failure("confirmation_mismatch", "确认内容与原请求不一致");
      if (existing.state !== "pending_confirmation") return { started: false, entry: structuredClone(existing) };
      const now = this.now();
      const confirmationExpired = now >= existing.confirmationExpiresAt;
      const messageExpired = now >= existing.expiresAt;
      const started = approve && !confirmationExpired && !messageExpired;
      const entry: AbilityOperationEntry = { ...existing, state: started ? "executing" : "failed", updatedAt: Math.max(existing.updatedAt, now),
        retainUntil: Math.max(existing.retainUntil, now + existing.dedupeRetentionSeconds * 1000),
        ...(!started ? { result: confirmationExpired ? response(existing, "confirmation_expired", "Owner 确认申请已过期，不会执行") : approve && messageExpired ? response(existing, "message_expired", "调用已超过最晚启动时间") : response(existing, "user_denied", "Owner 已拒绝本次调用") } : {}) };
      const next = new Map(this.entries); next.set(key, entry);
      await this.persist(next);
      return { started, entry: structuredClone(entry) };
    });
  }

  finish(key: string, state: "succeeded" | "failed", result: Record<string, unknown>): Promise<AbilityOperationEntry> {
    return this.serial(async () => {
      const existing = this.entries.get(key);
      if (!existing) throw failure("operation_not_found", "操作记录不存在");
      if (existing.state !== "executing") throw failure("operation_not_executing", "只有本次已批准执行的操作可以保存结果");
      if (!result || typeof result !== "object" || Array.isArray(result)) throw failure("result_invalid", "操作结果必须是 JSON 对象");
      const saved = JSON.parse(canonical(result)) as Record<string, unknown>;
      if (Buffer.byteLength(canonical(saved)) > 512 * 1024) throw failure("result_invalid", "操作结果超过 512 KiB");
      const now = this.now();
      const entry: AbilityOperationEntry = { ...existing, state, updatedAt: Math.max(existing.updatedAt, now), retainUntil: Math.max(existing.retainUntil, now + existing.dedupeRetentionSeconds * 1000),
        result: { ...saved, type: "ability", role: "result", call_id: existing.callId, operation_id: existing.operationId, ability_path: existing.path, definition_id: existing.definitionId } };
      const next = new Map(this.entries); next.set(key, entry);
      await this.persist(next);
      return structuredClone(entry);
    });
  }

  replay(key: string, callId: string): Promise<AbilityOperationEntry | undefined> {
    return this.serial(async () => {
      if (typeof callId !== "string" || !callId || callId.length > 512 || /[\u0000-\u001f\u007f]/.test(callId)) throw failure("params_invalid", "调用关联标识无效");
      const expired = this.expirePending(this.entries, this.now());
      if (expired.changed) await this.persist(expired.entries);
      const existing = this.entries.get(key);
      if (!existing) return undefined;
      const entry = structuredClone(existing);
      entry.callId = callId;
      if (entry.result) entry.result.call_id = callId;
      return entry;
    });
  }

  get(key: string): Promise<AbilityOperationEntry | undefined> {
    return this.serial(async () => {
      const expired = this.expirePending(this.entries, this.now());
      if (expired.changed) await this.persist(expired.entries);
      const entry = this.entries.get(key);
      return entry ? structuredClone(entry) : undefined;
    });
  }

  interruptExecuting(): Promise<void> {
    return this.serial(async () => {
      const executing = [...this.entries.values()].filter(entry => entry.state === "executing");
      if (!executing.length) return;
      const next = new Map(this.entries);
      for (const entry of executing) next.set(entry.key, { ...entry, state: "unknown", updatedAt: Math.max(entry.updatedAt, this.now()), result: response(entry, "execution_unknown", "执行曾被中断，必须先核对结果，不会自动重试", "unknown") });
      await this.persist(next);
    });
  }

  pending(): Promise<AbilityOperationEntry[]> {
    return this.serial(async () => {
      const expired = this.expirePending(this.entries, this.now());
      if (expired.changed) await this.persist(expired.entries);
      return [...this.entries.values()].filter(entry => entry.state === "pending_confirmation").map(entry => structuredClone(entry));
    });
  }

  invalidateProvider(providerAid: string, code = "provider_invalidated", message = "Provider 发布或 Owner policy 已改变，本次调用不会执行"): Promise<number> {
    return this.serial(async () => {
      if (typeof providerAid !== "string" || !providerAid || typeof code !== "string" || !code || typeof message !== "string" || !message) throw failure("params_invalid", "Provider 失效参数无效");
      const now = this.now();
      const expired = this.expirePending(this.entries, now);
      const next = expired.entries;
      let invalidated = 0;
      for (const entry of next.values()) {
        if (entry.providerAid !== providerAid || entry.state !== "pending_confirmation") continue;
        next.set(entry.key, { ...entry, state: "failed", updatedAt: Math.max(entry.updatedAt, now),
          retainUntil: Math.max(entry.retainUntil, now + entry.dedupeRetentionSeconds * 1000),
          result: response(entry, code, message) });
        invalidated++;
      }
      if (invalidated || expired.changed) await this.persist(next);
      return invalidated;
    });
  }
}

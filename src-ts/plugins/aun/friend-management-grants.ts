import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isValidAid } from "../../aid-pattern";
import type { FriendBinding } from "./friends";

type Guard = () => void | Promise<void>;
type Source = "friend" | "binding" | "manual" | "legacy";
type ManagementState = "revoked" | "retained" | "none" | "not_applicable";
export interface FriendManagementResult { managementState: ManagementState; reason?: string; }
export interface FriendManagementSnapshot {
  ownerAid: string; association: string; revision: string; allowedPeers: string[]; allowedAgents: string[]; ready: boolean;
}
export interface FriendManagementPort {
  snapshot(binding: FriendBinding): Promise<FriendManagementSnapshot>;
  patch(binding: FriendBinding, expectedRevision: string, peers: string[], guard: Guard): Promise<FriendManagementSnapshot>;
  generation(binding: FriendBinding, peer: string): number | Promise<number>;
}
interface Grant {
  source: Source; sourceId: string; contactGeneration: number; allowedAgents: string[];
  phase: "intent" | "applied" | "revoking" | "revoked"; error?: string;
}
interface Operation {
  kind: "revoke" | "invalidate"; phase: "intent" | "completed"; generation?: number; source?: Source; sourceId?: string;
  result?: FriendManagementResult; error?: string;
}
interface Record {
  binding: FriendBinding; peer: string; grants: Grant[]; revokedThrough?: number; operation?: Operation;
}
interface ManualOperation {
  binding: FriendBinding; expectedRevision: string; beforePeers: string[]; peers: string[]; previous: Record[];
  phase: "intent" | "completed" | "cancelled"; error?: string;
}
interface State { schemaVersion: 1; records: Record[]; manualOperations?: ManualOperation[]; }

const maximumRecords = 8192, maximumGrants = 256, maximumBytes = 16 * 1024 * 1024;
const object = (value: unknown): value is { [key: string]: any } => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const fields = (value: object, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 8192 && value.every(text) && new Set(value).size === value.length;
const active = (grant: Grant) => grant.phase === "intent" || grant.phase === "applied";
const same = (left: string[], right: string[]) => left.length === right.length && left.every(value => right.includes(value));
const key = (binding: FriendBinding, peer: string) => JSON.stringify([binding.aid, binding.pluginId, binding.ownerAid, binding.relationVersion, binding.association, peer]);
const sourceKey = (grant: Grant) => JSON.stringify([grant.source, grant.sourceId]);

export class FriendManagementError extends Error { constructor(readonly code: string, message: string) { super(message); } }
export class BindingPeerWriteConflict extends Error {
  readonly statusCode = 409;
}
function failure(code: string, message: string): never { throw new FriendManagementError(code, message); }
function validBinding(value: unknown): value is FriendBinding {
  return object(value) && fields(value, ["aid", "pluginId", "ownerAid", "relationVersion", "association", "canApprove"])
    && isValidAid(value.aid) && isValidAid(value.ownerAid) && text(value.pluginId) && integer(value.relationVersion) && value.relationVersion > 0
    && text(value.association) && typeof value.canApprove === "boolean";
}
function validGrant(value: unknown): value is Grant {
  return object(value) && fields(value, ["source", "sourceId", "contactGeneration", "allowedAgents", "phase", "error"])
    && ["friend", "binding", "manual", "legacy"].includes(value.source) && text(value.sourceId) && integer(value.contactGeneration)
    && strings(value.allowedAgents) && ["intent", "applied", "revoking", "revoked"].includes(value.phase)
    && (value.error === undefined || typeof value.error === "string" && value.error.length <= 4096)
    && (value.source !== "legacy" || value.sourceId === "existing" && value.contactGeneration === 0);
}
function validOperation(value: unknown): value is Operation {
  if (!object(value) || !fields(value, ["kind", "phase", "generation", "source", "sourceId", "result", "error"])
    || !["revoke", "invalidate"].includes(value.kind) || !["intent", "completed"].includes(value.phase)
    || value.error !== undefined && (typeof value.error !== "string" || value.error.length > 4096)) return false;
  if (value.kind === "revoke" ? !integer(value.generation) || value.source !== undefined || value.sourceId !== undefined
    : value.generation !== undefined || !["binding", "manual", "legacy"].includes(value.source) || !text(value.sourceId)) return false;
  return value.phase === "completed" ? object(value.result) && fields(value.result, ["managementState", "reason"])
    && ["revoked", "retained", "none"].includes(value.result.managementState)
    && (value.result.reason === undefined || text(value.result.reason)) : value.result === undefined;
}
function validRecord(value: unknown): value is Record {
  if (!object(value) || !fields(value, ["binding", "peer", "grants", "revokedThrough", "operation"])
    || !validBinding(value.binding) || value.binding.pluginId !== "manager" || !isValidAid(value.peer) || value.peer === value.binding.aid
    || !Array.isArray(value.grants) || value.grants.length > maximumGrants || !value.grants.every(validGrant)
    || new Set(value.grants.map(sourceKey)).size !== value.grants.length
    || value.revokedThrough !== undefined && !integer(value.revokedThrough)
    || value.operation !== undefined && !validOperation(value.operation)) return false;
  if (value.grants.some((grant: Grant) => grant.source === "friend" && active(grant) && value.revokedThrough !== undefined && grant.contactGeneration <= value.revokedThrough)) return false;
  if (value.operation?.kind === "revoke" && (value.revokedThrough === undefined || value.operation.generation! > value.revokedThrough)) return false;
  return true;
}
function validManual(value: unknown): value is ManualOperation {
  return object(value) && fields(value, ["binding", "expectedRevision", "beforePeers", "peers", "previous", "phase", "error"])
    && validBinding(value.binding) && value.binding.pluginId === "manager" && text(value.expectedRevision)
    && strings(value.beforePeers) && strings(value.peers) && [...value.beforePeers, ...value.peers].every(peer => isValidAid(peer) && peer !== value.binding.aid)
    && Array.isArray(value.previous) && value.previous.length <= maximumRecords && value.previous.every((record: unknown) => validRecord(record)
      && key(record.binding, record.peer) === key(value.binding, record.peer))
    && new Set(value.previous.map((record: Record) => record.peer)).size === value.previous.length
    && ["intent", "completed", "cancelled"].includes(value.phase)
    && (value.error === undefined || typeof value.error === "string" && value.error.length <= 4096);
}
function manualReferences(state: State): boolean {
  return (state.manualOperations ?? []).every(operation => operation.phase !== "intent" || operation.peers.every(peer =>
    state.records.some(record => key(record.binding, record.peer) === key(operation.binding, peer)
      && record.grants.some(grant => grant.source === "manual" && grant.sourceId === "config" && grant.phase === "intent"))));
}

/** 调用者已持有顶层关系串行器，本模块不递归获取关系锁。 */
export class FriendManagementGrants {
  private state: State = { schemaVersion: 1, records: [] };
  private durable: State = structuredClone(this.state);
  constructor(private readonly root: string, private readonly port: FriendManagementPort) {}
  private path(): string { return join(this.root, "friend-management-grants.json"); }
  async load(): Promise<void> {
    let raw: string;
    try { raw = await readFile(this.path(), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.state = { schemaVersion: 1, records: [] }; this.durable = structuredClone(this.state); return; } throw error; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { failure("CONTACT_MANAGEMENT_STORE_INVALID", "管理授权来源账本不是有效 JSON"); }
    if (Buffer.byteLength(raw) > maximumBytes || !object(parsed) || !fields(parsed, ["schemaVersion", "records", "manualOperations"])
      || parsed.schemaVersion !== 1 || !Array.isArray(parsed.records) || parsed.records.length > maximumRecords
      || !parsed.records.every(validRecord) || new Set(parsed.records.map((record: Record) => key(record.binding, record.peer))).size !== parsed.records.length
      || parsed.manualOperations !== undefined && (!Array.isArray(parsed.manualOperations) || parsed.manualOperations.length > maximumRecords
        || !parsed.manualOperations.every(validManual) || new Set(parsed.manualOperations.map((operation: ManualOperation) => key(operation.binding, ""))).size !== parsed.manualOperations.length)
      || !manualReferences(parsed as unknown as State)) {
      failure("CONTACT_MANAGEMENT_STORE_INVALID", "管理授权来源账本的记录、阶段或关联无效");
    }
    this.state = parsed as unknown as State;
    this.durable = structuredClone(this.state);
  }
  private async save(): Promise<void> {
    try {
      if (this.state.records.length > maximumRecords || this.state.records.some(record => !validRecord(record))
        || this.state.manualOperations?.some(operation => !validManual(operation)) || !manualReferences(this.state)) failure("CONTACT_MANAGEMENT_CAPACITY", "管理授权来源记录无效或已达容量上限");
      const next = structuredClone(this.state), raw = `${JSON.stringify(next)}\n`;
      if (Buffer.byteLength(raw) > maximumBytes) failure("CONTACT_MANAGEMENT_CAPACITY", "管理授权来源账本已达容量上限");
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const temporary = `${this.path()}.${randomUUID()}.tmp`;
      try {
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(raw); await file.sync(); } finally { await file.close(); }
        await rename(temporary, this.path());
        this.durable = next;
      } finally { await rm(temporary, { force: true }); }
    } catch (error) { this.state = structuredClone(this.durable); throw error; }
  }
  private assertInput(binding: FriendBinding, peer: string): void {
    if (!validBinding(binding) || !isValidAid(peer) || peer === binding.aid) failure("CONTACT_MANAGEMENT_INVALID", "管理授权的身份、联系人或关联无效");
  }
  private find(binding: FriendBinding, peer: string): Record | undefined { return this.state.records.find(record => key(record.binding, record.peer) === key(binding, peer)); }
  private record(binding: FriendBinding, peer: string): Record {
    let record = this.find(binding, peer);
    if (!record) { record = { binding: structuredClone(binding), peer, grants: [] }; this.state.records.push(record); }
    return record;
  }
  private async snapshot(binding: FriendBinding, guard: Guard): Promise<FriendManagementSnapshot> {
    await guard();
    const snapshot = await this.port.snapshot(binding);
    if (!object(snapshot) || !isValidAid(snapshot.ownerAid) || !text(snapshot.association) || !text(snapshot.revision)
      || !strings(snapshot.allowedPeers) || snapshot.allowedPeers.some(peer => !isValidAid(peer)) || !strings(snapshot.allowedAgents) || typeof snapshot.ready !== "boolean") {
      failure("CONTACT_MANAGEMENT_UNCONFIRMED", "manager 管理名单回读格式无效");
    }
    if (snapshot.ownerAid !== binding.ownerAid || snapshot.association !== binding.association) failure("CONTACT_MANAGEMENT_INVALIDATED", "管理授权期间 Owner 或关联已变化");
    await guard(); return snapshot;
  }
  private async takeover(binding: FriendBinding, snapshot: FriendManagementSnapshot): Promise<void> {
    let changed = false;
    for (const peer of snapshot.allowedPeers) {
      const record = this.record(binding, peer);
      if (record.grants.some(grant => active(grant) || grant.phase === "revoking") || record.operation?.phase === "intent") continue;
      const legacy = record.grants.find(grant => grant.source === "legacy");
      if (legacy) legacy.phase = "applied";
      else record.grants.push({ source: "legacy", sourceId: "existing", contactGeneration: 0, allowedAgents: [...snapshot.allowedAgents], phase: "applied" });
      changed = true;
    }
    if (changed) await this.save();
  }
  private async generation(record: Record): Promise<number> {
    const value = await this.port.generation(record.binding, record.peer);
    if (!integer(value)) failure("CONTACT_MANAGEMENT_UNCONFIRMED", "联系人代次回读无效");
    return value;
  }
  private note(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 4096); }
  private async writePeers(record: Record, snapshot: FriendManagementSnapshot, peers: string[], guard: Guard): Promise<FriendManagementSnapshot> {
    await guard();
    await this.port.patch(record.binding, snapshot.revision, peers, guard);
    const verified = await this.snapshot(record.binding, guard);
    if (!same(verified.allowedAgents, snapshot.allowedAgents)) failure("CONTACT_MANAGEMENT_INVALIDATED", "管理授权写入期间桌面范围已变化");
    if (!verified.ready || !same(verified.allowedPeers, peers)) {
      failure("CONTACT_MANAGEMENT_UNCONFIRMED", "manager 管理名单保存后回读或就绪状态未确认");
    }
    return verified;
  }
  private async apply(record: Record, grant: Grant, guard: Guard): Promise<void> {
    try {
      let snapshot = await this.snapshot(record.binding, guard);
      if (!same(grant.allowedAgents, snapshot.allowedAgents) || grant.source === "friend"
        && (await this.generation(record) !== grant.contactGeneration || record.revokedThrough !== undefined && grant.contactGeneration <= record.revokedThrough)) {
        grant.phase = "revoking"; await this.save();
        await this.cleanup(record, guard);
        failure("CONTACT_MANAGEMENT_INVALIDATED", "好友管理授权的关系代次或桌面范围已变化，旧任务已终止");
      }
      if (!snapshot.ready) failure("CONTACT_MANAGEMENT_UNCONFIRMED", "manager 尚未就绪，管理授权等待恢复");
      if (!snapshot.allowedPeers.includes(record.peer)) snapshot = await this.writePeers(record, snapshot, [...snapshot.allowedPeers, record.peer], guard);
      const verified = await this.snapshot(record.binding, guard);
      if (!same(verified.allowedAgents, grant.allowedAgents)) failure("CONTACT_MANAGEMENT_INVALIDATED", "管理授权写入后的桌面范围已变化");
      if (!verified.ready || !verified.allowedPeers.includes(record.peer)) failure("CONTACT_MANAGEMENT_UNCONFIRMED", "管理授权写入后的名单或就绪状态未确认");
      if (grant.source === "friend" && (await this.generation(record) !== grant.contactGeneration
        || record.revokedThrough !== undefined && grant.contactGeneration <= record.revokedThrough || grant.phase !== "intent")) {
        grant.phase = "revoking"; await this.save(); await this.cleanup(record, guard);
        failure("CONTACT_MANAGEMENT_INVALIDATED", "管理授权写入后的联系人代次已变化，旧任务已终止");
      }
      grant.phase = "applied"; delete grant.error; await this.save();
    } catch (error) {
      if (grant.source === "binding" && error instanceof BindingPeerWriteConflict) {
        record.grants = record.grants.filter(value => value !== grant);
        await this.save();
        throw error;
      }
      if ((error as { code?: string }).code === "CONTACT_MANAGEMENT_INVALIDATED" && active(grant)) {
        grant.phase = "revoking"; await this.save(); await this.cleanup(record, guard);
      } else if (grant.phase === "applied") grant.phase = "intent";
      grant.error = this.note(error); await this.save(); throw error;
    }
  }
  async grant(binding: FriendBinding, peer: string, guard: Guard, context: { sourceId: string; contactGeneration: number }): Promise<void> {
    if (binding.pluginId !== "manager") return;
    this.assertInput(binding, peer);
    if (!context || !text(context.sourceId) || !integer(context.contactGeneration)) failure("CONTACT_MANAGEMENT_INVALID", "好友管理授权来源或代次无效");
    await this.add(binding, peer, "friend", context.sourceId, context.contactGeneration, guard);
  }
  async recordSource(binding: FriendBinding, peer: string, source: "binding" | "manual", sourceId: string, guard: Guard): Promise<void> {
    if (binding.pluginId !== "manager") return;
    this.assertInput(binding, peer);
    if (!["binding", "manual"].includes(source) || !text(sourceId)) failure("CONTACT_MANAGEMENT_INVALID", "独立管理授权来源无效");
    await this.add(binding, peer, source, sourceId, 0, guard);
  }
  async updateManual<T>(binding: FriendBinding, expectedRevision: string, peers: string[], guard: Guard, apply: () => Promise<T>): Promise<T> {
    if (binding.pluginId !== "manager") return apply();
    if (!validBinding(binding) || !text(expectedRevision) || !strings(peers) || peers.some(peer => !isValidAid(peer) || peer === binding.aid)) {
      failure("CONTACT_MANAGEMENT_INVALID", "手工管理名单、版本或身份无效");
    }
    try { await this.recoverManual(binding, guard); }
    catch (error) {
      if ((error as { code?: string }).code !== "CONTACT_MANAGEMENT_INVALIDATED") throw error;
      const current = await this.snapshot(binding, guard);
      if (current.revision !== expectedRevision) throw error;
      const pending = this.state.manualOperations?.find(value => key(value.binding, "") === key(binding, "") && value.phase === "intent");
      if (!pending) throw error;
      await this.cancelManual(pending);
    }
    const snapshot = await this.snapshot(binding, guard);
    if (snapshot.revision !== expectedRevision) failure("CONTACT_MANAGEMENT_INVALIDATED", "manager 配置版本已变化，请刷新后重试");
    await this.takeover(binding, snapshot);
    const scoped = this.state.records.filter(record => key(record.binding, record.peer) === key(binding, record.peer));
    const removed = [...new Set([...snapshot.allowedPeers, ...scoped.filter(record => record.grants.some(grant => active(grant) || grant.phase === "revoking")).map(record => record.peer)])].filter(peer => !peers.includes(peer));
    if (removed.some(peer => this.find(binding, peer)?.grants.some(grant => grant.source === "binding" && active(grant)))) {
      failure("CONTACT_MANAGEMENT_BOUND_SOURCE", "待移除对象仍有正式绑定授权，请先通过绑定管理明确解绑");
    }
    const operation: ManualOperation = { binding: structuredClone(binding), expectedRevision, beforePeers: [...snapshot.allowedPeers], peers: [...peers],
      previous: structuredClone(scoped), phase: "intent" };
    for (const peer of removed) for (const grant of this.record(binding, peer).grants) if (active(grant)) grant.phase = "revoking";
    for (const peer of peers) {
      const record = this.record(binding, peer), existing = record.grants.find(grant => grant.source === "manual" && grant.sourceId === "config");
      const grant: Grant = { source: "manual", sourceId: "config", contactGeneration: 0, allowedAgents: [...snapshot.allowedAgents], phase: "intent" };
      if (existing) Object.assign(existing, grant); else record.grants.push(grant);
    }
    this.state.manualOperations = (this.state.manualOperations ?? []).filter(value => key(value.binding, "") !== key(binding, ""));
    this.state.manualOperations.push(operation); await this.save();
    try {
      await guard();
      const result = await apply();
      await this.completeManual(operation, await this.snapshot(binding, guard));
      return result;
    } catch (error) { operation.error = this.note(error); await this.save(); throw error; }
  }
  private async completeManual(operation: ManualOperation, snapshot: FriendManagementSnapshot): Promise<void> {
    if (!snapshot.ready || !same(snapshot.allowedPeers, operation.peers)) failure("CONTACT_MANAGEMENT_UNCONFIRMED", "手工管理名单真实保存后尚未通过回读确认");
    for (const peer of new Set([...operation.beforePeers, ...operation.peers, ...operation.previous.map(record => record.peer)])) {
      const record = this.record(operation.binding, peer);
      if (operation.peers.includes(peer)) {
        const grant = record.grants.find(grant => grant.source === "manual" && grant.sourceId === "config")!;
        grant.phase = "applied"; grant.allowedAgents = [...snapshot.allowedAgents]; delete grant.error;
      } else for (const grant of record.grants) if (grant.phase === "revoking") { grant.phase = "revoked"; delete grant.error; }
    }
    operation.phase = "completed"; delete operation.error; await this.save();
  }
  private async cancelManual(operation: ManualOperation): Promise<void> {
    const touched = new Set([...operation.beforePeers, ...operation.peers, ...operation.previous.map(record => record.peer)]);
    this.state.records = this.state.records.filter(record => key(record.binding, record.peer) !== key(operation.binding, record.peer) || !touched.has(record.peer));
    this.state.records.push(...structuredClone(operation.previous)); operation.phase = "cancelled"; delete operation.error; await this.save();
  }
  private async recoverManual(binding: FriendBinding, guard: Guard): Promise<void> {
    const operation = this.state.manualOperations?.find(value => key(value.binding, "") === key(binding, "") && value.phase === "intent");
    if (!operation) return;
    try {
      const snapshot = await this.snapshot(binding, guard);
      if (same(snapshot.allowedPeers, operation.peers) && snapshot.revision !== operation.expectedRevision) {
        await this.completeManual(operation, snapshot); return;
      }
      if (snapshot.revision !== operation.expectedRevision || !same(snapshot.allowedPeers, operation.beforePeers)) failure("CONTACT_MANAGEMENT_INVALIDATED", "手工配置意图与后来外部配置冲突，已停止自动覆盖");
      await this.cancelManual(operation);
    } catch (error) { operation.error = this.note(error); await this.save(); throw error; }
  }
  private async add(binding: FriendBinding, peer: string, source: Source, sourceId: string, contactGeneration: number, guard: Guard): Promise<void> {
    await this.recoverManual(binding, guard);
    const snapshot = await this.snapshot(binding, guard);
    await this.takeover(binding, snapshot);
    const record = this.record(binding, peer);
    if (source === "friend" && (await this.generation(record) !== contactGeneration || record.revokedThrough !== undefined && contactGeneration <= record.revokedThrough)) {
      failure("CONTACT_MANAGEMENT_INVALIDATED", "好友管理授权代次已失效，不能恢复旧任务");
    }
    let grant = record.grants.find(value => value.source === source && value.sourceId === sourceId);
    if (grant && (grant.contactGeneration !== contactGeneration || !active(grant))) failure("CONTACT_MANAGEMENT_INVALIDATED", "该管理授权来源已撤销或代次已变化");
    if (grant?.phase === "applied") {
      if (source === "friend" && !same(snapshot.allowedAgents, grant.allowedAgents)) {
        grant.phase = "revoking"; await this.save(); await this.cleanup(record, guard);
        failure("CONTACT_MANAGEMENT_INVALIDATED", "既有好友管理授权的桌面范围已变化");
      }
      if (!snapshot.ready || !snapshot.allowedPeers.includes(peer)) failure("CONTACT_MANAGEMENT_UNCONFIRMED", "既有管理授权与当前 manager 名单不一致");
      return;
    }
    if (!grant) {
      grant = { source, sourceId, contactGeneration, allowedAgents: [...snapshot.allowedAgents], phase: "intent" };
      record.grants.push(grant); await this.save();
    }
    await this.apply(record, grant, guard);
  }
  private async cleanup(record: Record, guard: Guard): Promise<FriendManagementResult> {
    const snapshot = await this.snapshot(record.binding, guard);
    const remaining = record.grants.filter(active);
    const independent = remaining.some(grant => grant.source === "binding" || grant.source === "manual");
    if (remaining.some(grant => grant.source === "legacy") && !independent) failure("CONTACT_MANAGEMENT_SOURCE_UNKNOWN", "现有管理授权来源不明，请先在管理授权设置中核实并明确撤权");
    const hadSource = record.grants.some(grant => grant.phase === "revoking" || grant.phase === "revoked");
    let result: FriendManagementResult;
    if (remaining.length) result = { managementState: "retained", reason: independent ? "保留正式绑定或手工授予的独立管理权限" : "保留较新代次的好友管理权限" };
    else {
      if (snapshot.allowedPeers.includes(record.peer)) await this.writePeers(record, snapshot, snapshot.allowedPeers.filter(peer => peer !== record.peer), guard);
      else if (!snapshot.ready) failure("CONTACT_MANAGEMENT_UNCONFIRMED", "manager 尚未就绪，管理撤权等待确认");
      result = { managementState: hadSource ? "revoked" : "none" };
    }
    for (const grant of record.grants) if (grant.phase === "revoking") { grant.phase = "revoked"; delete grant.error; }
    if (record.operation?.phase === "intent") { record.operation.phase = "completed"; record.operation.result = result; delete record.operation.error; }
    await this.save(); return structuredClone(result);
  }
  async revoke(binding: FriendBinding, peer: string, oldGeneration: number, guard: Guard): Promise<FriendManagementResult> {
    if (binding.pluginId !== "manager") return { managementState: "not_applicable" };
    this.assertInput(binding, peer);
    if (!integer(oldGeneration)) failure("CONTACT_MANAGEMENT_INVALID", "待撤销的好友管理授权代次无效");
    await this.recoverManual(binding, guard);
    const snapshot = await this.snapshot(binding, guard); await this.takeover(binding, snapshot);
    const record = this.record(binding, peer);
    record.revokedThrough = Math.max(record.revokedThrough ?? -1, oldGeneration);
    for (const grant of record.grants) if (grant.source === "friend" && grant.contactGeneration <= oldGeneration && active(grant)) grant.phase = "revoking";
    record.operation = { kind: "revoke", generation: oldGeneration, phase: "intent" }; await this.save();
    return this.finish(record, guard);
  }
  async invalidate(binding: FriendBinding, peer: string, source: "binding" | "manual" | "legacy", sourceId: string, guard: Guard): Promise<FriendManagementResult> {
    if (binding.pluginId !== "manager") return { managementState: "not_applicable" };
    this.assertInput(binding, peer);
    if (!["binding", "manual", "legacy"].includes(source) || !text(sourceId)) failure("CONTACT_MANAGEMENT_INVALID", "待撤销的独立管理授权来源无效");
    await guard();
    if (source === "binding" && !this.find(binding, peer)?.grants.some(grant => grant.source === source && grant.sourceId === sourceId && grant.phase !== "revoked")) {
      return { managementState: "none" };
    }
    await this.recoverManual(binding, guard);
    const snapshot = await this.snapshot(binding, guard); await this.takeover(binding, snapshot);
    const record = this.record(binding, peer);
    for (const grant of record.grants) if (grant.source === source && grant.sourceId === sourceId && active(grant)) grant.phase = "revoking";
    record.operation = { kind: "invalidate", source, sourceId, phase: "intent" }; await this.save();
    return this.finish(record, guard);
  }
  private async finish(record: Record, guard: Guard): Promise<FriendManagementResult> {
    try { return await this.cleanup(record, guard); }
    catch (error) { if (record.operation) record.operation.error = this.note(error); await this.save(); throw error; }
  }
  async recover(binding: FriendBinding, guard: Guard): Promise<void> {
    if (binding.pluginId !== "manager") return;
    await this.recoverManual(binding, guard);
    for (const record of this.state.records.filter(record => key(record.binding, record.peer) === key(binding, record.peer))) {
      if (record.operation?.phase === "intent" || record.grants.some(grant => grant.phase === "revoking")) await this.finish(record, guard);
      for (const grant of record.grants.filter(grant => grant.phase === "intent")) await this.apply(record, grant, guard);
    }
  }
  async allows(binding: FriendBinding, peer: string): Promise<boolean> {
    if (binding.pluginId !== "manager") return true;
    this.assertInput(binding, peer);
    const snapshot = await this.snapshot(binding, () => {});
    if (!snapshot.ready || !snapshot.allowedPeers.includes(peer)) return false;
    const record = this.find(binding, peer);
    if (!record) return true;
    const generation = await this.generation(record);
    return record.grants.some(grant => grant.phase === "applied" && (grant.source !== "friend"
      || same(grant.allowedAgents, snapshot.allowedAgents) && grant.contactGeneration === generation
        && (record.revokedThrough === undefined || grant.contactGeneration > record.revokedThrough)));
  }
}

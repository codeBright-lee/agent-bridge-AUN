import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AID_PATTERN } from "../../aid-pattern";
import type { AutoRejectContext, FriendBinding, Invite, InviteResult } from "./friends";

const lifetime = 3 * 86400000;
const messageTypes = new Set(["friend.contacts.capabilities.query.v1", "friend.contacts.capabilities.result.v1", "friend.auto_reject.request.v1", "friend.auto_reject.ack.v1"]);
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,512}$/.test(value);
const aid = (value: unknown): value is string => typeof value === "string" && AID_PATTERN.test(value);
const integer = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && Number(value) >= minimum;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex");

export type ContactRestrictionSource = "manual" | "legacy_local" | "owner_directory" | "channel_rule";
export interface ContactRestriction { restriction_source: ContactRestrictionSource; source_revision?: string; }
export type OwnerContactAction = "contact_block" | "contact_unblock" | "contact_remove";
export interface ContactPolicyIntent {
  operation_id: string; policy_revision: number; action: OwnerContactAction; restriction_source: ContactRestrictionSource; source_revision?: string;
  target_agent_aid: string; applicant_aid: string; owner_aid: string; relation_version: number; association: string;
  expectedAccessRevision: string; expectedContactGeneration: number; restrictions: ContactRestriction[];
}
export interface ContactTargetSnapshot {
  aid: string; peerAid: string; ownerAid: string; relationVersion: number; association: string;
  accessRevision: string; contactGeneration: number; blocked: boolean; operationId?: string; policyRevision?: number;
  invalidated?: true;
}
export interface ContactOwnerPolicy {
  binding: FriendBinding; peerAid: string; authority: "owner" | "mirror"; removed: true; contactGeneration: number;
  policyRevision: number; operationId: string; restrictions: ContactRestriction[]; phase: "prepared" | "applied" | "invalidated";
  accessRevision: string; intent?: ContactPolicyIntent; priorRestrictions?: ContactRestriction[]; error?: string;
}
export interface ContactOwnerPolicyPort {
  binding(targetAid: string): Promise<FriendBinding>;
  /** 当前连接的不可复用标识；重连后必须变化。 */
  connection(targetAid: string): string;
  send(from: string, to: string, payload: Record<string, unknown>, params: Record<string, unknown>, guard: () => Promise<void>): Promise<unknown>;
  queryTarget?(binding: FriendBinding, peerAid: string, operationId: string | undefined, guard: () => Promise<void>): Promise<ContactTargetSnapshot>;
  applyTarget?(binding: FriendBinding, intent: ContactPolicyIntent, guard: () => Promise<void>): Promise<ContactTargetSnapshot>;
  /** 仅从 Owner 自己掌握的名录或通道配置读取，不使用目标自报的来源。 */
  ownerSources?(binding: FriendBinding, peerAid: string): Promise<ContactRestriction[]>;
  verifyInvite?(binding: FriendBinding, invite: Invite): Promise<boolean>;
  /** 仅核对 Owner 已登记的旧申请迁移清单，不采信目标自报的 backlog 标志。 */
  verifyBacklog?(binding: FriendBinding, invite: Invite, sourceMessageId: string): Promise<boolean>;
}
interface PolicyState { schemaVersion: 1; policies: ContactOwnerPolicy[]; }
interface AutoRequest extends Record<string, unknown> {
  type: "friend.auto_reject.request.v1"; schema_version: 1; event_id: string; source_message_id: string; invite: Invite;
  target_agent_aid: string; applicant_aid: string; owner_aid: string; relation_version: number; association: string;
  policy_revision: number; contact_generation: number; requestGeneration: number;
  backlog?: true;
}
export interface ContactAutoRejectAck extends Record<string, unknown> {
  type: "friend.auto_reject.ack.v1"; schema_version: 1; event_id: string; target_agent_aid: string; applicant_aid: string;
  owner_aid: string; relation_version: number; association: string; policy_revision: number; contact_generation: number;
  invite_id: string; decision_id?: string; result?: InviteResult; state: "queued" | "sent" | "expired" | "invalidated";
}
interface AutoTask {
  binding: FriendBinding; request: AutoRequest; role: "owner" | "target" | "local";
  state: "waiting_policy" | "waiting_owner" | "queued" | "sent" | "expired" | "invalidated";
  result?: InviteResult; ack?: ContactAutoRejectAck; ackedState?: ContactAutoRejectAck["state"]; error?: string;
}
interface AutoState { schemaVersion: 1; aid: string; backlog?: true; tasks: AutoTask[]; }
interface Challenge { binding: FriendBinding; connection: string; endpoint: "owner" | "target"; requestId: string; expiresAt: number; }
export class ContactOwnerPolicyError extends Error { constructor(readonly code: string, message: string) { super(message); } }
function failure(code: string, message: string): never { throw new ContactOwnerPolicyError(code, message); }
function sameBinding(left: FriendBinding, right: FriendBinding): boolean {
  return left.aid === right.aid && left.ownerAid === right.ownerAid && left.pluginId === right.pluginId
    && left.relationVersion === right.relationVersion && left.association === right.association;
}
function validBinding(value: unknown): value is FriendBinding {
  return object(value) && aid(value.aid) && aid(value.ownerAid) && typeof value.pluginId === "string" && !!value.pluginId
    && typeof value.association === "string" && !!value.association && integer(value.relationVersion, 1) && typeof value.canApprove === "boolean";
}
function restrictions(values: readonly (ContactRestriction | ContactRestrictionSource)[]): ContactRestriction[] {
  if (!Array.isArray(values)) return failure("CONTACT_POLICY_INVALID", "屏蔽来源无效");
  const result = values.map(value => typeof value === "string" ? { restriction_source: value }
    : { restriction_source: value.restriction_source, ...(value.source_revision === undefined ? {} : { source_revision: value.source_revision }) });
  if (result.some(value => !object(value) || !["manual", "legacy_local", "owner_directory", "channel_rule"].includes(value.restriction_source)
    || value.source_revision !== undefined && !id(value.source_revision)) || new Set(result.map(value => value.restriction_source)).size !== result.length) {
    return failure("CONTACT_POLICY_INVALID", "屏蔽来源或版本无效");
  }
  return result.sort((left, right) => left.restriction_source.localeCompare(right.restriction_source));
}
function validInvite(value: unknown): value is Invite {
  return object(value) && value.type === "friend.invite.v1" && value.schema_version === 1 && id(value.invite_id)
    && aid(value.applicant_aid) && aid(value.target_aid) && value.applicant_aid !== value.target_aid && integer(value.created_at_ms, 1)
    && value.expires_at_ms === value.created_at_ms + lifetime && typeof value.introduction === "string" && !!value.introduction.trim()
    && !value.introduction.includes("\0") && (value.qr_proof === undefined || object(value.qr_proof) && value.qr_proof.version === 1
      && typeof value.qr_proof.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(value.qr_proof.token));
}
function validIntent(value: unknown): value is ContactPolicyIntent {
  if (!object(value) || !id(value.operation_id) || !integer(value.policy_revision, 1)
    || !["contact_block", "contact_unblock", "contact_remove"].includes(value.action) || !aid(value.target_agent_aid) || !aid(value.applicant_aid)
    || !aid(value.owner_aid) || value.applicant_aid === value.owner_aid || value.applicant_aid === value.target_agent_aid
    || !integer(value.relation_version, 1) || typeof value.association !== "string" || !value.association
    || !id(value.expectedAccessRevision) || !integer(value.expectedContactGeneration)) return false;
  try { restrictions([{ restriction_source: value.restriction_source, ...(value.source_revision === undefined ? {} : { source_revision: value.source_revision }) }]); if (hash(restrictions(value.restrictions)) !== hash(value.restrictions)) return false; }
  catch { return false; }
  return true;
}
function validPolicy(value: unknown): value is ContactOwnerPolicy {
  if (!object(value) || !validBinding(value.binding) || !aid(value.peerAid) || value.peerAid === value.binding.aid || value.peerAid === value.binding.ownerAid
    || !["owner", "mirror"].includes(value.authority) || value.removed !== true || !integer(value.contactGeneration)
    || !integer(value.policyRevision, 1) || !id(value.operationId) || !["prepared", "applied", "invalidated"].includes(value.phase) || !id(value.accessRevision)
    || value.error !== undefined && typeof value.error !== "string") return false;
  try { if (hash(restrictions(value.restrictions)) !== hash(value.restrictions)) return false; } catch { return false; }
  if (value.priorRestrictions !== undefined) {
    try { if (!value.intent || hash(restrictions(value.priorRestrictions)) !== hash(value.priorRestrictions)) return false; } catch { return false; }
  }
  if (["prepared", "invalidated"].includes(value.phase) && !value.intent || value.phase === "invalidated" && value.priorRestrictions === undefined
    || value.intent !== undefined && (!validIntent(value.intent)
    || value.intent.target_agent_aid !== value.binding.aid || value.intent.applicant_aid !== value.peerAid || value.intent.owner_aid !== value.binding.ownerAid
    || value.intent.relation_version !== value.binding.relationVersion || value.intent.association !== value.binding.association
    || value.intent.operation_id !== value.operationId || value.intent.policy_revision !== value.policyRevision
    || hash(value.phase === "invalidated" ? value.priorRestrictions : value.intent.restrictions) !== hash(value.restrictions))) return false;
  return true;
}
function validRequest(value: unknown): value is AutoRequest {
  return object(value) && value.type === "friend.auto_reject.request.v1" && value.schema_version === 1 && id(value.event_id) && id(value.source_message_id)
    && validInvite(value.invite) && value.target_agent_aid === value.invite.target_aid && value.applicant_aid === value.invite.applicant_aid
    && aid(value.owner_aid) && integer(value.relation_version, 1) && typeof value.association === "string" && !!value.association
    && integer(value.policy_revision, 1) && integer(value.contact_generation) && integer(value.requestGeneration)
    && (value.backlog === undefined || value.backlog === true);
}
function matchesScope(value: Record<string, any>, binding: FriendBinding): boolean {
  return value.target_agent_aid === binding.aid && value.owner_aid === binding.ownerAid && value.relation_version === binding.relationVersion && value.association === binding.association;
}
function validResult(value: unknown, task: AutoTask): value is InviteResult {
  if (!object(value)) return false;
  const invite = task.request.invite;
  return value.type === "friend.invite.result.v1" && value.schema_version === 1 && value.invite_id === invite.invite_id
    && value.applicant_aid === invite.applicant_aid && value.target_aid === invite.target_aid && value.responder_aid === task.binding.ownerAid
    && value.relation_version === task.binding.relationVersion && id(value.decision_id) && integer(value.decided_at_ms, 1)
    && value.decided_at_ms >= invite.created_at_ms - 60_000 && (value.status === "rejected" && value.decided_at_ms < invite.expires_at_ms
      || value.status === "expired" && value.decided_at_ms >= invite.expires_at_ms);
}
function validAck(value: unknown, task: AutoTask): value is ContactAutoRejectAck {
  return object(value) && value.type === "friend.auto_reject.ack.v1" && value.schema_version === 1 && matchesScope(value, task.binding)
    && value.event_id === task.request.event_id && value.applicant_aid === task.request.applicant_aid && value.invite_id === task.request.invite.invite_id
    && value.policy_revision === task.request.policy_revision && value.contact_generation === task.request.contact_generation
    && ["queued", "sent", "expired", "invalidated"].includes(value.state)
    && (value.state === "invalidated" ? value.decision_id === undefined || id(value.decision_id) : id(value.decision_id))
    && (value.result === undefined || validResult(value.result, task) && value.result.decision_id === value.decision_id);
}
function validTask(value: unknown, target: string): value is AutoTask {
  if (!object(value) || !validBinding(value.binding) || value.binding.aid !== target || !validRequest(value.request) || !matchesScope(value.request, value.binding)
    || !["owner", "target", "local"].includes(value.role) || !["waiting_policy", "waiting_owner", "queued", "sent", "expired", "invalidated"].includes(value.state)
    || value.error !== undefined && typeof value.error !== "string") return false;
  const task = value as AutoTask;
  return (value.result === undefined || validResult(value.result, task)) && (value.ack === undefined || validAck(value.ack, task))
    && (value.ackedState === undefined || ["queued", "sent", "expired", "invalidated"].includes(value.ackedState))
    && (value.role !== "target" || !["queued", "sent", "expired", "invalidated"].includes(value.state) || value.ack?.state === value.state)
    && (value.role === "target" || !["queued", "sent", "expired"].includes(value.state) || !!value.result);
}
function persistentReceipt(value: unknown): boolean {
  return object(value) && value.ok !== false && value.storage !== "volatile" && ["accepted", "sent", "delivered", "duplicate"].includes(value.status)
    && (value.storage === "persistent" || integer(value.persistent_seq, 1)
      || value.storage === undefined && value.delivery_mode === "store" && value.status === "delivered" && Number(value.delivered_count) > 0);
}

/** Owner 授权账本与静默控制协议；真实关系写入仍交给共享联系人 writer。 */
export class ContactOwnerPolicies {
  private state: PolicyState = { schemaVersion: 1, policies: [] };
  private readonly auto = new Map<string, AutoState>();
  private readonly challenges = new Map<string, Challenge>();
  private readonly capabilities = new Map<string, { binding: FriendBinding; connection: string }>();
  private writes: Promise<unknown> = Promise.resolve();
  private operations: Promise<unknown> = Promise.resolve();
  private working?: Promise<void>;
  private closed = false;
  constructor(private readonly root: string, private readonly port: ContactOwnerPolicyPort) {}
  private key(binding: FriendBinding, peer: string): string { return hash([binding.aid, binding.ownerAid, binding.relationVersion, binding.association, peer]); }
  private capabilityKey(binding: FriendBinding, endpoint: "owner" | "target"): string { return `${this.key(binding, "")}:${endpoint}`; }
  private serial<T>(run: () => Promise<T>): Promise<T> { const task = this.writes.then(run); this.writes = task.catch(() => undefined); return task; }
  private operation<T>(run: () => Promise<T>): Promise<T> { const task = this.operations.then(run); this.operations = task.catch(() => undefined); return task; }
  private async write(path: string, value: unknown, maximum: number): Promise<void> {
    const text = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(text) > maximum) failure("CONTACT_POLICY_CAPACITY", "联系人策略账本已达容量上限");
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }
  private async read(path: string, maximum: number): Promise<unknown> {
    let raw: string;
    try { raw = await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    if (Buffer.byteLength(raw) > maximum) failure("CONTACT_POLICY_STORE_INVALID", "联系人策略账本超过允许大小");
    try { return JSON.parse(raw); } catch { return failure("CONTACT_POLICY_STORE_INVALID", "联系人策略账本不是有效 JSON"); }
  }
  async load(): Promise<void> {
    const parsed = await this.read(join(this.root, "friend-contact-policies.json"), 16 * 1024 * 1024);
    if (parsed !== undefined) {
      if (!object(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.policies) || parsed.policies.length > 8192
        || parsed.policies.some(value => !validPolicy(value)) || new Set(parsed.policies.map((value: ContactOwnerPolicy) => this.key(value.binding, value.peerAid))).size !== parsed.policies.length) {
        failure("CONTACT_POLICY_STORE_INVALID", "联系人 Owner 策略记录或关联无效");
      }
      this.state = parsed as unknown as PolicyState;
    }
    for (const target of new Set(this.state.policies.map(value => value.binding.aid))) for (const backlog of [false, true]) await this.loadAuto(target, backlog);
  }
  private autoKey(target: string, backlog: boolean): string { return `${backlog ? "backlog" : "inbox"}:${target}`; }
  private autoPath(target: string, backlog = false): string { return join(this.root, backlog ? "friend-owner-auto-rejection-backlogs" : "friend-owner-auto-rejections", `${hash(target)}.json`); }
  private async loadAuto(target: string, backlog = false): Promise<AutoState> {
    const key = this.autoKey(target, backlog), existing = this.auto.get(key); if (existing) return existing;
    const parsed = await this.read(this.autoPath(target, backlog), (backlog ? 32 : 2) * 1024 * 1024);
    if (parsed !== undefined && (!object(parsed) || parsed.schemaVersion !== 1 || parsed.aid !== target || !Array.isArray(parsed.tasks)
      || (parsed.backlog === true) !== backlog || parsed.backlog !== undefined && parsed.backlog !== true
      || parsed.tasks.length > (backlog ? 2048 : 256) || parsed.tasks.some((value: unknown) => !validTask(value, target) || ((value as AutoTask).request.backlog === true) !== backlog)
      || new Set(parsed.tasks.map((value: AutoTask) => value.request.event_id)).size !== parsed.tasks.length)) failure("CONTACT_POLICY_STORE_INVALID", "Owner 静默拒绝账本或原邀请关联无效");
    const file = parsed as AutoState | undefined ?? { schemaVersion: 1, aid: target, ...(backlog ? { backlog: true as const } : {}), tasks: [] };
    this.auto.set(key, file); return file;
  }
  private async savePolicy(record: ContactOwnerPolicy, expected?: ContactOwnerPolicy | null): Promise<void> {
    await this.serial(async () => {
      if (!validPolicy(record)) failure("CONTACT_POLICY_INVALID", "联系人 Owner 策略记录无效");
      const next = structuredClone(this.state), key = this.key(record.binding, record.peerAid);
      if (expected !== undefined && hash(next.policies.find(value => this.key(value.binding, value.peerAid) === key) ?? null) !== hash(expected)) {
        failure("CONTACT_POLICY_CONFLICT", "Owner 策略在保存前已变化，请回读原操作");
      }
      next.policies = next.policies.filter(value => this.key(value.binding, value.peerAid) !== key); next.policies.push(structuredClone(record));
      if (next.policies.length > 8192) failure("CONTACT_POLICY_CAPACITY", "联系人 Owner 策略数量已达上限");
      await this.write(join(this.root, "friend-contact-policies.json"), next, 16 * 1024 * 1024); this.state = next;
    });
  }
  private async saveTask(task: AutoTask): Promise<void> {
    await this.serial(async () => {
      if (!validTask(task, task.binding.aid)) failure("CONTACT_POLICY_INVALID", "静默任务与原邀请或决定不匹配");
      const backlog = task.request.backlog === true, next = structuredClone(await this.loadAuto(task.binding.aid, backlog));
      next.tasks = next.tasks.filter(value => value.request.invite.expires_at_ms + lifetime > Date.now() && value.request.event_id !== task.request.event_id);
      next.tasks.push(structuredClone(task));
      if (next.tasks.length > (backlog ? 2048 : 256)) failure("CONTACT_POLICY_CAPACITY", "该目标的 Owner 静默拒绝队列已满");
      await this.write(this.autoPath(task.binding.aid, backlog), next, (backlog ? 32 : 2) * 1024 * 1024); this.auto.set(this.autoKey(task.binding.aid, backlog), next);
    });
  }
  currentPolicy(binding: FriendBinding, peerAid: string): ContactOwnerPolicy | undefined {
    const record = this.state.policies.find(value => this.key(value.binding, value.peerAid) === this.key(binding, peerAid));
    return record && sameBinding(record.binding, binding) ? structuredClone(record) : undefined;
  }
  private async current(binding: FriendBinding, guard: () => Promise<void>, owner = false): Promise<void> {
    if (this.closed) failure("CONTACT_POLICY_STOPPED", "联系人策略服务已停止");
    await guard();
    const latest = await this.port.binding(binding.aid);
    if (!validBinding(binding) || !sameBinding(binding, latest) || owner && !latest.canApprove) failure("CONTACT_POLICY_INVALIDATED", "当前 Owner 或身份关联已变化，或本机无真实 Owner 签发权限");
  }
  private assertPeer(binding: FriendBinding, peer: string): void {
    if (!aid(peer) || peer === binding.aid || peer === binding.ownerAid) failure("CONTACT_POLICY_INVALID", "联系人对象无效或属于真实 Owner");
  }
  invalidate(targetAid?: string): void {
    for (const [key, value] of this.challenges) if (!targetAid || value.binding.aid === targetAid) this.challenges.delete(key);
    for (const [key, value] of this.capabilities) if (!targetAid || value.binding.aid === targetAid) this.capabilities.delete(key);
  }
  supported(binding: FriendBinding, endpoint: "owner" | "target" = "owner"): boolean {
    const record = this.capabilities.get(this.capabilityKey(binding, endpoint));
    return !!record && sameBinding(record.binding, binding) && record.connection === this.port.connection(binding.aid) && !!record.connection;
  }
  async discover(binding: FriendBinding, guard: () => Promise<void>, endpoint: "owner" | "target" = "owner"): Promise<string> {
    await this.current(binding, guard, endpoint === "target");
    const connection = this.port.connection(binding.aid); if (!connection) failure("CONTACT_POLICY_UNSUPPORTED", "身份尚未建立实时连接");
    const key = this.capabilityKey(binding, endpoint), old = this.challenges.get(key);
    if (old && old.connection === connection && old.expiresAt > Date.now()) return old.requestId;
    const challenge: Challenge = { binding: structuredClone(binding), connection, endpoint, requestId: randomUUID(), expiresAt: Date.now() + 15_000 };
    this.challenges.set(key, challenge); this.capabilities.delete(key);
    await this.send(binding, endpoint === "owner" ? binding.aid : binding.ownerAid, endpoint === "owner" ? binding.ownerAid : binding.aid,
      { type: "friend.contacts.capabilities.query.v1", schema_version: 1, request_id: challenge.requestId,
        target_agent_aid: binding.aid, owner_aid: binding.ownerAid, relation_version: binding.relationVersion, association: binding.association }, guard);
    return challenge.requestId;
  }
  private async send(binding: FriendBinding, from: string, to: string, payload: Record<string, unknown>, guard: () => Promise<void>, messageId?: string): Promise<unknown> {
    const before = async () => { await this.current(binding, guard, from === binding.ownerAid); };
    await before();
    return this.port.send(from, to, payload, { encrypt: true, message_class: "control", protected_headers: { message_class: "control" }, ttl: 0, ...(messageId ? { message_id: messageId } : {}) }, before);
  }
  async recordApplied(binding: FriendBinding, peer: string, blocked: boolean, generation: number,
    sources: readonly (ContactRestriction | ContactRestrictionSource)[], guard: () => Promise<void>, metadata?: { accessRevision?: string; operationId?: string }): Promise<ContactOwnerPolicy> {
    return this.operation(() => this.recordAppliedOnce(binding, peer, blocked, generation, sources, guard, metadata));
  }
  /** 调用方已持有共享关系顶层锁，避免反向获取 Owner 操作锁。 */
  async recordAppliedWithinContact(binding: FriendBinding, peer: string, blocked: boolean, generation: number,
    sources: readonly (ContactRestriction | ContactRestrictionSource)[], guard: () => Promise<void>, metadata?: { accessRevision?: string; operationId?: string }): Promise<ContactOwnerPolicy> {
    return this.recordAppliedOnce(binding, peer, blocked, generation, sources, guard, metadata);
  }
  private async recordAppliedOnce(binding: FriendBinding, peer: string, blocked: boolean, generation: number,
    sources: readonly (ContactRestriction | ContactRestrictionSource)[], guard: () => Promise<void>, metadata?: { accessRevision?: string; operationId?: string }): Promise<ContactOwnerPolicy> {
    await this.current(binding, guard, true); this.assertPeer(binding, peer);
    const active = restrictions(sources), previous = this.currentPolicy(binding, peer);
    if (!integer(generation) || blocked !== !!active.length || metadata?.accessRevision !== undefined && !id(metadata.accessRevision)
      || metadata?.operationId !== undefined && !id(metadata.operationId)) failure("CONTACT_POLICY_INVALID", "已应用的联系人策略或代次无效");
    if (previous?.phase === "prepared" && previous.operationId !== metadata?.operationId) failure("CONTACT_POLICY_PENDING", "该联系人已有未完成的 Owner 同步意图");
    if (previous && generation < previous.contactGeneration) failure("CONTACT_POLICY_INVALIDATED", "不能用旧联系人代次登记 Owner 授权");
    if (previous?.phase === "applied" && previous.authority === "owner" && previous.contactGeneration === generation && hash(previous.restrictions) === hash(active)
      && (metadata?.operationId === undefined || metadata.operationId === previous.operationId)) {
      if (metadata?.accessRevision === undefined || metadata.accessRevision === previous.accessRevision) return previous;
      const refreshed = { ...previous, accessRevision: metadata.accessRevision };
      await this.current(binding, guard, true); await this.savePolicy(refreshed, previous); return structuredClone(refreshed);
    }
    const record: ContactOwnerPolicy = { binding: structuredClone(binding), peerAid: peer, authority: "owner", removed: true,
      contactGeneration: generation, policyRevision: previous && metadata?.operationId === previous.operationId ? previous.policyRevision : (previous?.policyRevision ?? 0) + 1,
      operationId: metadata?.operationId ?? randomUUID(), restrictions: active, phase: "applied", accessRevision: metadata?.accessRevision ?? previous?.accessRevision ?? randomUUID() };
    await this.current(binding, guard, true); await this.savePolicy(record, previous ?? null); return structuredClone(record);
  }
  private snapshot(value: ContactTargetSnapshot, binding: FriendBinding, peer: string): void {
    if (!object(value) || value.aid !== binding.aid || value.peerAid !== peer || value.ownerAid !== binding.ownerAid || value.relationVersion !== binding.relationVersion
      || value.association !== binding.association || !id(value.accessRevision) || !integer(value.contactGeneration) || typeof value.blocked !== "boolean"
      || value.operationId !== undefined && !id(value.operationId) || value.policyRevision !== undefined && !integer(value.policyRevision, 1)
      || value.invalidated !== undefined && value.invalidated !== true || value.invalidated && (!id(value.operationId) || !integer(value.policyRevision, 1))) {
      failure("CONTACT_POLICY_INVALIDATED", "目标联系人回读与当前归属或关联不匹配");
    }
  }
  private async confirmInvalidation(record: ContactOwnerPolicy, snapshot: ContactTargetSnapshot, guard: () => Promise<void>): Promise<void> {
    if (!snapshot.invalidated || snapshot.operationId !== record.operationId || snapshot.policyRevision !== record.policyRevision) return;
    if (record.priorRestrictions === undefined) failure("CONTACT_POLICY_BASE_UNAVAILABLE", "原同步意图未保存操作前授权，需核验原授权材料后再处理");
    await this.current(record.binding, guard, record.authority === "owner");
    await this.savePolicy({ ...record, phase: "invalidated", restrictions: structuredClone(record.priorRestrictions), accessRevision: snapshot.accessRevision,
      error: "目标已确认原同步操作未应用，请刷新后创建新操作" }, record);
    failure("CONTACT_POLICY_INVALIDATED", "目标已确认原同步操作未应用，请刷新后创建新操作");
  }
  async prepare(binding: FriendBinding, peer: string, action: OwnerContactAction, source: ContactRestrictionSource,
    guard: () => Promise<void>, sourceRevision?: string): Promise<ContactOwnerPolicy> {
    return this.operation(() => this.prepareOnce(binding, peer, action, source, guard, sourceRevision));
  }
  private async prepareOnce(binding: FriendBinding, peer: string, action: OwnerContactAction, source: ContactRestrictionSource,
    guard: () => Promise<void>, sourceRevision?: string): Promise<ContactOwnerPolicy> {
    await this.current(binding, guard, true); this.assertPeer(binding, peer);
    const sourceValue = restrictions([{ restriction_source: source, ...(sourceRevision === undefined ? {} : { source_revision: sourceRevision }) }])[0];
    if (!["contact_block", "contact_unblock", "contact_remove"].includes(action)) failure("CONTACT_POLICY_INVALID", "联系人 Owner 操作无效");
    const previous = this.currentPolicy(binding, peer);
    if (previous?.phase === "prepared") {
      if (previous.intent?.action !== action || previous.intent.restriction_source !== source || previous.intent.source_revision !== sourceRevision) failure("CONTACT_POLICY_PENDING", "该联系人已有不同的未完成同步意图");
      return previous;
    }
    if (!this.supported(binding, "target") || !this.port.queryTarget || !this.port.applyTarget) failure("CONTACT_POLICY_UNSUPPORTED", "目标尚未在当前连接确认联系人同步与静默拒绝能力");
    const snapshot = await this.port.queryTarget(binding, peer, undefined, guard); this.snapshot(snapshot, binding, peer);
    const nextSources = restrictions([...(previous?.restrictions ?? []).filter(value => value.restriction_source !== source || action === "contact_remove"),
      ...(action === "contact_block" ? [sourceValue] : [])]);
    const intent: ContactPolicyIntent = { operation_id: randomUUID(), policy_revision: (previous?.policyRevision ?? 0) + 1, action, restriction_source: source,
      ...(sourceRevision === undefined ? {} : { source_revision: sourceRevision }), target_agent_aid: binding.aid, applicant_aid: peer, owner_aid: binding.ownerAid,
      relation_version: binding.relationVersion, association: binding.association, expectedAccessRevision: snapshot.accessRevision,
      expectedContactGeneration: snapshot.contactGeneration, restrictions: nextSources };
    const record: ContactOwnerPolicy = { binding: structuredClone(binding), peerAid: peer, authority: "owner", removed: true, contactGeneration: snapshot.contactGeneration,
      policyRevision: intent.policy_revision, operationId: intent.operation_id, restrictions: nextSources, phase: "prepared", accessRevision: snapshot.accessRevision, intent,
      priorRestrictions: structuredClone(previous?.restrictions ?? []) };
    await this.current(binding, guard, true); await this.savePolicy(record, previous ?? null); return structuredClone(record);
  }
  async synchronize(binding: FriendBinding, peer: string, guard: () => Promise<void>): Promise<ContactOwnerPolicy> {
    return this.operation(() => this.synchronizeOnce(binding, peer, guard));
  }
  private async synchronizeOnce(binding: FriendBinding, peer: string, guard: () => Promise<void>): Promise<ContactOwnerPolicy> {
    await this.current(binding, guard, true);
    const record = this.currentPolicy(binding, peer);
    if (!record) return failure("CONTACT_POLICY_NOT_FOUND", "没有可恢复的 Owner 授权意图");
    if (record.phase === "applied") return record;
    if (record.phase === "invalidated") return failure("CONTACT_POLICY_INVALIDATED", "原同步操作已确认未应用，请刷新后创建新操作");
    if (!this.supported(binding, "target") || !this.port.queryTarget || !this.port.applyTarget) failure("CONTACT_POLICY_UNSUPPORTED", "目标尚未确认当前连接的同步能力");
    try {
      let snapshot = await this.port.queryTarget(binding, peer, record.operationId, guard); this.snapshot(snapshot, binding, peer);
      await this.confirmInvalidation(record, snapshot, guard);
      if (snapshot.operationId !== record.operationId || snapshot.policyRevision !== record.policyRevision) {
        if (snapshot.accessRevision !== record.intent!.expectedAccessRevision || snapshot.contactGeneration !== record.intent!.expectedContactGeneration) failure("CONTACT_POLICY_CONFLICT", "目标策略已经变化，请先核对原同步操作");
        await this.current(binding, guard, true); await this.port.applyTarget(binding, record.intent!, guard);
        snapshot = await this.port.queryTarget(binding, peer, record.operationId, guard); this.snapshot(snapshot, binding, peer);
        await this.confirmInvalidation(record, snapshot, guard);
      }
      if (snapshot.operationId !== record.operationId || snapshot.policyRevision !== record.policyRevision || snapshot.blocked !== !!record.restrictions.length
        || snapshot.contactGeneration < record.intent!.expectedContactGeneration + (record.intent!.action === "contact_unblock" ? 0 : 1)) failure("CONTACT_POLICY_UNCONFIRMED", "目标未回读确认原 Owner 同步操作");
      await this.current(binding, guard, true);
      const applied: ContactOwnerPolicy = { ...record, phase: "applied", contactGeneration: snapshot.contactGeneration, accessRevision: snapshot.accessRevision };
      delete applied.error; await this.savePolicy(applied, record); return structuredClone(applied);
    } catch (error) {
      if (hash(this.currentPolicy(binding, peer)) === hash(record)) await this.savePolicy({ ...record, error: error instanceof Error ? error.message : String(error) }, record);
      throw error;
    }
  }
  async sync(binding: FriendBinding, peer: string, action: OwnerContactAction, source: ContactRestrictionSource,
    guard: () => Promise<void>, sourceRevision?: string): Promise<ContactOwnerPolicy> {
    return this.operation(async () => { await this.prepareOnce(binding, peer, action, source, guard, sourceRevision); return this.synchronizeOnce(binding, peer, guard); });
  }
  /** 仅供已核验真实 Owner 信封和菜单令牌的目标入口调用。 */
  async applyOwnerIntent(binding: FriendBinding, from: string, intent: ContactPolicyIntent, guard: () => Promise<void>): Promise<ContactOwnerPolicy> {
    return this.operation(() => this.applyOwnerIntentOnce(binding, from, intent, guard));
  }
  private async applyOwnerIntentOnce(binding: FriendBinding, from: string, intent: ContactPolicyIntent, guard: () => Promise<void>): Promise<ContactOwnerPolicy> {
    await this.current(binding, guard);
    if (from !== binding.ownerAid || !validIntent(intent) || !matchesScope(intent, binding) || !this.supported(binding) || !this.port.applyTarget || !this.port.queryTarget) {
      failure("CONTACT_OWNER_SYNC_REQUIRED", "需要当前真实 Owner 的同步意图和实时能力确认");
    }
    const previous = this.currentPolicy(binding, intent.applicant_aid);
    if (previous && (previous.policyRevision > intent.policy_revision || previous.policyRevision === intent.policy_revision && previous.operationId !== intent.operation_id)) failure("CONTACT_POLICY_INVALIDATED", "Owner 策略版本已经失效");
    if (previous?.operationId === intent.operation_id && hash(previous.intent) !== hash(intent)) failure("CONTACT_POLICY_CONFLICT", "同一 Owner 操作的参数发生变化");
    if (previous?.operationId === intent.operation_id && previous.phase === "invalidated") failure("CONTACT_POLICY_INVALIDATED", "原 Owner 同步操作已确认未应用，不能重新执行");
    if (previous?.operationId === intent.operation_id && previous.phase === "applied") return previous;
    if (previous?.phase === "prepared" && previous.operationId !== intent.operation_id) failure("CONTACT_POLICY_PENDING", "当前联系人仍有未完成同步意图");
    const sourceValue: ContactRestriction = { restriction_source: intent.restriction_source, ...(intent.source_revision === undefined ? {} : { source_revision: intent.source_revision }) };
    const expectedSources = restrictions([...(previous?.restrictions ?? []).filter(value => value.restriction_source !== intent.restriction_source || intent.action === "contact_remove"),
      ...(intent.action === "contact_block" ? [sourceValue] : [])]);
    if (hash(expectedSources) !== hash(intent.restrictions)) failure("CONTACT_POLICY_CONFLICT", "Owner 操作只能修改指定的屏蔽来源");
    const record: ContactOwnerPolicy = { binding: structuredClone(binding), peerAid: intent.applicant_aid, authority: "mirror", removed: true,
      contactGeneration: intent.expectedContactGeneration, policyRevision: intent.policy_revision, operationId: intent.operation_id, restrictions: restrictions(intent.restrictions),
      phase: "prepared", accessRevision: intent.expectedAccessRevision, intent: structuredClone(intent),
      priorRestrictions: structuredClone(previous?.operationId === intent.operation_id ? previous.priorRestrictions : previous?.restrictions ?? []) };
    await this.savePolicy(record, previous ?? null);
    let snapshot = await this.port.queryTarget(binding, intent.applicant_aid, intent.operation_id, guard); this.snapshot(snapshot, binding, intent.applicant_aid);
    await this.confirmInvalidation(record, snapshot, guard);
    if (snapshot.operationId !== intent.operation_id || snapshot.policyRevision !== intent.policy_revision) {
      if (snapshot.accessRevision !== intent.expectedAccessRevision || snapshot.contactGeneration !== intent.expectedContactGeneration) failure("CONTACT_POLICY_CONFLICT", "目标策略版本已变化，未应用 Owner 操作");
      await this.current(binding, guard); await this.port.applyTarget(binding, intent, guard);
      snapshot = await this.port.queryTarget(binding, intent.applicant_aid, intent.operation_id, guard); this.snapshot(snapshot, binding, intent.applicant_aid);
      await this.confirmInvalidation(record, snapshot, guard);
    }
    if (snapshot.operationId !== intent.operation_id || snapshot.policyRevision !== intent.policy_revision || snapshot.blocked !== !!intent.restrictions.length
      || snapshot.contactGeneration < intent.expectedContactGeneration + (intent.action === "contact_unblock" ? 0 : 1)) failure("CONTACT_POLICY_UNCONFIRMED", "目标关系写入尚未得到匹配回读");
    await this.current(binding, guard);
    const applied: ContactOwnerPolicy = { ...record, phase: "applied", contactGeneration: snapshot.contactGeneration, accessRevision: snapshot.accessRevision };
    await this.savePolicy(applied, record); return structuredClone(applied);
  }
  private async sourcesCurrent(record: ContactOwnerPolicy): Promise<boolean> {
    const inherited = record.restrictions.filter(value => ["owner_directory", "channel_rule"].includes(value.restriction_source));
    if (!inherited.length) return true;
    if (!this.port.ownerSources) return false;
    const current = restrictions(await this.port.ownerSources(record.binding, record.peerAid));
    return inherited.every(value => current.some(item => hash(item) === hash(value)));
  }
  async refreshOwnerSources(binding: FriendBinding, peer: string, guard: () => Promise<void>): Promise<void> {
    await this.current(binding, guard, true);
    const previous = this.currentPolicy(binding, peer);
    if (!previous || previous.authority !== "owner" || !this.port.ownerSources) return;
    const current = restrictions(await this.port.ownerSources(binding, peer)).filter(value => ["owner_directory", "channel_rule"].includes(value.restriction_source));
    for (const source of ["owner_directory", "channel_rule"] as const) {
      const before = this.currentPolicy(binding, peer)?.restrictions.find(value => value.restriction_source === source), after = current.find(value => value.restriction_source === source);
      if (hash(before) !== hash(after)) await this.sync(binding, peer, after ? "contact_block" : "contact_unblock", source, guard, after?.source_revision);
    }
  }
  async recover(guard: () => Promise<void> = async () => {}): Promise<void> {
    const errors: unknown[] = [];
    for (const record of this.state.policies.filter(value => value.phase === "prepared")) {
      try {
        if (record.authority === "owner" && this.supported(record.binding, "target")) await this.synchronize(record.binding, record.peerAid, guard);
        else if (record.authority === "mirror" && this.supported(record.binding)) await this.applyOwnerIntent(record.binding, record.binding.ownerAid, record.intent!, guard);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "部分 Owner 策略意图尚未恢复");
  }
  async remoteAutoReject(binding: FriendBinding, context: AutoRejectContext, guard: () => Promise<void>): Promise<{ decision: InviteResult; delivered: boolean } | undefined> {
    return this.operation(() => this.remoteAutoRejectOnce(binding, context, guard));
  }
  private async remoteAutoRejectOnce(binding: FriendBinding, context: AutoRejectContext, guard: () => Promise<void>): Promise<{ decision: InviteResult; delivered: boolean } | undefined> {
    await this.current(binding, guard);
    if (!validInvite(context.invite) || context.invite.target_aid !== binding.aid || ![context.invite.applicant_aid, binding.aid].includes(context.from)
      || !id(context.requestId) || !id(context.sourceMessageId) || !integer(context.contactGeneration) || !integer(context.policyGeneration)
      || context.invite.created_at_ms > Date.now() + 60_000) failure("CONTACT_POLICY_INVALID", "静默拒绝的原邀请或来源无效");
    if (this.port.verifyInvite && !await this.port.verifyInvite(binding, context.invite)) failure("CONTACT_POLICY_INVALID", "静默拒绝原邀请未通过核验");
    const record = this.currentPolicy(binding, context.invite.applicant_aid);
    if (!record || record.phase !== "applied" || !record.restrictions.length || record.contactGeneration !== context.policyGeneration) return undefined;
    if (binding.canApprove && record.authority === "owner") {
      if (!await this.sourcesCurrent(record)) return undefined;
      const event = this.request(binding, context, record), file = await this.loadAuto(binding.aid, event.backlog === true), old = file.tasks.find(value => value.request.event_id === event.event_id);
      if (old && hash(old.request.invite) !== hash(event.invite)) failure("CONTACT_POLICY_CONFLICT", "原邀请内容发生变化");
      if (!old) {
        const task: AutoTask = { binding: structuredClone(binding), request: event, role: "local", state: "queued" };
        task.result = this.decision(task);
        await this.current(binding, guard, true); await this.saveTask(task);
      }
      await this.flush();
      const saved = this.auto.get(this.autoKey(binding.aid, event.backlog === true))?.tasks.find(value => value.request.event_id === event.event_id);
      return saved?.result && saved.state !== "invalidated" ? { decision: structuredClone(saved.result), delivered: ["sent", "expired"].includes(saved.state) } : undefined;
    }
    if (!this.supported(binding) || record.authority !== "mirror") return undefined;
    const request = this.request(binding, context, record), file = await this.loadAuto(binding.aid, request.backlog === true), old = file.tasks.find(value => value.request.event_id === request.event_id);
    if (old && hash(old.request.invite) !== hash(request.invite)) failure("CONTACT_POLICY_CONFLICT", "同一静默任务的原邀请发生变化");
    if (old && (old.state === "invalidated" || old.request.policy_revision !== request.policy_revision || old.request.contact_generation !== request.contact_generation)) return undefined;
    if (!old) await this.saveTask({ binding: structuredClone(binding), request, role: "target", state: "waiting_owner" });
    const task = old ?? { binding, request, role: "target" as const, state: "waiting_owner" as const };
    if (task.ack?.result && ["queued", "sent", "expired"].includes(task.ack.state)) {
      return { decision: structuredClone(task.ack.result), delivered: task.ack.state !== "queued" };
    }
    if (!["sent", "expired", "invalidated", "queued"].includes(task.state)) {
      await this.send(binding, binding.aid, binding.ownerAid, request, async () => {
        await guard(); const latest = this.currentPolicy(binding, context.invite.applicant_aid);
        if (!latest || latest.phase !== "applied" || latest.policyRevision !== request.policy_revision || latest.contactGeneration !== request.contact_generation
          || !latest.restrictions.length) failure("CONTACT_POLICY_INVALIDATED", "发送静默请求前 Owner 授权已变化");
      }, `friend-auto-request-${request.event_id}`);
    }
    // 远端结果由真实 Owner 投递；目标只能查询 ACK，不能代签或重复投递结果。
    return undefined;
  }
  private request(binding: FriendBinding, context: AutoRejectContext, record: ContactOwnerPolicy): AutoRequest {
    return { type: "friend.auto_reject.request.v1", schema_version: 1, event_id: context.requestId, source_message_id: context.sourceMessageId,
      invite: structuredClone(context.invite), target_agent_aid: binding.aid, applicant_aid: context.invite.applicant_aid, owner_aid: binding.ownerAid,
      relation_version: binding.relationVersion, association: binding.association, policy_revision: record.policyRevision,
      contact_generation: record.contactGeneration, requestGeneration: context.contactGeneration,
      ...(context.backlog === true ? { backlog: true as const } : {}) };
  }
  remoteAutoRejectStatus(binding: FriendBinding, eventId: string): ContactAutoRejectAck | undefined {
    const task = [...this.auto.values()].filter(value => value.aid === binding.aid).flatMap(value => value.tasks)
      .find(value => value.request.event_id === eventId && sameBinding(value.binding, binding));
    return task?.ack ? structuredClone(task.ack) : undefined;
  }
  private decision(task: AutoTask): InviteResult {
    const now = Date.now(), invite = task.request.invite;
    return { type: "friend.invite.result.v1", schema_version: 1, invite_id: invite.invite_id, applicant_aid: invite.applicant_aid,
      target_aid: invite.target_aid, responder_aid: task.binding.ownerAid, relation_version: task.binding.relationVersion,
      status: now >= invite.expires_at_ms ? "expired" : "rejected", decision_id: `friend-auto-${hash([task.binding.ownerAid, invite.target_aid, invite.applicant_aid, invite.invite_id])}`, decided_at_ms: now };
  }
  async capture(self: string, raw: unknown): Promise<boolean> {
    if (!object(raw) || !object(raw.payload) || !messageTypes.has(raw.payload.type)) return false;
    if (this.closed) failure("CONTACT_POLICY_STOPPED", "联系人策略收件已停止");
    const from = raw.from ?? raw.envelope?.from, payload = raw.payload;
    if (!aid(self) || !aid(from) || raw.to !== self || raw.encrypted !== true || raw.group_id || raw.group_aid || !id(raw.message_id)
      || raw.envelope?.from !== undefined && raw.envelope.from !== from || raw.envelope?.to !== undefined && raw.envelope.to !== self
      || !aid(payload.target_agent_aid)) return true;
    const binding = await this.port.binding(payload.target_agent_aid), guard = async () => {};
    await this.current(binding, guard);
    if (!matchesScope(payload, binding)) return true;
    if (payload.type.startsWith("friend.contacts.capabilities.")) {
      if (!id(payload.request_id) || payload.schema_version !== 1) return true;
      if (payload.type === "friend.contacts.capabilities.query.v1") {
        if (!(self === binding.ownerAid && from === binding.aid && binding.canApprove || self === binding.aid && from === binding.ownerAid)) return true;
        await this.send(binding, self, from, { ...payload, type: "friend.contacts.capabilities.result.v1", schema_version: 1,
          policy_sync_version: this.port.queryTarget && this.port.applyTarget ? 1 : 0, auto_reject_version: 1,
          scope: { target_agent_aid: binding.aid, owner_aid: binding.ownerAid } }, guard);
      } else {
        const endpoint = self === binding.aid && from === binding.ownerAid ? "owner" : self === binding.ownerAid && from === binding.aid && binding.canApprove ? "target" : undefined;
        if (!endpoint) return true;
        const key = this.capabilityKey(binding, endpoint), pending = this.challenges.get(key);
        if (!pending || pending.requestId !== payload.request_id || pending.expiresAt <= Date.now() || !sameBinding(pending.binding, binding)
          || pending.connection !== this.port.connection(binding.aid)) return true;
        this.challenges.delete(key); this.capabilities.delete(key);
        if (payload.policy_sync_version === 1 && payload.auto_reject_version === 1 && object(payload.scope)
          && payload.scope.target_agent_aid === binding.aid && payload.scope.owner_aid === binding.ownerAid) this.capabilities.set(key, { binding: structuredClone(binding), connection: pending.connection });
      }
      return true;
    }
    if (payload.type === "friend.auto_reject.request.v1") {
      if (self !== binding.ownerAid || from !== binding.aid || !binding.canApprove || !validRequest(payload) || payload.invite.created_at_ms > Date.now() + 60_000) return true;
      if (this.port.verifyInvite && !await this.port.verifyInvite(binding, payload.invite)) return true;
      if (payload.backlog && (!this.port.verifyBacklog || !await this.port.verifyBacklog(binding, payload.invite, payload.source_message_id))) {
        failure("CONTACT_POLICY_BACKLOG_UNVERIFIED", "该旧申请不在 Owner 已登记的迁移清单中，不能占用迁移快照额度");
      }
      await this.operation(async () => {
        const file = await this.loadAuto(binding.aid, payload.backlog === true), old = file.tasks.find(value => value.request.event_id === payload.event_id
          || value.request.invite.invite_id === payload.invite.invite_id && value.request.applicant_aid === payload.applicant_aid);
        if (old) { if (hash(old.request) !== hash(payload)) failure("CONTACT_POLICY_CONFLICT", "重复静默请求与持久原邀请不匹配"); return; }
        await this.saveTask({ binding: structuredClone(binding), request: structuredClone(payload), role: "owner", state: "waiting_policy" });
      });
    } else if (self === binding.aid && from === binding.ownerAid) {
      await this.operation(async () => {
        const task = [...this.auto.values()].filter(value => value.aid === binding.aid).flatMap(value => value.tasks)
          .find(value => value.role === "target" && value.request.event_id === payload.event_id);
        if (!task || !validAck(payload, task)) return;
        if (task.ack && (task.ack.decision_id && payload.decision_id !== task.ack.decision_id || ["sent", "expired", "invalidated"].includes(task.ack.state) && payload.state !== task.ack.state)) return;
        await this.saveTask({ ...task, ack: structuredClone(payload), state: payload.state });
      });
    }
    return true;
  }
  async flush(): Promise<void> {
    if (this.working) return this.working;
    this.working = this.drain(); try { await this.working; } finally { this.working = undefined; }
  }
  private async sendAck(task: AutoTask, state: ContactAutoRejectAck["state"], guard: () => Promise<void>): Promise<void> {
    if (task.ackedState === state) return;
    const ack: ContactAutoRejectAck = { type: "friend.auto_reject.ack.v1", schema_version: 1, event_id: task.request.event_id,
      target_agent_aid: task.binding.aid, applicant_aid: task.request.applicant_aid, owner_aid: task.binding.ownerAid,
      relation_version: task.binding.relationVersion, association: task.binding.association, policy_revision: task.request.policy_revision,
      contact_generation: task.request.contact_generation, invite_id: task.request.invite.invite_id,
      ...(task.result ? { decision_id: task.result.decision_id, result: structuredClone(task.result) } : {}), state };
    await this.saveTask(task);
    const receipt = await this.send(task.binding, task.binding.ownerAid, task.binding.aid, ack, guard, `friend-auto-ack-${task.request.event_id}-${state}`);
    if (!persistentReceipt(receipt)) failure("CONTACT_POLICY_UNCONFIRMED", "静默拒绝确认尚未取得持久投递回执");
    task.ackedState = state; await this.saveTask(task);
  }
  private async drain(): Promise<void> {
    const errors: unknown[] = [];
    await this.serial(async () => {
      for (const [key, file] of this.auto) {
        const tasks = file.tasks.filter(value => value.request.invite.expires_at_ms + lifetime > Date.now());
        if (tasks.length === file.tasks.length) continue;
        if (!tasks.length) { await rm(this.autoPath(file.aid, file.backlog === true), { force: true }); this.auto.delete(key); }
        else { const next: AutoState = { ...file, tasks }; await this.write(this.autoPath(file.aid, file.backlog === true), next, (file.backlog ? 32 : 2) * 1024 * 1024); this.auto.set(key, next); }
      }
    });
    for (const file of this.auto.values()) for (const original of file.tasks) {
      if (this.closed || original.role === "target" || original.role === "local" && ["sent", "expired", "invalidated"].includes(original.state)
        || ["sent", "expired", "invalidated"].includes(original.state) && original.ackedState === original.state) continue;
      let task = structuredClone(original);
      const guard = async () => { await this.current(task.binding, async () => {}, true); };
      try {
        await guard();
        const policy = this.currentPolicy(task.binding, task.request.applicant_aid);
        if (!policy || policy.authority !== "owner" || policy.phase !== "applied" || !policy.restrictions.length
          || policy.policyRevision !== task.request.policy_revision || policy.contactGeneration !== task.request.contact_generation) {
          task.state = "invalidated";
        } else if ((task.role !== "local" && !this.supported(task.binding, "target")) || !await this.sourcesCurrent(policy)) { task.state = "waiting_policy"; await this.saveTask(task); continue; }
        else if (!task.result) {
          task.result = this.decision(task); task.state = "queued"; await this.saveTask(task);
        }
        if (task.result && !["sent", "expired", "invalidated"].includes(task.state)) {
          const before = async () => {
            await guard(); const latest = this.currentPolicy(task.binding, task.request.applicant_aid);
            if (!latest || latest.phase !== "applied" || latest.policyRevision !== task.request.policy_revision
              || latest.contactGeneration !== task.request.contact_generation || !latest.restrictions.length || !await this.sourcesCurrent(latest)) failure("CONTACT_POLICY_INVALIDATED", "拒绝投递前 Owner 屏蔽授权已失效");
          };
          const receipt = await this.send(task.binding, task.binding.ownerAid, task.request.applicant_aid, task.result, before, task.result.decision_id);
          if (!persistentReceipt(receipt)) failure("CONTACT_POLICY_UNCONFIRMED", "拒绝结果尚未取得持久投递回执");
          task.state = task.result.status === "expired" ? "expired" : "sent"; delete task.error; await this.saveTask(task);
        }
        if (task.role === "local") continue;
        if (task.state === "waiting_policy" || task.state === "waiting_owner") continue;
        await this.sendAck(task, task.state as ContactAutoRejectAck["state"], guard);
      } catch (error) {
        if ((error as { code?: string }).code === "CONTACT_POLICY_INVALIDATED") task.state = "invalidated";
        task.error = error instanceof Error ? error.message : String(error); await this.saveTask(task);
        if (task.role === "owner" && task.result && task.state === "queued") {
          try { await this.sendAck(task, "queued", guard); } catch (ackError) { errors.push(ackError); }
        }
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "部分 Owner 静默拒绝任务尚未完成");
  }
  async close(): Promise<void> { this.closed = true; this.invalidate(); await this.working; await this.operations; await this.writes; }
}

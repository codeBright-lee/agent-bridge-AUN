import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AunMenu, FriendAccessSnapshot } from "./menu";
import { AID_PATTERN } from "../../aid-pattern";
import { FriendAutoRejections, type AutoRejectionGroup } from "./friend-auto-rejections";
import type { ContactRestriction, ContactRestrictionSource } from "./contact-owner-policies";

const lifetime = 3 * 86400000, capacity = 2048;
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,512}$/.test(value);
const validAid = (value: unknown): value is string => typeof value === "string" && AID_PATTERN.test(value);
export interface FriendBinding {
  aid: string; pluginId: string; ownerAid: string; relationVersion: number; association: string; canApprove: boolean;
}
export interface FriendPort {
  agents(): Array<{ aid: string; pluginId: string; label?: string }>;
  binding(aid: string): Promise<FriendBinding>;
  peerOwner(aid: string, viaAid: string): Promise<string>;
  verifyResult(target: string, viaAid: string, responder: string, relationVersion?: number): Promise<boolean>;
  menu: AunMenu;
  grantManagement?(binding: FriendBinding, peer: string, guard: () => Promise<void>, context?: { sourceId: string; contactGeneration: number }): Promise<void>;
  revokeManagement?(binding: FriendBinding, peer: string, generation: number, guard: () => Promise<void>): Promise<{ managementState?: string; reason?: string } | void>;
  runContact?<T>(aid: string, run: () => Promise<T>): Promise<T>;
  autoReject?(binding: FriendBinding, context: AutoRejectContext, guard: () => Promise<void>): Promise<{ decision: InviteResult; delivered: boolean } | undefined>;
  authorizeOwnerContact?(binding: FriendBinding, peer: string, action: ContactAction, authorization: ContactOwnerAuthorization, guard: () => Promise<void>): Promise<void>;
  contactApplied?(binding: FriendBinding, peer: string, action: ContactAction, operationId: string, guard: () => Promise<void>, authorization?: ContactOwnerAuthorization): Promise<void>;
  send(from: string, to: string, payload: Record<string, unknown>, params: Record<string, unknown>, guard: () => Promise<void>): Promise<unknown>;
  log(message: string, fields: Record<string, unknown>): void;
}
export interface Invite {
  type: "friend.invite.v1"; schema_version: 1; invite_id: string; applicant_aid: string; target_aid: string;
  created_at_ms: number; expires_at_ms: number; introduction: string; qr_proof?: unknown;
}
export interface InviteResult extends Record<string, unknown> {
  type: "friend.invite.result.v1"; schema_version: 1; invite_id: string; applicant_aid: string; target_aid: string; responder_aid: string;
  status: "accepted" | "rejected" | "expired" | "invalidated" | "not_approved" | "temporary";
  decision_id: string; decided_at_ms: number; relation_version?: number; expires_at_ms?: number;
}
export interface AutoRejectContext {
  requestId: string; invite: Invite; from: string; sourceMessageId: string; contactGeneration: number; policyGeneration: number; policySource: string;
  backlog?: boolean;
}
export type ContactAction = "remove" | "block" | "unblock";
export interface ContactExpectation { ownerAid: string; relationVersion: number; association: string; expectedAccessRevision: string; }
export interface ContactOwnerAuthorization {
  operationId: string; policyRevision: number; expectedContactGeneration: number;
  restrictions: ContactRestriction[]; restrictionSource: ContactRestrictionSource;
}
export interface ContactView {
  aid: string; label?: string; sources: string[]; state: "friend" | "blocked" | "removed"; contactGeneration: number;
  canRemove: boolean; canBlock: boolean; canUnblock: boolean; reason?: string;
}
interface Receipt { id: string; aid: string; from: string; messageId: string; receivedAt: number; payload: Record<string, any>; state: "pending" | "processed" | "quarantined"; error?: string; contactGeneration?: number; transferKey?: string; }
interface Request {
  id: string; peer: string; binding: FriendBinding; invite: Invite; state: "pending" | "processing" | "approved" | "rejected" | "internal" | "expired" | "invalidated";
  createdAt: number; expiresAt: number; revision: string; introduction: string; decisionId?: string; action?: "approve" | "reject"; decidedAt?: number;
  proofId?: string; qrProof?: { version: 1; token: string };
  reciprocal?: { invite: Invite; result?: InviteResult };
  contactGeneration?: number; transferKey?: string;
}
interface Outbox { id: string; from: string; to: string; binding: FriendBinding; payload: Record<string, unknown>; sent: boolean; initiated?: true; result?: InviteResult; localGrant?: "pending" | "applied" | "cancelled"; contactGeneration?: number; cancelled?: true; transferKey?: string; }
interface ContactOperation {
  id: string; binding: FriendBinding; peer: string; action: ContactAction; generation: number; expectedAccessRevision: string;
  phase: "intent" | "revoking" | "completed" | "invalidated"; managementState?: string; reason?: string; error?: string;
  result?: Record<string, unknown>;
  ownerAuthorization?: ContactOwnerAuthorization;
  initialContact?: { explicit: boolean; removed: boolean; restrictions: ContactRestriction[] };
}
interface State { schemaVersion: 1; inbox: Receipt[]; requests: Request[]; outbox: Outbox[]; contactOperations?: ContactOperation[]; }
export interface FriendAgentView extends Partial<FriendAccessSnapshot> {
  aid: string; pluginId: string; label?: string; ownerAid?: string; canApprove: boolean; error?: string;
  relationVersion?: number; association?: string; contactManagementSupported?: boolean; contacts?: ContactView[]; directoryError?: string;
  contactOperations?: Array<{ operationId: string; peerAid: string; action: ContactAction; phase: string; expectedAccessRevision: string;
    ownerAid: string; relationVersion: number; association: string; state: string; result?: Record<string, unknown>; managementState?: string; error?: string;
    policyRevision?: number; expectedContactGeneration?: number; restrictions?: ContactRestriction[]; restrictionSource?: ContactRestrictionSource; retryable?: true }>;
  invitations?: Array<{ inviteId: string; peer: string; state: string; createdAt: number; expiresAt: number }>;
  requests: Array<{ id: string; peer: string; state: string; createdAt: number; expiresAt: number; revision?: string; introduction?: string;
    reciprocal?: { inviteId: string; state: string; expiresAt: number } }>;
}
export class FriendError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function parseInvite(value: unknown): Invite {
  if (!object(value) || value.type !== "friend.invite.v1" || value.schema_version !== 1 || !validId(value.invite_id)
    || !validAid(value.applicant_aid) || !validAid(value.target_aid) || value.applicant_aid === value.target_aid
    || !Number.isSafeInteger(value.created_at_ms) || value.created_at_ms <= 0 || !Number.isSafeInteger(value.expires_at_ms)
    || value.expires_at_ms !== value.created_at_ms + lifetime || typeof value.introduction !== "string" || !value.introduction.trim()
    || value.introduction.includes("\0")) throw new FriendError("FRIEND_INVALID", "好友邀请格式无效");
  if (value.qr_proof !== undefined) parseProof(value.qr_proof);
  return structuredClone(value) as Invite;
}
function parseProof(value: unknown): { version: 1; token: string } {
  if (!object(value) || value.version !== 1 || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) throw new FriendError("FRIEND_INVALID", "好友二维码凭据格式无效");
  return { version: 1, token: value.token };
}
function parseResult(value: unknown): InviteResult {
  if (!object(value) || value.type !== "friend.invite.result.v1" || value.schema_version !== 1 || !validId(value.invite_id)
    || !validAid(value.applicant_aid) || !validAid(value.target_aid) || value.applicant_aid === value.target_aid || !validAid(value.responder_aid)
    || !["accepted", "rejected", "expired", "invalidated", "not_approved", "temporary"].includes(value.status)
    || !validId(value.decision_id) || !Number.isSafeInteger(value.decided_at_ms) || value.decided_at_ms <= 0
    || value.relation_version != null && (!Number.isSafeInteger(value.relation_version) || value.relation_version < 1)
    || value.status === "temporary" && (!Number.isSafeInteger(value.expires_at_ms) || value.expires_at_ms <= value.decided_at_ms)
    || value.status !== "temporary" && value.expires_at_ms !== undefined) throw new FriendError("FRIEND_INVALID", "好友申请结果格式无效");
  const result = structuredClone(value);
  if (result.relation_version === null) delete result.relation_version;
  return result as InviteResult;
}
function matchesResult(result: InviteResult, invite: Invite): boolean {
  return result.invite_id === invite.invite_id && result.applicant_aid === invite.applicant_aid && result.target_aid === invite.target_aid
    && result.decided_at_ms >= invite.created_at_ms - 60_000
    && (!["accepted", "temporary"].includes(result.status) || result.decided_at_ms < invite.expires_at_ms);
}
function sameBinding(a: FriendBinding, b: FriendBinding): boolean {
  return a.aid === b.aid && a.pluginId === b.pluginId && a.ownerAid === b.ownerAid && a.relationVersion === b.relationVersion && a.association === b.association;
}
function validBinding(value: unknown): value is FriendBinding {
  return object(value) && validAid(value.aid) && validAid(value.ownerAid) && typeof value.pluginId === "string" && !!value.pluginId
    && typeof value.association === "string" && !!value.association && Number.isSafeInteger(value.relationVersion) && value.relationVersion > 0 && typeof value.canApprove === "boolean";
}
function validRequest(value: unknown): boolean {
  try {
    if (!object(value) || !validId(value.id) || !validBinding(value.binding) || !validAid(value.peer) || typeof value.revision !== "string"
      || !["pending", "processing", "approved", "rejected", "internal", "expired", "invalidated"].includes(value.state)
      || value.contactGeneration !== undefined && (!Number.isSafeInteger(value.contactGeneration) || value.contactGeneration < 0)
      || value.transferKey !== undefined && !validId(value.transferKey)) return false;
    const invite = parseInvite(value.invite);
    if (invite.target_aid !== value.binding.aid || invite.applicant_aid !== value.peer || value.createdAt !== invite.created_at_ms
      || value.expiresAt !== invite.expires_at_ms || value.introduction !== invite.introduction) return false;
    if (value.action !== undefined || value.state === "processing") {
      if (!["approve", "reject"].includes(value.action) || !validId(value.decisionId) || !Number.isSafeInteger(value.decidedAt)
        || value.decidedAt < invite.created_at_ms - 60_000 || value.decidedAt >= invite.expires_at_ms) return false;
    }
    if (value.proofId !== undefined || value.qrProof !== undefined) { if (!validId(value.proofId)) return false; parseProof(value.qrProof); }
    if (value.reciprocal !== undefined) {
      if (!object(value.reciprocal) || value.action !== "approve" || !["processing", "approved"].includes(value.state)) return false;
      const reverse = parseInvite(value.reciprocal.invite);
      if (reverse.applicant_aid !== value.binding.aid || reverse.target_aid !== value.peer || reverse.created_at_ms < value.decidedAt) return false;
      if (value.reciprocal.result !== undefined && !matchesResult(parseResult(value.reciprocal.result), reverse)) return false;
    }
    return true;
  } catch { return false; }
}
function validOutbox(value: unknown): boolean {
  if (!object(value) || !validId(value.id) || !validBinding(value.binding) || !object(value.payload) || typeof value.sent !== "boolean") return false;
  if (value.localGrant !== undefined && (!["pending", "applied", "cancelled"].includes(value.localGrant) || !value.initiated || value.result?.status !== "accepted")) return false;
  if (value.contactGeneration !== undefined && (!Number.isSafeInteger(value.contactGeneration) || value.contactGeneration < 0)
    || value.cancelled !== undefined && value.cancelled !== true || value.transferKey !== undefined && !validId(value.transferKey)) return false;
  const payload = value.payload, binding = value.binding;
  if (payload.type === "friend.invite.v1") {
    try { const invite = parseInvite(payload); return (value.initiated === undefined || value.initiated === true)
      && (value.result === undefined || value.initiated === true && matchesResult(parseResult(value.result), invite))
      && value.from === binding.aid && value.to === invite.target_aid && invite.applicant_aid === binding.aid; }
    catch { return false; }
  }
  if (value.initiated !== undefined || value.result !== undefined) return false;
  if (payload.relation_version !== binding.relationVersion) return false;
  if (payload.type === "friend.request.v1") {
    try {
      const invite = parseInvite(payload.invite);
      return payload.schema_version === 1 && validId(payload.event_id) && validId(payload.source_message_id) && value.from === binding.aid && value.to === binding.ownerAid
        && payload.owner_aid === binding.ownerAid && payload.target_agent_aid === binding.aid && validAid(payload.applicant_aid) && invite.applicant_aid === payload.applicant_aid
        && invite.target_aid === binding.aid && Number.isSafeInteger(payload.received_at_ms) && payload.received_at_ms > 0
        && ["not_in_contacts", "scope_extension"].includes(payload.reason) && payload.introduction?.payload_type === "text" && payload.introduction.text === invite.introduction
        && (payload.proof_id === undefined && payload.qr_proof === undefined || validId(payload.proof_id) && !!parseProof(payload.qr_proof));
    } catch { return false; }
  }
  return payload.type === "friend.invite.result.v1" && payload.schema_version === 1 && value.from === binding.ownerAid && value.to === payload.applicant_aid
    && validAid(value.to) && payload.target_aid === binding.aid && payload.responder_aid === binding.ownerAid && validId(payload.invite_id)
    && ["accepted", "rejected", "expired", "invalidated", "not_approved"].includes(payload.status) && validId(payload.decision_id)
    && Number.isSafeInteger(payload.decided_at_ms) && payload.decided_at_ms > 0;
}
function validRestrictions(value: unknown): value is ContactRestriction[] {
  return Array.isArray(value) && value.length <= 4 && value.every(row => object(row)
    && Object.keys(row).every(key => key === "restriction_source" || key === "source_revision")
    && ["manual", "legacy_local", "owner_directory", "channel_rule"].includes(row.restriction_source)
    && (row.source_revision === undefined || validId(row.source_revision))) && new Set(value.map(row => row.restriction_source)).size === value.length;
}
function restrictionDigest(values: ContactRestriction[]): string {
  return digest(values.map(row => ({ restriction_source: row.restriction_source, ...(row.source_revision === undefined ? {} : { source_revision: row.source_revision }) }))
    .sort((left, right) => left.restriction_source.localeCompare(right.restriction_source)));
}
function validContactOperation(value: unknown): value is ContactOperation {
  if (!object(value) || !validId(value.id) || !validBinding(value.binding) || !validAid(value.peer) || value.peer === value.binding.aid
    || !["remove", "block", "unblock"].includes(value.action) || !Number.isSafeInteger(value.generation) || value.generation < 0
    || typeof value.expectedAccessRevision !== "string" || !value.expectedAccessRevision || !["intent", "revoking", "completed", "invalidated"].includes(value.phase)
    || value.initialContact !== undefined && (!object(value.initialContact) || typeof value.initialContact.explicit !== "boolean"
      || typeof value.initialContact.removed !== "boolean" || !validRestrictions(value.initialContact.restrictions))
    || value.phase === "invalidated" && (!value.initialContact || typeof value.error !== "string" || !value.error || value.result !== undefined)) return false;
  const authorization = value.ownerAuthorization;
  if (authorization !== undefined && (!object(authorization) || authorization.operationId !== value.id || !Number.isSafeInteger(authorization.policyRevision)
    || authorization.policyRevision < 1 || authorization.expectedContactGeneration !== value.generation
    || !validRestrictions(authorization.restrictions) || !["manual", "legacy_local", "owner_directory", "channel_rule"].includes(authorization.restrictionSource))) return false;
  if (value.result !== undefined) {
    const result = value.result;
    if (!object(result) || value.phase !== "completed" || result.operationId !== value.id || result.aid !== value.binding.aid || result.peerAid !== value.peer
      || result.ownerAid !== value.binding.ownerAid || result.relationVersion !== value.binding.relationVersion || result.association !== value.binding.association
      || result.expectedAccessRevision !== value.expectedAccessRevision || typeof result.accessRevision !== "string" || !result.accessRevision
      || result.state !== (value.action === "remove" ? "removed" : value.action === "block" ? "blocked" : "unblocked")
      || result.contactGeneration !== value.generation + (value.action === "unblock" ? 0 : 1)
      || !["revoked", "retained", "none", "not_applicable"].includes(result.managementState)
      || authorization && (result.policyRevision !== authorization.policyRevision || result.expectedContactGeneration !== authorization.expectedContactGeneration
        || !validRestrictions(result.restrictions) || restrictionDigest(result.restrictions) !== restrictionDigest(authorization.restrictions)
        || result.restrictionSource !== authorization.restrictionSource || typeof result.blocked !== "boolean" || authorization.restrictions.length && !result.blocked)) return false;
  }
  return true;
}
function parseReceiptInvite(receipt: Receipt): { invite: Invite; proofId?: string; qrProof?: { version: 1; token: string } } {
  let proofId: string | undefined, qrProof: { version: 1; token: string } | undefined;
  const payload = receipt.payload;
  const invite = parseInvite(payload.type === "friend.invite.v1" ? payload : payload.invite);
  const target = invite.target_aid;
  if (!["friend.invite.v1", "friend.invite.proof.v1", "friend.request.v1"].includes(payload.type)) throw new FriendError("FRIEND_INVALID", "不支持的好友控制消息");
  if (payload.type === "friend.invite.proof.v1" || payload.proof_id !== undefined || payload.qr_proof !== undefined && payload.type === "friend.request.v1") {
    if (payload.schema_version !== 1 || !validId(payload.proof_id)) throw new FriendError("FRIEND_INVALID", "二维码补充凭证缺少有效标识");
    proofId = payload.proof_id; qrProof = parseProof(payload.qr_proof);
  }
  if (payload.type === "friend.request.v1") {
    if (payload.schema_version !== 1 || !validId(payload.event_id) || !validId(payload.source_message_id) || receipt.from !== target
      || payload.target_agent_aid !== target || payload.applicant_aid !== invite.applicant_aid || payload.owner_aid !== receipt.aid
      || !Number.isSafeInteger(payload.relation_version) || payload.relation_version < 1 || !Number.isSafeInteger(payload.received_at_ms)
      || !["not_in_contacts", "scope_extension"].includes(payload.reason)
      || payload.introduction?.payload_type !== "text" || payload.introduction.text !== invite.introduction) throw new FriendError("FRIEND_INVALID", "好友转交信封与申请不匹配");
  } else if (receipt.from !== invite.applicant_aid || receipt.aid !== target) throw new FriendError("FRIEND_INVALID", "好友申请人与真实信封不匹配");
  return { invite, proofId, qrProof };
}
function checkClock(invite: Invite): void {
  if (invite.created_at_ms > Date.now() + 60_000) throw new FriendError("FRIEND_CLOCK_UNAVAILABLE", "好友邀请创建时间超出一分钟时钟偏差，请校准时钟后重试");
}
function persistentReceipt(value: unknown): boolean {
  if (!object(value)) return false;
  if (value.storage === "volatile" || value.ok === false || !["accepted", "sent", "delivered", "duplicate"].includes(value.status)) return false;
  return value.storage === "persistent" || Number.isSafeInteger(value.persistent_seq) && value.persistent_seq > 0
    || value.storage === undefined && value.delivery_mode === "store" && value.status === "delivered" && Number(value.delivered_count) > 0;
}

/** 好友权限仍由 menu 的单一白名单 writer 保存；本文件只保存收据、决定和投递待办。 */
export class AunFriends {
  private state: State = { schemaVersion: 1, inbox: [], requests: [], outbox: [] };
  private writes: Promise<unknown> = Promise.resolve();
  private working?: Promise<void>;
  private rerun = false;
  private readonly applying = new Map<string, Promise<void>>();
  private closed = false;
  private readonly automatic: FriendAutoRejections;
  constructor(private readonly root: string, private readonly port: FriendPort) { this.automatic = new FriendAutoRejections(root); }
  async load(): Promise<void> {
    await this.automatic.load(this.port.agents().map(row => row.aid));
    let raw: string;
    try { raw = await readFile(join(this.root, "friends.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { await this.automatic.prune(); return; } throw error; }
    if (Buffer.byteLength(raw) > 16 * 1024 * 1024) throw new FriendError("FRIEND_STORE_INVALID", "好友账本超过允许大小");
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new FriendError("FRIEND_STORE_INVALID", "好友账本不是有效 JSON"); }
    if (!object(parsed) || parsed.schemaVersion !== 1 || ![parsed.inbox, parsed.requests, parsed.outbox].every(items => Array.isArray(items) && items.length <= capacity)
      || [parsed.inbox, parsed.requests, parsed.outbox].some(items => new Set(items.map((item: any) => item?.id)).size !== items.length)
      || parsed.inbox.some((item: any) => !object(item) || !validId(item.id) || !validAid(item.aid) || !validAid(item.from) || !validId(item.messageId)
        || !Number.isSafeInteger(item.receivedAt) || !object(item.payload) || !["pending", "processed", "quarantined"].includes(item.state)
        || item.contactGeneration !== undefined && (!Number.isSafeInteger(item.contactGeneration) || item.contactGeneration < 0)
        || item.transferKey !== undefined && !validId(item.transferKey))
      || parsed.requests.some((item: any) => !validRequest(item)) || parsed.outbox.some((item: any) => !validOutbox(item))
      || parsed.contactOperations !== undefined && (!Array.isArray(parsed.contactOperations) || parsed.contactOperations.length > capacity
        || new Set(parsed.contactOperations.map((item: any) => item?.id)).size !== parsed.contactOperations.length
        || parsed.contactOperations.some((item: unknown) => !validContactOperation(item)))) throw new FriendError("FRIEND_STORE_INVALID", "好友收件与决定账本无效");
    for (const item of parsed.outbox as Outbox[]) {
      if (item.payload.type === "friend.invite.v1") {
        if (item.initiated) continue;
        const request = (parsed.requests as Request[]).find(row => sameBinding(row.binding, item.binding) && row.peer === item.to
          && row.reciprocal?.invite.invite_id === item.payload.invite_id);
        if (!request || request.state !== "approved" || request.action !== "approve" || digest(request.reciprocal!.invite) !== digest(item.payload)) {
          throw new FriendError("FRIEND_STORE_INVALID", "反向好友申请与已批准决定不匹配");
        }
      } else if (item.payload.type === "friend.request.v1") {
        const inviteId = (item.payload.invite as Record<string, unknown>).invite_id;
        const request = (parsed.requests as Request[]).find(row => sameBinding(row.binding, item.binding) && row.peer === item.payload.applicant_aid && row.invite.invite_id === inviteId);
        if (!request || digest(item.payload.invite) !== digest(request.invite)) throw new FriendError("FRIEND_STORE_INVALID", "好友转交待办与持久申请不匹配");
      } else {
        const request = (parsed.requests as Request[]).find(row => sameBinding(row.binding, item.binding) && row.peer === item.payload.applicant_aid
          && row.invite.invite_id === item.payload.invite_id);
        if (!request || !request.decisionId || request.decisionId !== item.payload.decision_id
          || !["approved", "rejected", "internal", "expired", "invalidated"].includes(request.state) || request.decidedAt !== item.payload.decided_at_ms
          || request.state === "approved" && item.payload.status !== "accepted" || request.state === "rejected" && item.payload.status !== "rejected"
          || request.state === "internal" && item.payload.status !== "accepted" || request.state === "expired" && item.payload.status !== "expired"
          || request.state === "invalidated" && item.payload.status !== "invalidated") throw new FriendError("FRIEND_STORE_INVALID", "好友结果待办与持久决定不匹配");
      }
    }
    for (const request of (parsed.requests as Request[]).filter(row => row.reciprocal)) {
      if (parsed.outbox.filter((item: Outbox) => item.payload.type === "friend.invite.v1" && item.payload.invite_id === request.reciprocal!.invite.invite_id).length !== 1) {
        throw new FriendError("FRIEND_STORE_INVALID", "反向好友申请缺少唯一持久投递待办");
      }
    }
    this.state = parsed as unknown as State;
    await this.restoreTransfers();
    await this.automatic.prune();
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const task = this.writes.then(run); this.writes = task.catch(() => undefined); return task;
  }
  private async save(next: State): Promise<void> {
    const text = `${JSON.stringify(next, null, 2)}\n`;
    if (Buffer.byteLength(text) > 16 * 1024 * 1024 || [next.inbox, next.requests, next.outbox, next.contactOperations ?? []].some(items => items.length > capacity)) throw new FriendError("FRIEND_CAPACITY", "好友账本已达容量上限，请先处理已有待办");
    const temporary = join(this.root, `friends-${randomUUID()}.tmp`);
    try { await writeFile(temporary, text, { flag: "wx", mode: 0o600 }); await rename(temporary, join(this.root, "friends.json")); this.state = next; }
    finally { await rm(temporary, { force: true }); }
  }
  private generation(binding: FriendBinding, peer: string): number { return this.port.menu.contactGeneration(binding.aid, binding.ownerAid, peer); }
  private async currentGeneration(binding: FriendBinding, peer: string, generation: number, approve = false): Promise<void> {
    await this.current(binding, approve);
    if (this.generation(binding, peer) !== generation) throw new FriendError("CONTACT_GENERATION_CHANGED", "联系人代次已变化，旧申请不能恢复已撤销关系");
  }
  private runContact<T>(aid: string, run: () => Promise<T>): Promise<T> { return this.port.runContact ? this.port.runContact(aid, run) : run(); }
  private autoGroup(aid: string, from: string, messageId: string, receivedAt: number, invite: Invite, generation: number, policyGeneration: number, policySource: string, transferKeys: string[] = []): AutoRejectionGroup {
    return { id: digest([aid, invite.applicant_aid, invite.invite_id]), aid, from, messageId, receivedAt, invite: structuredClone(invite),
      contactGeneration: generation, policyGeneration, policySource, transferKeys, state: "waiting_policy" };
  }
  private migrationGroups(binding: FriendBinding, peer: string, policyGeneration: number, source?: string): AutoRejectionGroup[] {
    const groups = new Map<string, AutoRejectionGroup>();
    const local = this.port.menu.contactCapturePolicy(binding.aid, peer);
    const policySource = source ?? (local?.blocked ? local.source : "owner_directory");
    for (const receipt of this.state.inbox) {
      if (receipt.transferKey || !["friend.invite.v1", "friend.invite.proof.v1", "friend.request.v1"].includes(receipt.payload.type)) continue;
      let invite: Invite; try { ({ invite } = parseReceiptInvite(receipt)); } catch { continue; }
      if (receipt.payload.type === "friend.request.v1" && (receipt.aid !== binding.ownerAid || receipt.payload.relation_version !== binding.relationVersion)) continue;
      if (receipt.state === "quarantined" && receipt.error !== "申请人已被明确禁止") continue;
      if (invite.target_aid !== binding.aid || invite.applicant_aid !== peer) continue;
      const request = this.state.requests.find(row => sameBinding(row.binding, binding) && row.invite.invite_id === invite.invite_id && row.peer === peer);
      if (request && !["pending", "processing"].includes(request.state) || request?.reciprocal) continue;
      if (!request && receipt.state === "processed") continue;
      const row = this.autoGroup(binding.aid, receipt.from, receipt.messageId, receipt.receivedAt, invite, request?.contactGeneration ?? receipt.contactGeneration ?? 0, policyGeneration, policySource, [receipt.id]);
      row.binding = binding;
      const old = groups.get(row.id); if (old) old.transferKeys.push(receipt.id); else groups.set(row.id, row);
    }
    for (const request of this.state.requests) {
      if (!sameBinding(request.binding, binding) || request.peer !== peer || request.transferKey || request.reciprocal || !["pending", "processing"].includes(request.state)) continue;
      const id = digest([binding.aid, peer, request.invite.invite_id]);
      const row = groups.get(id) ?? this.autoGroup(binding.aid, peer, `migration-${request.id}`, request.createdAt, request.invite, request.contactGeneration ?? 0, policyGeneration, policySource);
      row.binding = binding; row.transferKeys.push(request.id);
      row.transferKeys.push(...this.state.outbox.filter(item => sameBinding(item.binding, binding)
        && item.payload.type === "friend.request.v1" && (item.payload.invite as Invite).invite_id === request.invite.invite_id).map(item => item.id));
      groups.set(id, row);
    }
    return [...groups.values()];
  }
  private async restoreTransfers(): Promise<void> {
    const groups = this.automatic.groups().map(row => row.group), transfers = new Map<string, AutoRejectionGroup>();
    for (const group of groups) for (const key of group.transferKeys) {
      const old = transfers.get(key); if (old && old.id !== group.id) throw new FriendError("FRIEND_STORE_INVALID", "普通好友记录存在冲突迁移引用");
      transfers.set(key, group);
    }
    for (const receipt of this.state.inbox) {
      if (receipt.transferKey && !groups.some(row => row.id === receipt.transferKey && row.transferKeys.includes(receipt.id))) throw new FriendError("FRIEND_STORE_INVALID", "普通好友收据缺少对应迁移快照");
      const group = transfers.get(receipt.id); if (!group) continue;
      let invite: Invite; try { ({ invite } = parseReceiptInvite(receipt)); } catch { throw new FriendError("FRIEND_STORE_INVALID", "迁移收据的原邀请无效"); }
      if (digest(invite) !== digest(group.invite)) throw new FriendError("FRIEND_STORE_INVALID", "迁移收据与原邀请不匹配");
    }
    for (const request of this.state.requests) {
      if (request.transferKey && !groups.some(row => row.id === request.transferKey && row.transferKeys.includes(request.id))) throw new FriendError("FRIEND_STORE_INVALID", "普通好友申请缺少对应迁移快照");
      const group = transfers.get(request.id); if (group && (digest(group.invite) !== digest(request.invite) || request.reciprocal)) throw new FriendError("FRIEND_STORE_INVALID", "迁移申请与原邀请或活动反向申请冲突");
    }
    for (const item of this.state.outbox) {
      if (item.transferKey && !groups.some(row => row.id === item.transferKey && row.transferKeys.includes(item.id))) throw new FriendError("FRIEND_STORE_INVALID", "普通好友投递缺少对应迁移快照");
      const group = transfers.get(item.id); if (group && (item.payload.type !== "friend.request.v1" || digest(item.payload.invite) !== digest(group.invite))) throw new FriendError("FRIEND_STORE_INVALID", "迁移投递与原邀请不匹配");
    }
    const keys = new Set(transfers.keys());
    if (!keys.size) return;
    await this.serial(async () => {
      const next = structuredClone(this.state);
      next.inbox = next.inbox.filter(row => !keys.has(row.id)); next.requests = next.requests.filter(row => !keys.has(row.id)); next.outbox = next.outbox.filter(row => !keys.has(row.id));
      if (next.inbox.length !== this.state.inbox.length || next.requests.length !== this.state.requests.length || next.outbox.length !== this.state.outbox.length) await this.save(next);
    });
  }
  private async migrateBlocked(binding: FriendBinding, peer: string): Promise<void> {
    const access = await this.port.menu.bindingAccess(binding.aid, peer);
    if (!access.blocked || access.blockSource === "channel_rule") return;
    const rows = this.migrationGroups(binding, peer, this.generation(binding, peer), access.blockSource ?? "owner_directory"); if (!rows.length) return;
    await this.automatic.put(binding.aid, rows, true);
    await this.serial(async () => {
      const next = structuredClone(this.state);
      for (const row of rows) {
        for (const receipt of next.inbox) if (row.transferKeys.includes(receipt.id)) receipt.transferKey = row.id;
        for (const request of next.requests) if (row.transferKeys.includes(request.id)) request.transferKey = row.id;
        for (const item of next.outbox) if (row.transferKeys.includes(item.id)) item.transferKey = row.id;
      }
      await this.save(next);
    });
    await this.restoreTransfers();
  }
  private async putAutomatic(group: AutoRejectionGroup, backlog = false): Promise<void> {
    const existing = this.automatic.groups(group.aid).find(row => row.group.id === group.id);
    await this.automatic.put(group.aid, [group], existing?.backlog ?? backlog);
  }
  private async drainAutomatic(): Promise<void> {
    await this.automatic.prune();
    for (const { group, backlog } of this.automatic.groups()) {
      if (this.closed || !["waiting", "waiting_policy"].includes(group.state)) continue;
      try {
        const binding = await this.port.binding(group.aid);
        const guard = async () => {
          await this.current(binding, binding.canApprove && !this.port.autoReject);
          if (group.binding && !sameBinding(group.binding, binding)) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "自动拒绝所属 Owner 或 Agent 关联已变化");
          if (group.ownerAid && group.ownerAid !== binding.ownerAid || group.association && group.association !== binding.association) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "自动拒绝收件时的 Owner 或 Agent 关联已变化");
          if (group.from !== group.invite.applicant_aid && group.from !== group.aid) throw new FriendError("FRIEND_INVALID", "自动拒绝申请的认证发件人与原申请不符");
          const generation = this.generation(binding, group.invite.applicant_aid);
          if (group.policyGeneration !== generation) {
            const policy = this.port.menu.contactCapturePolicy(group.aid, group.invite.applicant_aid);
            if (group.state !== "waiting_policy" || group.decision || generation <= group.policyGeneration || !policy?.blocked || policy.source === "channel_rule"
              || policy.ownerAid !== binding.ownerAid || policy.target !== binding.association || !(await this.port.menu.bindingAccess(group.aid, group.invite.applicant_aid)).blocked) {
              throw new FriendError("CONTACT_GENERATION_CHANGED", "自动拒绝的屏蔽代次已变化");
            }
            await this.automatic.update(group.aid, group.id, backlog, row => {
              if (row.state !== "waiting_policy" || row.decision) throw new FriendError("CONTACT_GENERATION_CHANGED", "原自动拒绝已经决定，不能提升屏蔽代次");
              row.policyGeneration = generation; row.policySource = policy.source; row.binding = binding;
            });
            group.policyGeneration = generation; group.policySource = policy.source; group.binding = binding;
          }
        };
        await guard();
        let decision = group.decision, ownerDelivery: boolean | undefined;
        if (this.port.autoReject) {
          const outcome = await this.port.autoReject(binding, { requestId: group.id, invite: group.invite, from: group.from,
            sourceMessageId: group.messageId, contactGeneration: group.contactGeneration, policyGeneration: group.policyGeneration, policySource: group.policySource, ...(backlog ? { backlog: true } : {}) }, guard);
          if (outcome) {
            if (decision && digest(decision) !== digest(outcome.decision)) throw new FriendError("FRIEND_INVALID", "真实 Owner 的原自动拒绝决定发生冲突");
            decision = outcome.decision; ownerDelivery = outcome.delivered;
          }
        } else if (!decision && binding.canApprove) {
            const now = Date.now();
            decision = { type: "friend.invite.result.v1", schema_version: 1, invite_id: group.invite.invite_id, applicant_aid: group.invite.applicant_aid,
              target_aid: binding.aid, responder_aid: binding.ownerAid, relation_version: binding.relationVersion,
              status: group.invite.expires_at_ms <= now ? "expired" : "rejected", decision_id: `friend-auto-${group.id}`, decided_at_ms: now };
        }
        if (!decision) { await this.automatic.update(group.aid, group.id, backlog, row => { row.binding = binding; row.state = "waiting_policy"; row.error = "等待真实 Owner 的静默策略确认"; }); continue; }
        if (!group.decision || ownerDelivery !== undefined) {
          decision = parseResult(decision);
          if (!["rejected", "expired"].includes(decision.status) || !matchesResult(decision, group.invite) || decision.responder_aid !== binding.ownerAid
            || decision.relation_version !== binding.relationVersion) throw new FriendError("FRIEND_INVALID", "静默拒绝决定与原邀请或真实 Owner 不匹配");
          await this.automatic.update(group.aid, group.id, backlog, row => { row.binding = binding; row.decision = decision; row.state = "waiting"; delete row.error; });
        }
        await guard();
        if (this.port.autoReject || !binding.canApprove) {
          if (ownerDelivery !== true) continue;
        } else {
          const receipt = await this.port.send(binding.ownerAid, group.invite.applicant_aid, decision, { encrypt: true, message_class: "control", protected_headers: { message_class: "control" }, ttl: 0, message_id: `friend-auto-${group.id}` }, guard);
          if (!persistentReceipt(receipt)) throw new FriendError("FRIEND_SEND_UNCONFIRMED", "自动拒绝未取得持久投递回执");
        }
        await this.automatic.update(group.aid, group.id, backlog, row => { row.state = "sent"; delete row.error; });
      } catch (error) {
        const code = (error as { code?: string }).code;
        await this.automatic.update(group.aid, group.id, backlog, row => {
          row.error = error instanceof Error ? error.message : "自动拒绝等待恢复";
          if (["FRIEND_OWNERSHIP_CHANGED", "FRIEND_INVALID", "CONTACT_GENERATION_CHANGED"].includes(code ?? "")) row.state = "invalidated";
        });
      }
    }
  }
  /** SDK 必须等待此 Promise：仅可靠落盘在 ACK 之前，网络核验与通知在之后恢复。 */
  async capture(aid: string, raw: unknown): Promise<boolean> {
    if (!object(raw) || !object(raw.payload) || typeof raw.payload.type !== "string" || !raw.payload.type.startsWith("friend.")) return false;
    if (this.closed) throw new FriendError("FRIEND_STOPPED", "好友收件通道已停止");
    const from = raw.from ?? raw.envelope?.from;
    if (!validAid(aid) || !validAid(from) || raw.to !== aid || raw.encrypted !== true || raw.group_id || raw.group_aid
      || raw.envelope?.from !== undefined && raw.envelope.from !== from || raw.envelope?.to !== undefined && raw.envelope.to !== aid
      || !validId(raw.message_id)) return true;
    const policy = this.port.menu.contactCapturePolicy(aid, from);
    if (raw.payload.type === "friend.invite.v1" && policy?.blocked && policy.source !== "channel_rule" && this.port.agents().some(row => row.aid === aid)) {
      let invite: Invite; try { invite = parseInvite(raw.payload); checkClock(invite); } catch { return true; }
      if (invite.applicant_aid !== from || invite.target_aid !== aid) return true;
      const group = this.autoGroup(aid, from, raw.message_id, Date.now(), invite, policy.contactGeneration, policy.contactGeneration, policy.source);
      group.ownerAid = policy.ownerAid; group.association = policy.target;
      await this.putAutomatic(group); this.schedule(); return true;
    }
    await this.serial(async () => {
      const id = digest([aid, from, raw.message_id]), old = this.state.inbox.find(item => item.id === id);
      if (old) {
        if (digest(old.payload) !== digest(raw.payload)) throw new FriendError("FRIEND_CONFLICT", "相同消息凭证的好友内容发生冲突");
        return;
      }
      const next = structuredClone(this.state);
      next.inbox = next.inbox.filter(item => item.state === "pending" || item.receivedAt + lifetime > Date.now());
      next.inbox.push({ id, aid, from, messageId: raw.message_id, receivedAt: Date.now(), payload: structuredClone(raw.payload), state: "pending", contactGeneration: policy?.contactGeneration ?? 0 });
      await this.save(next);
    });
    this.schedule(); return true;
  }
  private schedule(): void {
    if (this.closed) return;
    this.rerun = true;
    if (this.working) return;
    this.working = Promise.resolve().then(async () => {
      do { this.rerun = false; await this.drain(); } while (this.rerun && !this.closed);
    }).catch(error => this.port.log("好友恢复队列暂未完成", { error: error instanceof Error ? error.message : "处理失败" }))
      .finally(() => { this.working = undefined; if (this.rerun && !this.closed) this.schedule(); });
  }
  async flush(): Promise<void> {
    this.schedule(); await this.working;
  }
  async close(): Promise<void> { this.closed = true; await this.working; await Promise.allSettled(this.applying.values()); await this.writes; }
  private async current(binding: FriendBinding, approve = false): Promise<FriendBinding> {
    const current = await this.port.binding(binding.aid);
    if (!sameBinding(binding, current) || approve && !current.canApprove) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "好友申请的 Owner、关系版本或 Agent 关联已变化，不能批准旧请求");
    return current;
  }
  async changeContact(aid: string, peer: string, action: ContactAction, expected: ContactExpectation): Promise<Record<string, unknown>> {
    return this.changeContactInternal(aid, peer, action, expected);
  }
  async applyOwnerContact(aid: string, peer: string, action: ContactAction, expected: ContactExpectation, authorization: ContactOwnerAuthorization): Promise<Record<string, unknown>> {
    if (!object(authorization) || !validId(authorization.operationId) || !Number.isSafeInteger(authorization.policyRevision) || authorization.policyRevision < 1
      || !Number.isSafeInteger(authorization.expectedContactGeneration) || authorization.expectedContactGeneration < 0
      || !validRestrictions(authorization.restrictions) || !["manual", "legacy_local", "owner_directory", "channel_rule"].includes(authorization.restrictionSource)) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "Owner 同步操作凭证无效");
    return this.changeContactInternal(aid, peer, action, expected, authorization);
  }
  private async changeContactInternal(aid: string, peer: string, action: ContactAction, expected: ContactExpectation, authorization?: ContactOwnerAuthorization): Promise<Record<string, unknown>> {
    if (!validAid(aid) || !validAid(peer) || aid === peer || !["remove", "block", "unblock"].includes(action)
      || !object(expected) || Object.keys(expected).some(key => !["ownerAid", "relationVersion", "association", "expectedAccessRevision"].includes(key))
      || !validAid(expected.ownerAid) || !Number.isSafeInteger(expected.relationVersion) || expected.relationVersion < 1
      || typeof expected.association !== "string" || !expected.association.trim() || expected.association.length > 4096 || expected.association.includes("\0")
      || typeof expected.expectedAccessRevision !== "string" || !expected.expectedAccessRevision.trim() || expected.expectedAccessRevision.length > 256 || expected.expectedAccessRevision.includes("\0")) throw new FriendError("CONTACT_ARGUMENT_INVALID", "联系人操作的身份、关联与比较版本无效");
    if (this.closed) throw new FriendError("FRIEND_STOPPED", "好友服务已停止");
    return this.runContact(aid, async () => {
      const binding = await this.port.binding(aid);
      if (binding.ownerAid !== expected.ownerAid || binding.relationVersion !== expected.relationVersion || binding.association !== expected.association) throw new FriendError("CONTACT_CONFLICT", "Owner 或 Agent 关联已变化，请刷新联系人");
      if (authorization) {
        if (!this.port.authorizeOwnerContact) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "当前服务不能核验真实 Owner 的已登记同步意图");
        await this.port.authorizeOwnerContact(binding, peer, action, authorization, async () => { await this.current(binding); });
      } else if (!binding.canApprove) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "联系人修改需要真实 Owner 的授权同步，当前身份不能直接修改");
      if (binding.ownerAid === peer) throw new FriendError("CONTACT_OWNER_PROTECTED", "真实 Owner 需要正式归属转移，不能删除或屏蔽");
      if (binding.pluginId === "manager" && !this.port.revokeManagement) throw new FriendError("CONTACT_MANAGEMENT_UNAVAILABLE", "当前版本不能核验桥接管理授权来源，未修改关系");
      const settled = this.state.contactOperations?.find(row => ["completed", "invalidated"].includes(row.phase) && sameBinding(row.binding, binding) && row.peer === peer
        && row.action === action && row.expectedAccessRevision === expected.expectedAccessRevision
        && (authorization ? row.id === authorization.operationId && digest(row.ownerAuthorization ?? null) === digest(authorization) : !row.ownerAuthorization));
      if (settled?.phase === "completed" && settled.result) return structuredClone(settled.result);
      if (settled?.phase === "invalidated") throw new FriendError("CONTACT_CONFLICT", settled.error ?? "原联系人意图未生效，请刷新后创建新操作");
      const existing = this.state.contactOperations?.find(row => row.binding.aid === aid && row.peer === peer && (!["completed", "invalidated"].includes(row.phase) || authorization && row.id === authorization.operationId));
      if (existing) {
        if (existing.action !== action || existing.expectedAccessRevision !== expected.expectedAccessRevision || authorization && digest(existing.ownerAuthorization) !== digest(authorization)) throw new FriendError("CONTACT_CONFLICT", "该联系人仍有原操作待恢复，请查询原操作");
        if (existing.phase === "completed" && existing.result) return structuredClone(existing.result);
        if (existing.phase === "invalidated") throw new FriendError("CONTACT_CONFLICT", existing.error ?? "原联系人意图已因版本冲突终结，请刷新后创建新操作");
        return this.finishContactChange(existing.id);
      }
      const policy = this.port.menu.friendSnapshot(aid, binding.ownerAid, binding.association);
      const conflict = policy.accessRevision !== expected.expectedAccessRevision ? new FriendError("CONTACT_CONFLICT", "联系人策略版本已变化，本次关系未修改，请刷新后重试") : undefined;
      if (!conflict && !authorization && action === "remove" && policy.deniedAids.includes(peer)) throw new FriendError("CONTACT_CONFLICT", "对象已在黑名单，请使用解除黑名单操作");
      if (!conflict && !authorization && action === "unblock" && !policy.deniedAids.includes(peer)) throw new FriendError("CONTACT_CONFLICT", "对象不在本机黑名单，请刷新后核对屏蔽来源");
      const generation = this.generation(binding, peer);
      if (!conflict && authorization && generation !== authorization.expectedContactGeneration) throw new FriendError("CONTACT_CONFLICT", "Owner 同步的原联系人代次已变化");
      if (!conflict && action === "block") await this.automatic.preflight(aid, this.migrationGroups(binding, peer, generation + 1), true);
      const operation: ContactOperation = { id: authorization?.operationId ?? (conflict
        ? `contact-conflict-${digest([aid, peer, action, expected.ownerAid, expected.relationVersion, expected.association, expected.expectedAccessRevision])}` : `contact-${randomUUID()}`),
        binding, peer, action, generation: conflict && authorization ? authorization.expectedContactGeneration : generation,
        expectedAccessRevision: expected.expectedAccessRevision, phase: conflict ? "invalidated" : "intent", ...(conflict ? { error: conflict.message } : {}), initialContact: { explicit: policy.allowedAids.includes(peer),
          removed: policy.removedAids.includes(peer), restrictions: this.port.menu.contactRestrictions(aid, binding.ownerAid, peer) },
        ...(authorization ? { ownerAuthorization: structuredClone(authorization) } : {}) };
      await this.serial(async () => {
        if (conflict) await this.current(binding, !authorization);
        const next = structuredClone(this.state), previous = next.contactOperations ?? [], pending = previous.filter(row => !["completed", "invalidated"].includes(row.phase));
        const duplicate = previous.find(row => row.id === operation.id);
        if (duplicate) {
          if (conflict && duplicate.phase === "invalidated" && sameBinding(duplicate.binding, binding) && duplicate.peer === peer && duplicate.action === action
            && duplicate.expectedAccessRevision === expected.expectedAccessRevision && digest(duplicate.ownerAuthorization ?? null) === digest(authorization ?? null)) return;
          throw new FriendError("CONTACT_CONFLICT", "原联系人操作凭证已被使用，请查询原操作");
        }
        if (pending.length >= capacity) throw new FriendError("FRIEND_CAPACITY", "联系人未完成操作已达上限，请先恢复原操作");
        const retain = Math.min(255, capacity - pending.length - 1);
        next.contactOperations = [...pending, ...(retain ? previous.filter(row => ["completed", "invalidated"].includes(row.phase)).slice(-retain) : []), operation]; await this.save(next);
      });
      if (conflict) throw conflict;
      const result = await this.finishContactChange(operation.id); this.schedule(); return result;
    });
  }
  private async finishContactChange(id: string): Promise<Record<string, unknown>> {
    let operation = this.state.contactOperations?.find(row => row.id === id); if (!operation) throw new FriendError("CONTACT_NOT_FOUND", "原联系人操作不存在");
    if (operation.phase === "invalidated") throw new FriendError("CONTACT_CONFLICT", operation.error ?? "原联系人意图已终结");
    const { binding, peer, action, generation } = operation;
    let policyAttempted = false;
    const guard = async () => {
      await this.current(binding, !operation!.ownerAuthorization);
      if (operation!.ownerAuthorization) {
        if (!this.port.authorizeOwnerContact) throw new FriendError("CONTACT_OWNER_SYNC_REQUIRED", "真实 Owner 的同步核验通道不可用");
        await this.port.authorizeOwnerContact(binding, peer, action, operation!.ownerAuthorization, async () => { await this.current(binding); });
      }
    };
    try {
      await guard();
      if (operation.phase === "intent") {
        const snapshot = this.port.menu.friendSnapshot(binding.aid, binding.ownerAid, binding.association);
        const sourcesMatch = !operation.ownerAuthorization || restrictionDigest(this.port.menu.contactRestrictions(binding.aid, binding.ownerAid, peer)) === restrictionDigest(operation.ownerAuthorization.restrictions);
        const alreadyApplied = sourcesMatch && (action === "unblock" ? snapshot.removedAids.includes(peer) && (operation.ownerAuthorization || !snapshot.deniedAids.includes(peer))
          && this.generation(binding, peer) === generation : this.generation(binding, peer) === generation + 1
          && snapshot.removedAids.includes(peer) && (operation.ownerAuthorization || action !== "block" || snapshot.deniedAids.includes(peer)));
        if (!alreadyApplied) {
          policyAttempted = true;
          await this.port.menu.changeContact(binding.aid, peer, binding.ownerAid, binding.association, action, operation.expectedAccessRevision, guard,
            operation.ownerAuthorization ? { restrictions: operation.ownerAuthorization.restrictions, restrictionSource: operation.ownerAuthorization.restrictionSource } : undefined);
          policyAttempted = false;
        }
        await this.serial(async () => {
          const next = structuredClone(this.state); next.contactOperations!.find(row => row.id === id)!.phase = "revoking";
          for (const row of next.requests) if (sameBinding(row.binding, binding) && row.peer === peer && ["pending", "processing"].includes(row.state) && (row.contactGeneration ?? 0) !== this.generation(binding, peer) && action !== "block") { row.state = "invalidated"; row.revision = randomUUID(); }
          for (const item of next.outbox) if (sameBinding(item.binding, binding) && (item.to === peer || item.payload.applicant_aid === peer)
            && (item.contactGeneration ?? 0) <= generation) { item.cancelled = true; if (item.localGrant === "pending") item.localGrant = "cancelled"; }
          await this.save(next);
        });
      }
      if (action === "block") await this.migrateBlocked(binding, peer);
      await this.port.contactApplied?.(binding, peer, action, id, guard, operation.ownerAuthorization);
      let revoked: { managementState?: string; reason?: string } | void = undefined;
      if (action !== "unblock") revoked = await this.port.revokeManagement?.(binding, peer, generation, guard);
      await guard();
      const confirmed = this.port.menu.friendSnapshot(binding.aid, binding.ownerAid, binding.association);
      const restrictions = this.port.menu.contactRestrictions(binding.aid, binding.ownerAid, peer), access = await this.port.menu.bindingAccess(binding.aid, peer);
      if (this.generation(binding, peer) !== generation + (action === "unblock" ? 0 : 1) || !confirmed.removedAids.includes(peer)
        || confirmed.allowedAids.includes(peer) || (operation.ownerAuthorization ? restrictionDigest(restrictions) !== restrictionDigest(operation.ownerAuthorization.restrictions)
          : action === "block" && !confirmed.deniedAids.includes(peer) || action === "unblock" && confirmed.deniedAids.includes(peer))) throw new FriendError("CONTACT_CONFLICT", "联系人保存后的实际关系已变化，原操作尚未确认");
      if (revoked?.managementState && !["revoked", "retained", "none", "not_applicable"].includes(revoked.managementState)) throw new FriendError("CONTACT_MANAGEMENT_UNCONFIRMED", "管理授权撤销未返回可确认状态");
      await this.serial(async () => {
        const next = structuredClone(this.state), saved = next.contactOperations!.find(row => row.id === id)!;
        saved.phase = "completed"; saved.managementState = revoked?.managementState ?? (binding.pluginId === "manager" ? "none" : "not_applicable");
        saved.reason = [revoked?.reason, ...(action === "unblock" && access.blocked ? ["本机黑名单已解除，仍受上级名录或通道规则屏蔽"] : [])].filter(Boolean).join("；") || undefined; delete saved.error;
        saved.result = { aid: binding.aid, peerAid: peer, operationId: id, state: action === "remove" ? "removed" : action === "block" ? "blocked" : "unblocked",
          ownerAid: binding.ownerAid, relationVersion: binding.relationVersion, association: binding.association, expectedAccessRevision: saved.expectedAccessRevision,
          accessRevision: confirmed.accessRevision, contactGeneration: this.generation(binding, peer), managementState: saved.managementState, phase: "completed", blocked: access.blocked,
          restrictions, ...(saved.reason ? { reason: saved.reason } : {}) };
        if (saved.ownerAuthorization) { saved.result.policyRevision = saved.ownerAuthorization.policyRevision; saved.result.expectedContactGeneration = saved.ownerAuthorization.expectedContactGeneration; saved.result.restrictionSource = saved.ownerAuthorization.restrictionSource; }
        await this.save(next);
      });
    } catch (error) {
      let unappliedConflict = false;
      if (policyAttempted && operation.phase === "intent" && operation.initialContact && (error as { code?: string }).code === "CONFLICT") {
        try {
          await this.current(binding);
          const access = await this.port.menu.bindingAccess(binding.aid, peer), snapshot = this.port.menu.friendSnapshot(binding.aid, binding.ownerAid, binding.association);
          unappliedConflict = access.ownerAid === binding.ownerAid && access.target === binding.association && snapshot.accessRevision !== operation.expectedAccessRevision
            && this.generation(binding, peer) === generation && access.explicit === operation.initialContact.explicit
            && snapshot.removedAids.includes(peer) === operation.initialContact.removed
            && restrictionDigest(this.port.menu.contactRestrictions(binding.aid, binding.ownerAid, peer)) === restrictionDigest(operation.initialContact.restrictions);
          await this.current(binding);
          unappliedConflict &&= this.port.menu.friendSnapshot(binding.aid, binding.ownerAid, binding.association).accessRevision === snapshot.accessRevision;
        } catch { unappliedConflict = false; }
      }
      await this.serial(async () => { const next = structuredClone(this.state), saved = next.contactOperations!.find(row => row.id === id)!;
        saved.error = error instanceof Error ? error.message : "联系人操作待恢复"; if (unappliedConflict) saved.phase = "invalidated"; await this.save(next); });
      operation = this.state.contactOperations!.find(row => row.id === id)!;
      if (["intent", "invalidated"].includes(operation.phase)) throw error;
    }
    operation = this.state.contactOperations!.find(row => row.id === id)!;
    if (operation.phase === "completed" && operation.result) return structuredClone(operation.result);
    const snapshot = this.port.menu.friendSnapshot(binding.aid, binding.ownerAid, binding.association);
    return { aid: binding.aid, peerAid: peer, operationId: id, state: operation.phase === "completed" ? action === "remove" ? "removed" : action === "block" ? "blocked" : "unblocked" : "processing",
      accessRevision: snapshot.accessRevision, contactGeneration: this.generation(binding, peer), managementState: operation.managementState ?? "revoking", phase: operation.phase,
      ...(operation.reason ? { reason: operation.reason } : {}), ...(operation.error ? { error: operation.error } : {}) };
  }
  private async drain(): Promise<void> {
    await this.restoreTransfers();
    await this.serial(async () => {
      const next = structuredClone(this.state); let changed = false;
      for (const row of next.requests) if (!row.transferKey && ["pending", "processing"].includes(row.state)
        && (row.contactGeneration ?? 0) !== this.generation(row.binding, row.peer)
        && !this.port.menu.contactRestrictions(row.binding.aid, row.binding.ownerAid, row.peer).length) { row.state = "invalidated"; row.revision = randomUUID(); changed = true; }
      for (const row of next.outbox) if (!row.cancelled && (row.contactGeneration ?? 0) !== this.generation(row.binding, row.payload.type === "friend.request.v1" ? String(row.payload.applicant_aid) : row.to)) {
        row.cancelled = true; if (row.localGrant === "pending") row.localGrant = "cancelled"; changed = true;
      }
      if (changed) await this.save(next);
    });
    for (const operation of this.state.contactOperations?.filter(row => !["completed", "invalidated"].includes(row.phase)) ?? []) {
      if (this.closed) return;
      try { await this.runContact(operation.binding.aid, () => this.finishContactChange(operation.id)); }
      catch (error) { this.port.log("联系人原操作等待恢复", { id: operation.id, error: error instanceof Error ? error.message : "处理失败" }); }
    }
    for (const agent of this.port.agents()) {
      const local = this.port.menu.contactCapturePolicy(agent.aid, "probe.agentid.cn");
      const policy = local ? this.port.menu.friendSnapshot(agent.aid, local.ownerAid, local.target) : undefined;
      const blocked = [...new Set([...(policy?.deniedAids ?? []), ...(policy?.removedAids.filter(peer => this.port.menu.contactRestrictions(agent.aid, local!.ownerAid, peer).length) ?? []),
        ...this.state.requests.filter(row => row.binding.aid === agent.aid && ["pending", "processing"].includes(row.state)).map(row => row.peer),
        ...this.state.inbox.filter(row => row.state === "quarantined" && row.error === "申请人已被明确禁止"
          && (row.payload.type === "friend.invite.v1" ? row.payload.target_aid : row.payload.invite?.target_aid) === agent.aid)
          .map(row => String(row.payload.type === "friend.invite.v1" ? row.payload.applicant_aid : row.payload.invite?.applicant_aid))])];
      if (!blocked.length) continue;
      try { const binding = await this.port.binding(agent.aid); for (const peer of blocked) await this.migrateBlocked(binding, peer); }
      catch (error) { this.port.log("黑名单已有申请迁移等待恢复", { aid: agent.aid, error: error instanceof Error ? error.message : "处理失败" }); }
    }
    for (const receipt of this.state.inbox.filter(item => item.state === "pending")) {
      if (this.closed) return;
      try { await this.project(receipt.id); }
      catch (error) { this.port.log("好友邀请等待核验恢复", { id: receipt.id, code: error instanceof FriendError ? error.code : "FRIEND_UNAVAILABLE" }); }
    }
    for (const request of this.state.requests.filter(item => item.state === "processing")) {
      if (this.closed) return;
      try { await this.applyDecision(request.id); }
      catch (error) { this.port.log("好友决定等待恢复", { id: request.id, code: error instanceof FriendError ? error.code : "FRIEND_UNAVAILABLE" }); }
    }
    for (const item of this.state.outbox) {
      if (this.closed) return;
      if (item.cancelled || item.transferKey || !item.initiated || item.result?.status !== "accepted" || ["applied", "cancelled"].includes(item.localGrant ?? "")) continue;
      // 旧账本仅补办仍待处理的双向邀请，避免恢复已撤销的历史授权。
      if (!item.localGrant && !this.state.requests.some(row => this.matchesReverse(item, row))) continue;
      try { await this.runContact(item.binding.aid, () => this.grantOutgoing(item)); }
      catch (error) { this.port.log("主动好友邀请的本机授权等待恢复", { id: item.id, code: error instanceof FriendError ? error.code : "FRIEND_UNAVAILABLE" }); }
    }
    for (const item of this.state.outbox.filter(item => !item.sent && !item.cancelled && !item.transferKey)) {
      if (this.closed) return;
      try {
        const guard = async () => {
          await this.current(item.binding, !item.initiated && item.payload.type !== "friend.request.v1");
          const peer = item.payload.type === "friend.request.v1" ? String(item.payload.applicant_aid) : item.to;
          await this.currentGeneration(item.binding, peer, item.contactGeneration ?? 0);
          if (item.payload.type === "friend.request.v1" && (await this.port.menu.bindingAccess(item.binding.aid, peer)).blocked) throw new FriendError("FRIEND_BLOCKED", "已屏蔽申请不再转交人工待办");
          if (item.payload.type === "friend.invite.v1") {
            if (item.result || Number(item.payload.expires_at_ms) <= Date.now()) throw new FriendError("FRIEND_EXPIRED", "好友邀请已结束或过期");
            const access = await this.port.menu.bindingAccess(item.binding.aid, item.to);
            if (access.blocked) throw new FriendError("FRIEND_BLOCKED", "目标 AID 已被明确禁止");
            if (item.initiated) return;
            const request = this.state.requests.find(row => row.reciprocal?.invite.invite_id === item.payload.invite_id && sameBinding(row.binding, item.binding));
            if (!request || request.reciprocal!.result || Number(item.payload.expires_at_ms) <= Date.now()) throw new FriendError("FRIEND_EXPIRED", "反向好友申请已结束或过期");
            if (!access.explicit || access.blocked || access.ownerAid !== item.binding.ownerAid || access.target !== item.binding.association) {
              throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "反向申请的原好友许可已变化");
            }
            await this.current(item.binding, true);
          }
        };
        await guard();
        const result = await this.port.send(item.from, item.to, item.payload, { encrypt: true, message_class: "control", protected_headers: { message_class: "control" }, ttl: 0, message_id: `friend-${randomUUID()}` }, guard);
        if (!persistentReceipt(result)) throw new FriendError("FRIEND_SEND_UNCONFIRMED", "好友通知未取得持久投递回执");
        await this.serial(async () => { const next = structuredClone(this.state); const saved = next.outbox.find(row => row.id === item.id); if (saved) saved.sent = true; await this.save(next); });
      } catch (error) { this.port.log("好友通知保留原投递待办", { id: item.id, code: error instanceof FriendError ? error.code : "FRIEND_SEND_FAILED" }); }
    }
    await this.drainAutomatic();
  }
  private async project(id: string): Promise<void> {
    const receipt = this.state.inbox.find(item => item.id === id); if (!receipt || receipt.transferKey || receipt.state !== "pending") return;
    if (receipt.payload.type === "friend.invite.result.v1") { await this.projectResult(receipt); return; }
    let invite: Invite, proofId: string | undefined, qrProof: { version: 1; token: string } | undefined;
    try { ({ invite, proofId, qrProof } = parseReceiptInvite(receipt)); }
    catch {
      await this.serial(async () => { const next = structuredClone(this.state), item = next.inbox.find(row => row.id === id); if (!item) return;
        item.state = "quarantined"; item.error = "好友协议或信封无效"; await this.save(next); }); return;
    }
    const target = invite.target_aid;
    checkClock(invite);
    const binding = await this.port.binding(target);
    if (receipt.payload.type === "friend.request.v1" && (binding.ownerAid !== receipt.aid || binding.relationVersion !== receipt.payload.relation_version)) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "转交申请的 Owner 或关系版本已变化");
    const key = digest([target, binding.ownerAid, binding.relationVersion, binding.association, invite.applicant_aid, invite.invite_id]);
    const policy = this.port.menu.friendSnapshot(target, binding.ownerAid, binding.association);
    const access = await this.port.menu.bindingAccess(target, invite.applicant_aid);
    const qr = invite.qr_proof !== undefined || qrProof !== undefined;
    const internal = !qr && !policy.removedAids.includes(invite.applicant_aid) && policy.allowInternalContacts && await this.port.peerOwner(invite.applicant_aid, target) === binding.ownerAid;
    await this.current(binding);
    const autoId = digest([target, invite.applicant_aid, invite.invite_id]), previous = this.automatic.find(target, autoId);
    if (previous || access.blocked) {
      if (previous || access.blockSource !== "channel_rule") {
        const group = this.autoGroup(target, receipt.from, receipt.messageId, receipt.receivedAt, invite, receipt.contactGeneration ?? 0, this.generation(binding, invite.applicant_aid), previous?.policySource ?? access.blockSource ?? "owner_directory", [receipt.id]);
        group.binding = binding;
        await this.putAutomatic(group); await this.restoreTransfers(); return;
      }
    }
    await this.serial(async () => {
    const next = structuredClone(this.state), item = next.inbox.find(row => row.id === id)!;
    if (item.state !== "pending") return;
    const existing = next.requests.find(row => row.id === key);
    if (existing && digest(existing.invite) !== digest(invite)) { item.state = "quarantined"; item.error = "相同邀请 ID 的内容冲突"; await this.save(next); return; }
    item.state = "processed";
    if (access.blocked) { item.state = "quarantined"; item.error = "申请人已被明确禁止"; await this.save(next); return; }
    if (existing && (!proofId || existing.proofId === proofId || existing.state !== "pending")) { await this.save(next); return; }
    const generation = receipt.payload.type === "friend.request.v1" && Number.isSafeInteger(receipt.payload.contact_generation) && receipt.payload.contact_generation >= 0
      ? receipt.payload.contact_generation : receipt.contactGeneration ?? 0, stale = generation !== this.generation(binding, invite.applicant_aid);
    const request: Request = existing ?? { id: key, peer: invite.applicant_aid, binding, invite, state: stale ? "invalidated" : invite.expires_at_ms <= Date.now() ? "expired" : internal ? "internal" : !qr && access.explicit && !policy.removedAids.includes(invite.applicant_aid) ? "approved" : "pending",
      createdAt: invite.created_at_ms, expiresAt: invite.expires_at_ms, revision: randomUUID(), introduction: invite.introduction, contactGeneration: generation };
    if (proofId) { request.proofId = proofId; request.qrProof = qrProof; request.revision = randomUUID(); }
    if (!existing) next.requests.push(request);
    if (request.state === "pending") {
      const eventKey = `${key}${proofId ? `-${digest(proofId)}` : ""}`;
      const event = { type: "friend.request.v1", schema_version: 1, event_id: `friend-${eventKey}`, source_message_id: receipt.messageId,
        owner_aid: binding.ownerAid, applicant_aid: request.peer, target_agent_aid: target, relation_version: binding.relationVersion,
        received_at_ms: receipt.receivedAt, reason: "not_in_contacts", introduction: { payload_type: "text", text: invite.introduction }, invite,
        contact_generation: generation, ...(proofId ? { proof_id: proofId, qr_proof: qrProof } : {}) };
      if (target !== binding.ownerAid && receipt.payload.type !== "friend.request.v1" && !next.outbox.some(row => row.id === `request-${eventKey}`)) next.outbox.push({ id: `request-${eventKey}`, from: target, to: binding.ownerAid, binding, payload: event, sent: false, contactGeneration: generation });
    } else if (binding.canApprove) this.result(next, request, request.state === "expired" ? "expired" : request.state === "invalidated" ? "invalidated" : "accepted", Date.now());
    await this.save(next);
    });
  }
  private async projectResult(receipt: Receipt): Promise<void> {
    let result: InviteResult, request: Request | undefined, outgoing: Outbox | undefined;
    try {
      result = parseResult(receipt.payload);
      outgoing = this.state.outbox.find(row => row.initiated && row.from === receipt.aid && row.to === result.target_aid && row.payload.invite_id === result.invite_id);
      request = this.state.requests.find(row => row.binding.aid === receipt.aid && row.peer === result.target_aid
        && row.reciprocal?.invite.invite_id === result.invite_id);
      if ((!outgoing && !request) || receipt.from !== result.responder_aid || !matchesResult(result, outgoing ? parseInvite(outgoing.payload) : request!.reciprocal!.invite)) {
        throw new FriendError("FRIEND_INVALID", "好友结果与原反向申请不匹配");
      }
    } catch {
      await this.serial(async () => { const next = structuredClone(this.state), item = next.inbox.find(row => row.id === receipt.id)!;
        item.state = "quarantined"; item.error = "好友结果与原反向申请不匹配"; await this.save(next); }); return;
    }
    if (result.decided_at_ms > Date.now() + 60_000) throw new FriendError("FRIEND_CLOCK_UNAVAILABLE", "好友结果时间超出一分钟时钟偏差");
    const binding = outgoing?.binding ?? request!.binding;
    await this.current(binding, !outgoing);
    if (!await this.port.verifyResult(result.target_aid, receipt.aid, result.responder_aid, result.relation_version)) {
      throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "好友结果发送人与对方当前 Owner 或关系版本不匹配");
    }
    await this.current(binding, !outgoing);
    await this.serial(async () => {
      const next = structuredClone(this.state), saved = outgoing ? next.outbox.find(row => row.id === outgoing!.id)! : next.requests.find(row => row.id === request!.id)!.reciprocal!, item = next.inbox.find(row => row.id === receipt.id)!;
      if (saved.result && digest(saved.result) !== digest(result)) {
        item.state = "quarantined"; item.error = "相同好友申请收到冲突结果";
      } else {
        if (outgoing && !saved.result && result.status === "accepted") {
          const item = next.outbox.find(row => row.id === outgoing!.id)!;
          item.localGrant = item.cancelled || (item.contactGeneration ?? 0) !== this.generation(item.binding, item.to) ? "cancelled" : "pending";
        }
        saved.result = result; item.state = "processed";
      }
      await this.save(next);
    });
  }

  private matchesReverse(item: Outbox, row: Request): boolean {
    return !item.cancelled && !row.transferKey && (row.contactGeneration ?? 0) === (item.contactGeneration ?? 0)
      && this.generation(row.binding, row.peer) === (row.contactGeneration ?? 0) && row.state === "pending" && row.peer === item.to && sameBinding(row.binding, item.binding)
      && !row.proofId && !row.invite.qr_proof && row.createdAt >= Number(item.payload.created_at_ms) - 60_000 && row.expiresAt > Date.now();
  }

  private async grantOutgoing(item: Outbox): Promise<void> {
    const { binding, to: peer, result } = item;
    if (!result || !await this.port.verifyResult(peer, binding.aid, result.responder_aid, result.relation_version)) {
      throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "原主动邀请的接受结果已无法核验");
    }
    // 主动发起即表示本机同意，仅同步本机准入，不代替外部 Owner 签发决定。
    const guard = async () => { await this.currentGeneration(binding, peer, item.contactGeneration ?? 0); };
    await guard();
    await this.port.menu.approveFriend(binding.aid, peer, binding.ownerAid, binding.association, guard, { generation: item.contactGeneration ?? 0, restore: true });
    await this.port.grantManagement?.(binding, peer, guard, { sourceId: item.id, contactGeneration: item.contactGeneration ?? 0 });
    await guard();
    const current = await this.current(binding);
    await this.serial(async () => {
      const next = structuredClone(this.state);
      next.outbox.find(row => row.id === item.id)!.localGrant = "applied";
      for (const row of next.requests.filter(row => this.matchesReverse(item, row))) {
        row.state = "approved"; row.revision = randomUUID();
        if (current.canApprove) this.result(next, row, "accepted", Date.now());
        next.outbox = next.outbox.filter(event => event.sent || event.payload.type !== "friend.request.v1"
          || (event.payload.invite as Invite).invite_id !== row.invite.invite_id || !sameBinding(event.binding, binding) || event.payload.applicant_aid !== peer);
      }
      await this.save(next);
    });
  }
  private reverseInvite(next: State, request: Request): void {
    if (request.action !== "approve" || request.state !== "approved"
      || next.requests.some(row => row.peer === request.peer && sameBinding(row.binding, request.binding) && row.reciprocal)
      || next.outbox.some(row => row.initiated && row.to === request.peer && sameBinding(row.binding, request.binding)
        && ["queued", "pending", "accepted", "temporary"].includes(this.invitationView(row, request.binding).state))) return;
    const now = Math.max(Date.now(), request.decidedAt!);
    const invite: Invite = { type: "friend.invite.v1", schema_version: 1, invite_id: `friend-invite-${randomUUID()}`,
      applicant_aid: request.binding.aid, target_aid: request.peer, created_at_ms: now, expires_at_ms: now + lifetime,
      introduction: "已同意你的好友申请，现申请添加你为好友以便双向通信。" };
    request.reciprocal = { invite };
    next.outbox.push({ id: `reciprocal-${request.id}`, from: request.binding.aid, to: request.peer, binding: request.binding, payload: { ...invite }, sent: false, contactGeneration: request.contactGeneration ?? 0 });
  }
  private result(next: State, request: Request, status: string, now: number): void {
    const decisionId = request.decisionId ?? `friend-decision-${request.id}`;
    request.decisionId = decisionId; request.decidedAt ??= now;
    const id = `result-${request.id}`; if (next.outbox.some(item => item.id === id)) return;
    next.outbox.push({ id, from: request.binding.ownerAid, to: request.peer, binding: request.binding, sent: false, contactGeneration: request.contactGeneration ?? 0,
      payload: { type: "friend.invite.result.v1", schema_version: 1, invite_id: request.invite.invite_id, applicant_aid: request.peer,
        target_aid: request.binding.aid, responder_aid: request.binding.ownerAid, status, decision_id: decisionId, decided_at_ms: request.decidedAt, relation_version: request.binding.relationVersion } });
  }
  private applyDecision(id: string): Promise<void> {
    const running = this.applying.get(id); if (running) return running;
    const request = this.state.requests.find(row => row.id === id);
    const task = (request ? this.runContact(request.binding.aid, () => this.finishDecision(id)) : Promise.resolve()).finally(() => { this.applying.delete(id); });
    this.applying.set(id, task); return task;
  }
  private async finishDecision(id: string): Promise<void> {
    const request = this.state.requests.find(item => item.id === id); if (!request || request.state !== "processing") return;
    if (!Number.isSafeInteger(request.decidedAt) || request.decidedAt! < request.createdAt - 60_000 || request.decidedAt! >= request.expiresAt) {
      throw new FriendError("FRIEND_DECISION_INVALID", "好友持久决定时间不在原邀请有效期内");
    }
    const guard = async () => {
      await this.currentGeneration(request.binding, request.peer, request.contactGeneration ?? 0, true);
    };
    await guard();
    if (request.action === "approve") {
      await this.port.menu.approveFriend(request.binding.aid, request.peer, request.binding.ownerAid, request.binding.association, guard, { generation: request.contactGeneration ?? 0, restore: true });
      await this.port.grantManagement?.(request.binding, request.peer, guard, { sourceId: request.id, contactGeneration: request.contactGeneration ?? 0 });
    }
    await guard();
    await this.serial(async () => {
    const next = structuredClone(this.state), saved = next.requests.find(item => item.id === id)!;
    saved.state = request.action === "approve" ? "approved" : "rejected"; saved.revision = randomUUID();
    this.result(next, saved, request.action === "approve" ? "accepted" : "rejected", Date.now()); this.reverseInvite(next, saved); await this.save(next);
    });
  }
  async decide(aid: string, id: string, action: "approve" | "reject", expected?: { ownerAid: string; revision: string }, authorize?: () => Promise<void>): Promise<{ id: string; state: string; decisionId?: string }> {
    await authorize?.();
    const original = this.state.requests.find(item => item.id === id && item.binding.aid === aid);
    if (!original) {
      const binding = await this.port.binding(aid); if (expected && (expected.ownerAid !== binding.ownerAid || expected.revision !== "legacy")) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "手机好友申请归属或版本已变化"); if (!binding.canApprove) throw new FriendError("FRIEND_OWNER_REQUIRED", "只有目标 Agent 的本机真实管理员 Owner 可以审批");
      await this.port.menu.decideAccessRequest(aid, id, binding.ownerAid, binding.association, action === "approve", async () => { await authorize?.(); await this.current(binding, true); });
      this.schedule(); return { id, state: action === "approve" ? "approved" : "rejected" };
    }
    if (expected && expected.ownerAid !== original.binding.ownerAid) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "手机好友申请 Owner 已变化");
    if (original.state === "pending") {
      checkClock(original.invite);
      if (action === "approve" && original.expiresAt <= Date.now()) throw new FriendError("FRIEND_EXPIRED", "好友邀请已过期，不能批准白名单");
    }
    await this.current(original.binding, true);
    await this.currentGeneration(original.binding, original.peer, original.contactGeneration ?? 0, true);
    if (original.transferKey || (await this.port.menu.bindingAccess(aid, original.peer)).blocked) throw new FriendError("FRIEND_BLOCKED", "原申请已转入屏蔽处理，不能继续审批");
    const result = await this.serial(async () => {
      await authorize?.();
      const request = this.state.requests.find(item => item.id === id && item.binding.aid === aid);
      if (!request) throw new FriendError("FRIEND_UNAVAILABLE", "原好友申请已不可用");
      if (request.action && request.action !== action) throw new FriendError("FRIEND_CONFLICT", "原好友申请已有不同决定");
      if (request.state === "approved" || request.state === "rejected") {
        const next = structuredClone(this.state); this.reverseInvite(next, next.requests.find(row => row.id === id)!); await this.save(next);
        return { id, state: request.state, decisionId: request.decisionId };
      }
      if (expected && request.state !== "processing" && request.revision !== expected.revision) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "手机好友申请版本已变化");
      if (request.state !== "processing") {
        const decidedAt = Date.now();
        if (request.state !== "pending" || request.expiresAt <= decidedAt) throw new FriendError("FRIEND_EXPIRED", "好友申请已过期或不再待审");
        checkClock(request.invite);
        const next = structuredClone(this.state), saved = next.requests.find(item => item.id === id)!;
        saved.action = action; saved.decisionId = `friend-decision-${randomUUID()}`; saved.decidedAt = decidedAt; saved.state = "processing"; saved.revision = randomUUID(); await this.save(next);
      }
      return { id, state: "processing", decisionId: request.decisionId };
    });
    if (result.state === "processing") await this.applyDecision(id);
    this.schedule();
    const saved = this.state.requests.find(item => item.id === id && item.binding.aid === aid);
    return saved ? { id, state: saved.state, decisionId: saved.decisionId } : result;
  }
  async invite(aid: string, peer: string, introduction = "你好，我想添加你为好友。", guard?: () => Promise<void>): Promise<{ inviteId: string; peer: string; state: string; createdAt: number; expiresAt: number }> {
    return this.runContact(aid, () => this.createInvite(aid, peer, introduction, guard));
  }
  private async createInvite(aid: string, peer: string, introduction: string, guard?: () => Promise<void>): Promise<{ inviteId: string; peer: string; state: string; createdAt: number; expiresAt: number }> {
    if (!validAid(peer) || peer === aid || typeof introduction !== "string" || !introduction.trim() || introduction.includes("\0") || Buffer.byteLength(introduction) > 16 * 1024) {
      throw new FriendError("FRIEND_ARGUMENT_INVALID", "邀请需指定其他有效 AID，介绍须为非空文本且不超过 16 KiB");
    }
    if (this.closed) throw new FriendError("FRIEND_STOPPED", "好友服务已停止");
    const binding = await this.port.binding(aid);
    const generation = this.generation(binding, peer);
    if ((await this.port.menu.bindingAccess(aid, peer)).blocked) throw new FriendError("FRIEND_BLOCKED", "目标 AID 已被明确禁止");
    const item = await this.serial(async () => {
      await guard?.(); await this.currentGeneration(binding, peer, generation);
      const old = this.state.outbox.find(row => row.payload.type === "friend.invite.v1" && row.to === peer && sameBinding(row.binding, binding)
        && ["queued", "pending", "accepted", "temporary"].includes(this.invitationView(row, binding).state));
      if (old) return old;
      const now = Date.now(), invite: Invite = { type: "friend.invite.v1", schema_version: 1, invite_id: `friend-invite-${randomUUID()}`,
        applicant_aid: aid, target_aid: peer, created_at_ms: now, expires_at_ms: now + lifetime, introduction };
      const next = structuredClone(this.state), item: Outbox = { id: invite.invite_id, from: aid, to: peer, binding, payload: { ...invite }, sent: false, initiated: true, contactGeneration: generation };
      next.outbox.push(item); await this.save(next); return item;
    });
    this.schedule(); return this.invitationView(item, binding);
  }
  async status(aid: string, inviteId: string): Promise<ReturnType<AunFriends["invitationView"]>> {
    const item = this.state.outbox.find(row => row.payload.type === "friend.invite.v1" && row.from === aid && row.payload.invite_id === inviteId);
    if (!item) throw new FriendError("FRIEND_NOT_FOUND", "当前 Agent 没有该好友邀请");
    const binding = await this.port.binding(aid);
    const reciprocal = this.state.requests.find(row => row.reciprocal?.invite.invite_id === inviteId)?.reciprocal;
    this.schedule(); return this.invitationView({ ...item, result: item.result ?? reciprocal?.result }, binding);
  }
  private invitationView(item: Outbox, binding: FriendBinding): { inviteId: string; peer: string; state: string; createdAt: number; expiresAt: number } {
    const result = item.result ?? this.state.requests.find(row => row.reciprocal?.invite.invite_id === item.payload.invite_id)?.reciprocal?.result;
    const expiresAt = Number(result?.expires_at_ms ?? item.payload.expires_at_ms);
    const state = item.cancelled || !sameBinding(item.binding, binding) || (item.contactGeneration ?? 0) !== this.generation(binding, item.to) ? "invalidated" : result
      ? result.status === "temporary" && expiresAt <= Date.now() ? "expired" : result.status
      : expiresAt <= Date.now() ? "expired" : item.sent ? "pending" : "queued";
    return { inviteId: String(item.payload.invite_id), peer: item.to, state, createdAt: Number(item.payload.created_at_ms), expiresAt };
  }
  private async contactView(binding: FriendBinding, policy: FriendAccessSnapshot): Promise<{ contacts: ContactView[]; directoryError?: string }> {
    const candidates = new Map<string, { aid: string; label?: string; sources: string[] }>();
    const merge = (row: { aid: string; label?: string; sources: string[] }) => {
      if (row.aid === binding.aid || !validAid(row.aid)) return;
      const old = candidates.get(row.aid); candidates.set(row.aid, old ? { ...old, label: old.label ?? row.label, sources: [...new Set([...old.sources, ...row.sources])] } : row);
    };
    let directoryError: string | undefined;
    try { for (const row of await this.port.menu.contactCandidates(binding.aid, binding.ownerAid)) merge(row); }
    catch (error) { directoryError = error instanceof Error ? error.message : "Owner 名录读取失败"; for (const row of (error as { candidates?: Array<{ aid: string; label?: string; sources: string[] }> }).candidates ?? []) merge(row); }
    for (const peer of policy.allowedAids) merge({ aid: peer, sources: ["explicit"] });
    merge({ aid: binding.ownerAid, sources: ["owner"] });
    for (const request of this.state.requests) if (!request.transferKey && sameBinding(request.binding, binding) && request.state === "approved"
      && (request.contactGeneration ?? 0) === this.generation(binding, request.peer)) merge({ aid: request.peer, sources: ["approved"] });
    for (const item of this.state.outbox) if (!item.cancelled && item.initiated && sameBinding(item.binding, binding) && item.result?.status === "accepted"
      && item.localGrant !== "pending" && item.localGrant !== "cancelled" && (item.contactGeneration ?? 0) === this.generation(binding, item.to)
      && await this.port.verifyResult(item.to, binding.aid, item.result.responder_aid, item.result.relation_version)) merge({ aid: item.to, sources: ["accepted"] });
    for (const peer of policy.removedAids) merge({ aid: peer, sources: [] });
    for (const peer of policy.deniedAids) merge({ aid: peer, sources: [] });
    const contacts: ContactView[] = [], automaticGroups = this.automatic.groups(binding.aid).map(value => value.group);
    for (const row of candidates.values()) {
      let allowed = false, blocked = policy.deniedAids.includes(row.aid), reason: string | undefined;
      try { const access = await this.port.menu.bindingAccess(binding.aid, row.aid); allowed = access.allowed; blocked ||= access.blocked; }
      catch (error) { reason = error instanceof Error ? error.message : "联系人准入暂不可核验"; }
      const removed = policy.removedAids.includes(row.aid), isOwner = row.aid === binding.ownerAid;
      if (!blocked && !removed && !allowed && !row.sources.some(source => ["approved", "accepted"].includes(source))) continue;
      const state = blocked ? "blocked" : removed || !allowed ? "removed" : "friend";
      const mutable = binding.canApprove && !isOwner && !reason && (binding.pluginId !== "manager" || !!this.port.revokeManagement);
      const detail = isOwner ? "真实 Owner 的管理身份需要正式归属转移" : reason ?? (blocked && !policy.deniedAids.includes(row.aid) ? "上级名录或通道规则屏蔽，当前身份不能解除"
        : !allowed && !removed && !blocked ? "历史关系当前未取得有效准入" : undefined);
      const automatic = blocked ? automaticGroups.filter(group => group.invite.applicant_aid === row.aid) : [];
      const waiting = automatic.some(group => group.state === "waiting_policy") ? "自动拒绝等待 Owner 策略确认" : undefined;
      const delivery = automatic.some(group => group.state === "waiting") ? "自动拒绝等待持久投递确认" : undefined;
      const error = automatic.find(group => group.error && group.state !== "sent")?.error;
      const description = [detail, waiting, delivery, error ? `自动拒绝处理情况：${error}` : undefined].filter(Boolean).join("；");
      contacts.push({ ...row, state, contactGeneration: this.generation(binding, row.aid), canRemove: mutable && state === "friend",
        canBlock: mutable && !blocked, canUnblock: mutable && policy.deniedAids.includes(row.aid),
        ...(description ? { reason: description } : {}) });
    }
    return { contacts, ...(directoryError ? { directoryError } : {}) };
  }
  async list(selfAid?: string): Promise<{ agents: FriendAgentView[] }> {
    this.schedule();
    const agents: FriendAgentView[] = [];
    for (const agent of this.port.agents().filter(agent => !selfAid || agent.aid === selfAid)) {
      try {
        const binding = await this.port.binding(agent.aid), policy = this.port.menu.friendSnapshot(agent.aid, binding.ownerAid, binding.association);
        const blocked = new Set(policy.deniedAids);
        for (const peer of new Set([...policy.requests, ...this.state.requests.filter(row => row.binding.aid === agent.aid)].filter(row => ["pending", "processing"].includes(row.state)).map(row => row.peer))) {
          if ((await this.port.menu.bindingAccess(agent.aid, peer)).blocked) blocked.add(peer);
        }
        const requests = this.state.requests.filter(item => item.binding.aid === agent.aid && !item.transferKey).map(item => ({ id: item.id, peer: item.peer,
          state: !sameBinding(item.binding, binding) || (item.contactGeneration ?? 0) !== this.generation(binding, item.peer) ? "invalidated"
            : blocked.has(item.peer) && ["pending", "processing"].includes(item.state) ? "rejected" : item.state === "pending" && item.expiresAt <= Date.now() ? "expired" : item.state,
          createdAt: item.createdAt, expiresAt: item.expiresAt, revision: item.revision, introduction: item.introduction, ...this.reciprocalView(item, binding) }));
        const invitations = this.state.outbox.filter(row => row.initiated && row.from === agent.aid).map(row => this.invitationView(row, binding));
        const contacts = await this.contactView(binding, policy); await this.current(binding);
        const contactOperations = (this.state.contactOperations ?? []).filter(row => sameBinding(row.binding, binding)).map(row => ({ operationId: row.id,
          peerAid: row.peer, action: row.action, phase: row.phase, expectedAccessRevision: row.expectedAccessRevision, ownerAid: row.binding.ownerAid,
          relationVersion: row.binding.relationVersion, association: row.binding.association, state: row.phase === "completed" ? String(row.result?.state ?? "unconfirmed") : row.phase === "invalidated" ? "unconfirmed" : "processing",
          ...(row.phase === "invalidated" ? { retryable: true as const } : {}),
          ...(row.ownerAuthorization ? { policyRevision: row.ownerAuthorization.policyRevision, expectedContactGeneration: row.ownerAuthorization.expectedContactGeneration,
            restrictions: structuredClone(row.ownerAuthorization.restrictions), restrictionSource: row.ownerAuthorization.restrictionSource } : {}),
          ...(row.result ? { result: structuredClone(row.result) } : {}), ...(row.managementState ? { managementState: row.managementState } : {}), ...(row.error ? { error: row.error } : {}) }));
        agents.push({ ...agent, ...policy, ...contacts, ownerAid: binding.ownerAid, relationVersion: binding.relationVersion, association: binding.association,
          canApprove: binding.canApprove, contactManagementSupported: binding.canApprove && (binding.pluginId !== "manager" || !!this.port.revokeManagement),
          requests: [...policy.requests.filter(row => !blocked.has(row.peer)), ...requests], invitations, contactOperations });
      } catch (error) { agents.push({ ...agent, canApprove: false, contactManagementSupported: false, error: error instanceof Error ? error.message : "归属核验暂不可用", requests: [] }); }
    }
    return { agents };
  }
  private reciprocalView(request: Request, binding: FriendBinding): { reciprocal?: { inviteId: string; state: string; expiresAt: number } } {
    const saved = this.state.requests.find(row => row.peer === request.peer && sameBinding(row.binding, request.binding) && row.reciprocal);
    if (!saved?.reciprocal) return {};
    const { invite, result } = saved.reciprocal;
    let state: string;
    if (!sameBinding(saved.binding, binding) || (saved.contactGeneration ?? 0) !== this.generation(binding, saved.peer)) state = "invalidated";
    else if (result) state = result.status === "temporary" && result.expires_at_ms! <= Date.now() ? "expired" : result.status;
    else if (invite.expires_at_ms <= Date.now()) state = "expired";
    else state = this.state.outbox.some(row => row.payload.type === "friend.invite.v1" && row.payload.invite_id === invite.invite_id && row.sent) ? "pending" : "queued";
    return { reciprocal: { inviteId: invite.invite_id, state, expiresAt: result?.expires_at_ms ?? invite.expires_at_ms } };
  }
}

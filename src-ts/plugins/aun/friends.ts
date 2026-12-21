import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AunMenu, FriendAccessSnapshot } from "./menu";
import { AID_PATTERN } from "../../aid-pattern";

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
  grantManagement?(binding: FriendBinding, peer: string, guard: () => Promise<void>): Promise<void>;
  send(from: string, to: string, payload: Record<string, unknown>, params: Record<string, unknown>, guard: () => Promise<void>): Promise<unknown>;
  log(message: string, fields: Record<string, unknown>): void;
}
interface Invite {
  type: "friend.invite.v1"; schema_version: 1; invite_id: string; applicant_aid: string; target_aid: string;
  created_at_ms: number; expires_at_ms: number; introduction: string; qr_proof?: unknown;
}
interface InviteResult extends Record<string, unknown> {
  type: "friend.invite.result.v1"; schema_version: 1; invite_id: string; applicant_aid: string; target_aid: string; responder_aid: string;
  status: "accepted" | "rejected" | "expired" | "invalidated" | "not_approved" | "temporary";
  decision_id: string; decided_at_ms: number; relation_version?: number; expires_at_ms?: number;
}
interface Receipt { id: string; aid: string; from: string; messageId: string; receivedAt: number; payload: Record<string, any>; state: "pending" | "processed" | "quarantined"; error?: string; }
interface Request {
  id: string; peer: string; binding: FriendBinding; invite: Invite; state: "pending" | "processing" | "approved" | "rejected" | "internal" | "expired" | "invalidated";
  createdAt: number; expiresAt: number; revision: string; introduction: string; decisionId?: string; action?: "approve" | "reject"; decidedAt?: number;
  proofId?: string; qrProof?: { version: 1; token: string };
  reciprocal?: { invite: Invite; result?: InviteResult };
}
interface Outbox { id: string; from: string; to: string; binding: FriendBinding; payload: Record<string, unknown>; sent: boolean; initiated?: true; result?: InviteResult; localGrant?: "pending" | "applied"; }
interface State { schemaVersion: 1; inbox: Receipt[]; requests: Request[]; outbox: Outbox[]; }
export interface FriendAgentView extends Partial<FriendAccessSnapshot> {
  aid: string; pluginId: string; label?: string; ownerAid?: string; canApprove: boolean; error?: string;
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
      || !["pending", "processing", "approved", "rejected", "internal", "expired", "invalidated"].includes(value.state)) return false;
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
  if (value.localGrant !== undefined && (!["pending", "applied"].includes(value.localGrant) || !value.initiated || value.result?.status !== "accepted")) return false;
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
  constructor(private readonly root: string, private readonly port: FriendPort) {}
  async load(): Promise<void> {
    let raw: string;
    try { raw = await readFile(join(this.root, "friends.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (Buffer.byteLength(raw) > 16 * 1024 * 1024) throw new FriendError("FRIEND_STORE_INVALID", "好友账本超过允许大小");
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new FriendError("FRIEND_STORE_INVALID", "好友账本不是有效 JSON"); }
    if (!object(parsed) || parsed.schemaVersion !== 1 || ![parsed.inbox, parsed.requests, parsed.outbox].every(items => Array.isArray(items) && items.length <= capacity)
      || [parsed.inbox, parsed.requests, parsed.outbox].some(items => new Set(items.map((item: any) => item?.id)).size !== items.length)
      || parsed.inbox.some((item: any) => !object(item) || !validId(item.id) || !validAid(item.aid) || !validAid(item.from) || !validId(item.messageId)
        || !Number.isSafeInteger(item.receivedAt) || !object(item.payload) || !["pending", "processed", "quarantined"].includes(item.state))
      || parsed.requests.some((item: any) => !validRequest(item)) || parsed.outbox.some((item: any) => !validOutbox(item))) throw new FriendError("FRIEND_STORE_INVALID", "好友收件与决定账本无效");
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
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const task = this.writes.then(run); this.writes = task.catch(() => undefined); return task;
  }
  private async save(next: State): Promise<void> {
    const text = `${JSON.stringify(next, null, 2)}\n`;
    if (Buffer.byteLength(text) > 16 * 1024 * 1024 || [next.inbox, next.requests, next.outbox].some(items => items.length > capacity)) throw new FriendError("FRIEND_CAPACITY", "好友账本已达容量上限，请先处理已有待办");
    const temporary = join(this.root, `friends-${randomUUID()}.tmp`);
    try { await writeFile(temporary, text, { flag: "wx", mode: 0o600 }); await rename(temporary, join(this.root, "friends.json")); this.state = next; }
    finally { await rm(temporary, { force: true }); }
  }
  /** SDK 必须等待此 Promise：仅可靠落盘在 ACK 之前，网络核验与通知在之后恢复。 */
  async capture(aid: string, raw: unknown): Promise<boolean> {
    if (!object(raw) || !object(raw.payload) || typeof raw.payload.type !== "string" || !raw.payload.type.startsWith("friend.")) return false;
    if (this.closed) throw new FriendError("FRIEND_STOPPED", "好友收件通道已停止");
    const from = raw.from ?? raw.envelope?.from;
    if (!validAid(aid) || !validAid(from) || raw.to !== aid || raw.encrypted !== true || raw.group_id || raw.group_aid
      || raw.envelope?.from !== undefined && raw.envelope.from !== from || raw.envelope?.to !== undefined && raw.envelope.to !== aid
      || !validId(raw.message_id)) return true;
    await this.serial(async () => {
      const id = digest([aid, from, raw.message_id]), old = this.state.inbox.find(item => item.id === id);
      if (old) {
        if (digest(old.payload) !== digest(raw.payload)) throw new FriendError("FRIEND_CONFLICT", "相同消息凭证的好友内容发生冲突");
        return;
      }
      const next = structuredClone(this.state);
      next.inbox = next.inbox.filter(item => item.state === "pending" || item.receivedAt + lifetime > Date.now());
      next.inbox.push({ id, aid, from, messageId: raw.message_id, receivedAt: Date.now(), payload: structuredClone(raw.payload), state: "pending" });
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
  private async drain(): Promise<void> {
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
      if (!item.initiated || item.result?.status !== "accepted" || item.localGrant === "applied") continue;
      // 旧账本仅补办仍待处理的双向邀请，避免恢复已撤销的历史授权。
      if (!item.localGrant && !this.state.requests.some(row => this.matchesReverse(item, row))) continue;
      try { await this.grantOutgoing(item); }
      catch (error) { this.port.log("主动好友邀请的本机授权等待恢复", { id: item.id, code: error instanceof FriendError ? error.code : "FRIEND_UNAVAILABLE" }); }
    }
    for (const item of this.state.outbox.filter(item => !item.sent)) {
      if (this.closed) return;
      try {
        const guard = async () => {
          await this.current(item.binding, !item.initiated && item.payload.type !== "friend.request.v1");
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
  }
  private async project(id: string): Promise<void> {
    const receipt = this.state.inbox.find(item => item.id === id); if (!receipt || receipt.state !== "pending") return;
    if (receipt.payload.type === "friend.invite.result.v1") { await this.projectResult(receipt); return; }
    let invite: Invite, target: string, proofId: string | undefined, qrProof: { version: 1; token: string } | undefined;
    try {
      const payload = receipt.payload;
      invite = parseInvite(payload.type === "friend.invite.v1" ? payload : payload.invite);
      target = invite.target_aid;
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
    } catch (error) {
      await this.serial(async () => { const next = structuredClone(this.state), item = next.inbox.find(row => row.id === id)!; item.state = "quarantined"; item.error = "好友协议或信封无效"; await this.save(next); }); return;
    }
    checkClock(invite);
    const binding = await this.port.binding(target);
    if (receipt.payload.type === "friend.request.v1" && (binding.ownerAid !== receipt.aid || binding.relationVersion !== receipt.payload.relation_version)) throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "转交申请的 Owner 或关系版本已变化");
    const key = digest([target, binding.ownerAid, binding.relationVersion, binding.association, invite.applicant_aid, invite.invite_id]);
    const policy = this.port.menu.friendSnapshot(target, binding.ownerAid, binding.association);
    const access = await this.port.menu.bindingAccess(target, invite.applicant_aid);
    const qr = invite.qr_proof !== undefined || qrProof !== undefined;
    const internal = !qr && policy.allowInternalContacts && await this.port.peerOwner(invite.applicant_aid, target) === binding.ownerAid;
    await this.current(binding);
    await this.serial(async () => {
    const next = structuredClone(this.state), item = next.inbox.find(row => row.id === id)!;
    if (item.state !== "pending") return;
    const existing = next.requests.find(row => row.id === key);
    if (existing && digest(existing.invite) !== digest(invite)) { item.state = "quarantined"; item.error = "相同邀请 ID 的内容冲突"; await this.save(next); return; }
    item.state = "processed";
    if (access.blocked) { item.state = "quarantined"; item.error = "申请人已被明确禁止"; await this.save(next); return; }
    if (existing && (!proofId || existing.proofId === proofId || existing.state !== "pending")) { await this.save(next); return; }
    const request: Request = existing ?? { id: key, peer: invite.applicant_aid, binding, invite, state: invite.expires_at_ms <= Date.now() ? "expired" : internal ? "internal" : !qr && access.explicit ? "approved" : "pending",
      createdAt: invite.created_at_ms, expiresAt: invite.expires_at_ms, revision: randomUUID(), introduction: invite.introduction };
    if (proofId) { request.proofId = proofId; request.qrProof = qrProof; request.revision = randomUUID(); }
    if (!existing) next.requests.push(request);
    if (request.state === "pending") {
      const eventKey = `${key}${proofId ? `-${digest(proofId)}` : ""}`;
      const event = { type: "friend.request.v1", schema_version: 1, event_id: `friend-${eventKey}`, source_message_id: receipt.messageId,
        owner_aid: binding.ownerAid, applicant_aid: request.peer, target_agent_aid: target, relation_version: binding.relationVersion,
        received_at_ms: receipt.receivedAt, reason: "not_in_contacts", introduction: { payload_type: "text", text: invite.introduction }, invite,
        ...(proofId ? { proof_id: proofId, qr_proof: qrProof } : {}) };
      if (target !== binding.ownerAid && receipt.payload.type !== "friend.request.v1" && !next.outbox.some(row => row.id === `request-${eventKey}`)) next.outbox.push({ id: `request-${eventKey}`, from: target, to: binding.ownerAid, binding, payload: event, sent: false });
    } else if (binding.canApprove) this.result(next, request, request.state === "expired" ? "expired" : "accepted", Date.now());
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
        if (outgoing && !saved.result && result.status === "accepted") next.outbox.find(row => row.id === outgoing!.id)!.localGrant = "pending";
        saved.result = result; item.state = "processed";
      }
      await this.save(next);
    });
  }

  private matchesReverse(item: Outbox, row: Request): boolean {
    return row.state === "pending" && row.peer === item.to && sameBinding(row.binding, item.binding)
      && !row.proofId && !row.invite.qr_proof && row.createdAt >= Number(item.payload.created_at_ms) - 60_000 && row.expiresAt > Date.now();
  }

  private async grantOutgoing(item: Outbox): Promise<void> {
    const { binding, to: peer, result } = item;
    if (!result || !await this.port.verifyResult(peer, binding.aid, result.responder_aid, result.relation_version)) {
      throw new FriendError("FRIEND_OWNERSHIP_CHANGED", "原主动邀请的接受结果已无法核验");
    }
    // 主动发起即表示本机同意，仅同步本机准入，不代替外部 Owner 签发决定。
    const guard = async () => { await this.current(binding); };
    await guard();
    await this.port.menu.approveFriend(binding.aid, peer, binding.ownerAid, binding.association, guard);
    await this.port.grantManagement?.(binding, peer, guard);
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
    next.outbox.push({ id: `reciprocal-${request.id}`, from: request.binding.aid, to: request.peer, binding: request.binding, payload: { ...invite }, sent: false });
  }
  private result(next: State, request: Request, status: string, now: number): void {
    const decisionId = request.decisionId ?? `friend-decision-${request.id}`;
    request.decisionId = decisionId; request.decidedAt ??= now;
    const id = `result-${request.id}`; if (next.outbox.some(item => item.id === id)) return;
    next.outbox.push({ id, from: request.binding.ownerAid, to: request.peer, binding: request.binding, sent: false,
      payload: { type: "friend.invite.result.v1", schema_version: 1, invite_id: request.invite.invite_id, applicant_aid: request.peer,
        target_aid: request.binding.aid, responder_aid: request.binding.ownerAid, status, decision_id: decisionId, decided_at_ms: request.decidedAt, relation_version: request.binding.relationVersion } });
  }
  private applyDecision(id: string): Promise<void> {
    const running = this.applying.get(id); if (running) return running;
    const task = this.finishDecision(id).finally(() => { this.applying.delete(id); });
    this.applying.set(id, task); return task;
  }
  private async finishDecision(id: string): Promise<void> {
    const request = this.state.requests.find(item => item.id === id); if (!request || request.state !== "processing") return;
    if (!Number.isSafeInteger(request.decidedAt) || request.decidedAt! < request.createdAt - 60_000 || request.decidedAt! >= request.expiresAt) {
      throw new FriendError("FRIEND_DECISION_INVALID", "好友持久决定时间不在原邀请有效期内");
    }
    const guard = async () => {
      await this.current(request.binding, true);
    };
    await guard();
    if (request.action === "approve") {
      await this.port.menu.approveFriend(request.binding.aid, request.peer, request.binding.ownerAid, request.binding.association, guard);
      await this.port.grantManagement?.(request.binding, request.peer, guard);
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
    if (!validAid(peer) || peer === aid || typeof introduction !== "string" || !introduction.trim() || introduction.includes("\0") || Buffer.byteLength(introduction) > 16 * 1024) {
      throw new FriendError("FRIEND_ARGUMENT_INVALID", "邀请需指定其他有效 AID，介绍须为非空文本且不超过 16 KiB");
    }
    if (this.closed) throw new FriendError("FRIEND_STOPPED", "好友服务已停止");
    const binding = await this.port.binding(aid);
    if ((await this.port.menu.bindingAccess(aid, peer)).blocked) throw new FriendError("FRIEND_BLOCKED", "目标 AID 已被明确禁止");
    const item = await this.serial(async () => {
      await guard?.(); await this.current(binding);
      const old = this.state.outbox.find(row => row.payload.type === "friend.invite.v1" && row.to === peer && sameBinding(row.binding, binding)
        && ["queued", "pending", "accepted", "temporary"].includes(this.invitationView(row, binding).state));
      if (old) return old;
      const now = Date.now(), invite: Invite = { type: "friend.invite.v1", schema_version: 1, invite_id: `friend-invite-${randomUUID()}`,
        applicant_aid: aid, target_aid: peer, created_at_ms: now, expires_at_ms: now + lifetime, introduction };
      const next = structuredClone(this.state), item: Outbox = { id: invite.invite_id, from: aid, to: peer, binding, payload: { ...invite }, sent: false, initiated: true };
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
    const state = !sameBinding(item.binding, binding) ? "invalidated" : result
      ? result.status === "temporary" && expiresAt <= Date.now() ? "expired" : result.status
      : expiresAt <= Date.now() ? "expired" : item.sent ? "pending" : "queued";
    return { inviteId: String(item.payload.invite_id), peer: item.to, state, createdAt: Number(item.payload.created_at_ms), expiresAt };
  }
  async list(selfAid?: string): Promise<{ agents: FriendAgentView[] }> {
    this.schedule();
    const agents: FriendAgentView[] = [];
    for (const agent of this.port.agents().filter(agent => !selfAid || agent.aid === selfAid)) {
      try {
        const binding = await this.port.binding(agent.aid), policy = this.port.menu.friendSnapshot(agent.aid, binding.ownerAid, binding.association);
        const requests = this.state.requests.filter(item => item.binding.aid === agent.aid).map(item => ({ id: item.id, peer: item.peer,
          state: sameBinding(item.binding, binding) ? item.state === "pending" && item.expiresAt <= Date.now() ? "expired" : item.state : "invalidated",
          createdAt: item.createdAt, expiresAt: item.expiresAt, revision: item.revision, introduction: item.introduction,
          ...this.reciprocalView(item, binding) }));
        const invitations = this.state.outbox.filter(row => row.initiated && row.from === agent.aid).map(row => this.invitationView(row, binding));
        agents.push({ ...agent, ...policy, ownerAid: binding.ownerAid, canApprove: binding.canApprove, requests: [...policy.requests, ...requests], invitations });
      } catch (error) { agents.push({ ...agent, canApprove: false, error: error instanceof Error ? error.message : "归属核验暂不可用", requests: [] }); }
    }
    return { agents };
  }
  private reciprocalView(request: Request, binding: FriendBinding): { reciprocal?: { inviteId: string; state: string; expiresAt: number } } {
    const saved = this.state.requests.find(row => row.peer === request.peer && sameBinding(row.binding, request.binding) && row.reciprocal);
    if (!saved?.reciprocal) return {};
    const { invite, result } = saved.reciprocal;
    let state: string;
    if (!sameBinding(saved.binding, binding)) state = "invalidated";
    else if (result) state = result.status === "temporary" && result.expires_at_ms! <= Date.now() ? "expired" : result.status;
    else if (invite.expires_at_ms <= Date.now()) state = "expired";
    else state = this.state.outbox.some(row => row.payload.type === "friend.invite.v1" && row.payload.invite_id === invite.invite_id && row.sent) ? "pending" : "queued";
    return { reciprocal: { inviteId: invite.invite_id, state, expiresAt: result?.expires_at_ms ?? invite.expires_at_ms } };
  }
}

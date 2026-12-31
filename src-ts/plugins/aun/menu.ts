import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codexRuntimeMenuBatch, runtimeMenuQuery, type RuntimeMenuSnapshot } from "./runtime-menu";
import { AbilityApprovalMenuError } from "./ability-approval-menu";
import { parseAbilityControlMessage } from "./ability-control";
import { AunThreadError } from "./thread-types";
import { AunFsError } from "./fs";
import type { ContactRestriction, ContactRestrictionSource } from "./contact-owner-policies";
export type { ContactRestriction } from "./contact-owner-policies";

const requestTypes = new Set(["menu.token.request", "menu.list", "menu.query", "menu.options", "menu.update", "menu.action"]);
const booleanResources = ["allowInternalContacts", "allowExternalContacts", "allowAllContacts"] as const;
const resources = [...booleanResources, "allowedAids", "deniedAids", "requestLimit"] as const;
const contactActions = ["contact_remove", "contact_block", "contact_unblock"];
type Resource = typeof resources[number];
export interface AccessPolicy {
  requestLimit: { maxTimes: number; coolDown: number };
  allowInternalContacts: boolean;
  allowExternalContacts: boolean;
  allowAllContacts: boolean;
  allowedAids: string[];
  deniedAids: string[];
}
interface AccessRecord {
  ownerAid: string; accessRevision: string; policy: AccessPolicy; legacyOpen?: true;
  removedAids: string[]; contactGeneration: Record<string, number>;
  contactRestrictions: Record<string, ContactRestriction[]>;
}
interface ChatAccessRequest {
  id: string; aid: string; peer: string; ownerAid: string; target: string;
  createdAt: number; expiresAt: number; state: "pending" | "approved" | "rejected";
  nextNotifyAt: number; notifiedAt?: number; contactGeneration?: number;
}
export interface FriendAccessSnapshot extends AccessPolicy {
  accessRevision: string;
  removedAids: string[];
  contactGeneration: Record<string, number>;
  requests: Array<{ id: string; peer: string; state: string; createdAt: number; expiresAt: number }>;
}
const requestLifetime = 24 * 60 * 60_000;
const maxAccessRequests = 256;
interface MenuPort {
  target(aid: string): string | undefined;
  baseagent(aid: string): string | undefined;
  owner(aid: string): Promise<string>;
  /** 以新鲜共识确认各受管 Agent 的内部联系人。 */
  internalPeerOwner?(aid: string, peer: string): Promise<string>;
  internalPeers?(aid: string): string[];
  contactChange?(aid: string, peer: string, ownerAid: string, target: string, action: "remove" | "block" | "unblock",
    expectedAccessRevision: string, guard: () => Promise<void>): Promise<FriendAccessSnapshot>;
  contactAction?(aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean): Promise<unknown>;
  contactQuery?(aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean): Promise<unknown>;
  directory(aid: string, ownerAid: string): Promise<Record<string, any>>;
  send(aid: string, params: Record<string, unknown>): Promise<unknown>;
  allowFrom(): string | undefined;
  log(message: string, fields: Record<string, unknown>): void;
  agentmd?(aid: string, raw: Record<string, any>): Promise<Record<string, any>>;
  runtime?(aid: string, includeCatalog?: boolean, provider?: string): Promise<RuntimeMenuSnapshot>;
  runtimeUpdate?(aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean): Promise<unknown>;
  ability?(aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean): Promise<unknown>;
  thread?(aid: string, ownerAid: string, request: Record<string, any>, operationKey: string, authorized: () => boolean): Promise<unknown>;
}
class MenuError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function object(value: unknown): value is Record<string, any> { return !!value && typeof value === "object" && !Array.isArray(value); }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function allowedFrom(peer: string, allowFrom?: string): boolean {
  const rules = (allowFrom ?? "").split(",").map(item => item.trim()).filter(Boolean);
  return !rules.length || rules.includes("*") || rules.includes(peer);
}
function resourceValid(resource: Resource, value: unknown): boolean {
  if (resource === "allowedAids" || resource === "deniedAids") return Array.isArray(value)
    && value.every(item => typeof item === "string" && item.split(".").length >= 3
      && item.split(".").every((label, index) => index === 0 ? /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(label)
        : /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label))) && new Set(value).size === value.length;
  if (resource === "requestLimit") return object(value) && Object.keys(value).every(key => key === "maxTimes" || key === "coolDown")
    && Number.isSafeInteger(value.maxTimes) && value.maxTimes >= 1 && value.maxTimes <= 100_000
    && Number.isSafeInteger(value.coolDown) && value.coolDown >= 1 && value.coolDown <= 86_400;
  return typeof value === "boolean";
}
function restrictionsValid(value: unknown): value is ContactRestriction[] {
  return Array.isArray(value) && value.length <= 4 && value.every(entry => object(entry)
    && Object.keys(entry).every(key => key === "restriction_source" || key === "source_revision")
    && ["manual", "legacy_local", "owner_directory", "channel_rule"].includes(entry.restriction_source)
    && (entry.source_revision === undefined || typeof entry.source_revision === "string" && /^[A-Za-z0-9_.:-]{1,512}$/.test(entry.source_revision)))
    && new Set(value.map(entry => entry.restriction_source)).size === value.length;
}
function volatileReply(version: unknown): boolean {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version.trim())) return false;
  const parts = version.trim().split(".").map(Number);
  return parts.every(Number.isSafeInteger) && (parts[0] > 0 || parts[1] > 5 || parts[1] === 5 && parts[2] >= 17);
}
function logField(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 256) : "";
}

export class AunMenu {
  private records: Record<string, AccessRecord> = {};
  private requests: ChatAccessRequest[] = [];
  private writes: Promise<unknown> = Promise.resolve();
  private readonly tokens = new Map<string, { hash: string; lastUsed: number }>();
  private readonly responses = new Map<string, { hash: string; at: number; response: Promise<Record<string, unknown>> }>();
  private readonly idleSeconds = 30 * 24 * 60 * 60;
  constructor(private readonly dataDir: string, private readonly port: MenuPort) {}

  async load(): Promise<void> {
    let text: string;
    try { text = await readFile(join(this.dataDir, "access-policy.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const file: unknown = JSON.parse(text);
    if (!object(file) || file.schemaVersion !== 1 || !object(file.records)
      || Object.values(file.records).some(entry => !object(entry) || typeof entry.ownerAid !== "string"
        || typeof entry.accessRevision !== "string" || !entry.accessRevision || !object(entry.policy)
        || entry.legacyOpen !== undefined && entry.legacyOpen !== true
        || entry.removedAids !== undefined && !resourceValid("allowedAids", entry.removedAids)
        || entry.contactGeneration !== undefined && (!object(entry.contactGeneration)
          || Object.entries(entry.contactGeneration).some(([peer, generation]) => !resourceValid("allowedAids", [peer])
            || !Number.isSafeInteger(generation) || (generation as number) < 0))
        || entry.contactRestrictions !== undefined && (!object(entry.contactRestrictions)
          || Object.entries(entry.contactRestrictions).some(([peer, restrictions]) => !resourceValid("allowedAids", [peer]) || !restrictionsValid(restrictions)))
        || resources.some(key => !resourceValid(key, entry.policy[key])))) throw new Error("AUN 访问策略文件无效，未启用通道");
    if (file.requests !== undefined && (!Array.isArray(file.requests) || file.requests.length > maxAccessRequests
      || file.requests.some((entry: unknown) => !object(entry) || !/^[0-9a-f-]{36}$/.test(entry.id)
        || ![entry.aid, entry.peer, entry.ownerAid].every(value => resourceValid("allowedAids", [value]))
        || typeof entry.target !== "string" || !entry.target || entry.target.length > 4096
        || ![entry.createdAt, entry.expiresAt, entry.nextNotifyAt].every(value => Number.isSafeInteger(value) && value >= 0)
        || entry.expiresAt <= entry.createdAt || !["pending", "approved", "rejected"].includes(entry.state)
        || entry.contactGeneration !== undefined && (!Number.isSafeInteger(entry.contactGeneration) || entry.contactGeneration < 0)
        || entry.notifiedAt !== undefined && (!Number.isSafeInteger(entry.notifiedAt) || entry.notifiedAt < 0))
      || new Set(file.requests.map((entry: ChatAccessRequest) => entry.id)).size !== file.requests.length)) throw new Error("AUN 聊天申请文件无效，未启用通道");
    this.records = file.records;
    this.requests = file.requests ?? [];
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const mutation = this.writes.then(operation);
    this.writes = mutation.catch(() => undefined);
    return mutation;
  }

  private normalizeRecord(entry: AccessRecord): AccessRecord {
    const contactRestrictions = Object.fromEntries(Object.entries(entry.contactRestrictions ?? {}).map(([peer, values]) => [peer, values.map(value => ({ ...value }))]));
    for (const peer of entry.policy.deniedAids) {
      const sources = contactRestrictions[peer] ??= [];
      if (!sources.some(value => value.restriction_source === "manual" || value.restriction_source === "legacy_local")) sources.push({ restriction_source: "legacy_local" });
    }
    const blocked = Object.keys(contactRestrictions).filter(peer => contactRestrictions[peer].length);
    const deniedAids = [...new Set([...entry.policy.deniedAids, ...blocked.filter(peer => contactRestrictions[peer]
      .some(value => value.restriction_source === "manual" || value.restriction_source === "legacy_local"))])];
    const removedAids = [...new Set([...(entry.removedAids ?? []), ...blocked])];
    const contactGeneration = { ...entry.contactGeneration };
    for (const peer of blocked) contactGeneration[peer] ??= 1;
    return { ...entry, removedAids, contactGeneration, contactRestrictions,
      policy: { ...entry.policy, deniedAids, allowedAids: entry.policy.allowedAids.filter(peer => !removedAids.includes(peer)) } };
  }

  private async save(aid: string, ownerAid: string, target: string, records = this.records, requests = this.requests, guard?: () => void | Promise<void>): Promise<void> {
    const temporary = join(this.dataDir, `access-policy-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify({ schemaVersion: 1, records, requests }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "Owner 或 Agent 关联已变更，本次更新未保存");
      await guard?.();
      await rename(temporary, join(this.dataDir, "access-policy.json"));
      this.records = records;
      this.requests = requests;
      const confirmed = JSON.parse(await readFile(join(this.dataDir, "access-policy.json"), "utf8"));
      if (JSON.stringify(confirmed) !== JSON.stringify({ schemaVersion: 1, records, requests })) throw new MenuError("CONFLICT", "访问策略保存后回读不一致，请刷新核对");
    } finally { await rm(temporary, { force: true }); }
  }

  private directText(aid: string, raw: Record<string, any>, peer: string): boolean {
    // 复用已验证的纯文本私聊信封规则；这里不执行 Ability 命令。
    try {
      return Boolean(parseAbilityControlMessage({ ...raw, payload: {
        ...(object(raw.payload) ? raw.payload : {}), text: "/ability help",
      } }, aid, peer));
    } catch { return false; }
  }

  private async accessText(aid: string, peer: string, text: string, threadId?: string, type = "text"): Promise<string> {
    const sent = await this.port.send(aid, { to: peer, encrypt: true, payload: { type, text,
      ...(threadId ? { thread_id: threadId } : {}) } }) as { status?: string } | undefined;
    if (!sent?.status || !["accepted", "sent", "delivered", "duplicate"].includes(sent.status)) throw new Error("聊天授权通知未取得成功投递状态");
    return sent.status;
  }

  private async notifyAccess(request: ChatAccessRequest): Promise<void> {
    if (request.notifiedAt !== undefined || request.nextNotifyAt > Date.now()) return;
    const attempt = { ...request, nextNotifyAt: Date.now() + 60_000 };
    await this.save(request.aid, request.ownerAid, request.target, this.records, this.requests.map(item => item.id === request.id ? attempt : item));
    try {
      const sdkStatus = await this.accessText(request.aid, request.ownerAid,
        `普通聊天准入申请（不是 Ability 调用审批）\n申请 ID：${request.id}\nPeer：${request.peer}\n目标：${request.aid}（${this.port.baseagent(request.aid) ?? ""}）\n有效至：${new Date(request.expiresAt).toISOString()}\n批准将允许该 Peer 持续聊天，直到从联系人允许名单移除。原消息不会自动执行，请对方批准后重发。\n批准：/access approve ${request.id}\n拒绝：/access reject ${request.id}\n查看申请：/access pending\n也可在本申请话题直接回复“批准”或“拒绝”。`, `access-${request.id}`);
      await this.save(request.aid, request.ownerAid, request.target, this.records,
        this.requests.map(item => item.id === request.id ? { ...item, notifiedAt: Date.now() } : item));
      this.port.log("AUN 聊天准入通知已取得 SDK 投递状态，Owner 是否查看未知", { aid: request.aid, peer: request.peer, ownerAid: request.ownerAid, accessRequestId: request.id, sdkStatus });
    } catch {
      this.port.log("AUN 聊天准入申请通知失败，等待冷却后重试", { aid: request.aid, requestId: request.id });
    }
  }

  private async blockSource(aid: string, ownerAid: string, peer: string): Promise<"manual" | "owner_directory" | "channel_rule" | undefined> {
    const restrictions = this.contactRestrictions(aid, ownerAid, peer);
    if (restrictions.some(value => value.restriction_source === "manual" || value.restriction_source === "legacy_local")) return "manual";
    if (restrictions.some(value => value.restriction_source === "owner_directory")) return "owner_directory";
    if (restrictions.some(value => value.restriction_source === "channel_rule")) return "channel_rule";
    try {
      const directory = await this.port.directory(aid, ownerAid);
      if (directory.blocked_aids.some((entry: Record<string, unknown>) => entry.target_type === "aid" && entry.target_id === peer)) return "owner_directory";
    } catch { /* 名录不可读时仍按本机通道规则核验。 */ }
    return allowedFrom(peer, this.port.allowFrom()) ? undefined : "channel_rule";
  }

  private async isBlocked(aid: string, ownerAid: string, peer: string): Promise<boolean> {
    return !!await this.blockSource(aid, ownerAid, peer);
  }

  async bindingAccess(aid: string, peer: string): Promise<{
    ownerAid: string; target: string; allowed: boolean; explicit: boolean; blocked: boolean;
    blockSource?: "manual" | "owner_directory" | "channel_rule";
  }> {
    if (!resourceValid("allowedAids", [aid, peer])) throw new MenuError("INVALID_ARGUMENT", "绑定身份或 Peer AID 无效");
    const target = this.port.target(aid), ownerAid = await this.port.owner(aid), current = this.records[aid];
    if (!target || !resourceValid("allowedAids", [ownerAid])) throw new MenuError("NOT_ALLOWED", "需要当前身份的已确认 Owner 与 Agent 关联");
    const blockSource = await this.blockSource(aid, ownerAid, peer), blocked = !!blockSource;
    const allowed = !blocked && await this.allowsChat(aid, peer);
    if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "读取期间 Owner 或 Agent 关联已变更");
    if (this.records[aid] !== current) throw new MenuError("CONFLICT", "联系人准入策略已变更，请重新读取后操作");
    return { ownerAid, target, allowed, explicit: current?.ownerAid === ownerAid && this.snapshot(aid, ownerAid).policy.allowedAids.includes(peer), blocked,
      ...(blockSource ? { blockSource } : {}) };
  }

  async grantBindingAccess(aid: string, peer: string, ownerAid: string, target: string, guard?: () => void | Promise<void>): Promise<{ added: boolean }> {
    let renameAttempted = false;
    return this.mutate(async () => {
      const access = await this.bindingAccess(aid, peer);
      if (access.ownerAid !== ownerAid || access.target !== target) throw new MenuError("NOT_ALLOWED", "Owner 或 Agent 关联与绑定确认不符");
      if (access.blocked) throw new MenuError("NOT_ALLOWED", "Peer 仍被 allow_from 或屏蔽名单禁止，请先在原设置中解除限制");
      if (this.snapshot(aid, ownerAid).removedAids.includes(peer)) throw new MenuError("CONFLICT", "联系人已删除，请通过当前代次的新申请恢复好友");
      if (access.allowed) return { added: false };
      const current = this.snapshot(aid, ownerAid);
      await this.save(aid, ownerAid, target, { ...this.records, [aid]: { ...current, ownerAid, accessRevision: randomUUID(),
        policy: { ...current.policy, allowedAids: [...new Set([...current.policy.allowedAids, peer])] } } }, this.requests,
      async () => { await guard?.(); renameAttempted = true; });
      const saved = await this.bindingAccess(aid, peer);
      if (saved.ownerAid !== ownerAid || saved.target !== target || !saved.allowed || !saved.explicit) throw new MenuError("NOT_ALLOWED", "Owner、Agent 关联或联系人准入已变更，绑定授权未确认");
      return { added: true };
    }).catch(error => {
      throw Object.assign(error instanceof Error ? error : new Error("联系人授权未完成", { cause: error }), { bindingAccessAdded: renameAttempted });
    });
  }

  async removeBindingAccess(aid: string, peer: string, ownerAid: string, target: string, guard?: () => void | Promise<void>): Promise<void> {
    await this.mutate(async () => {
      const access = await this.bindingAccess(aid, peer);
      if (access.ownerAid !== ownerAid || access.target !== target) throw new MenuError("NOT_ALLOWED", "Owner 或 Agent 关联与绑定确认不符");
      if (!access.explicit) return;
      const current = this.snapshot(aid, ownerAid);
      await this.save(aid, ownerAid, target, { ...this.records, [aid]: { ...current, ownerAid, accessRevision: randomUUID(),
        policy: { ...current.policy, allowedAids: current.policy.allowedAids.filter(item => item !== peer) } } }, this.requests, guard);
      const saved = await this.bindingAccess(aid, peer);
      if (saved.ownerAid !== ownerAid || saved.target !== target || saved.explicit) throw new MenuError("NOT_ALLOWED", "Owner、Agent 关联或联系人准入已变更，撤销结果未确认");
    });
  }

  friendSnapshot(aid: string, ownerAid: string, target: string): FriendAccessSnapshot {
    const current = this.snapshot(aid, ownerAid);
    return { ...current.policy, allowedAids: [...current.policy.allowedAids], deniedAids: [...current.policy.deniedAids], accessRevision: current.accessRevision,
      removedAids: [...current.removedAids], contactGeneration: { ...current.contactGeneration },
      requests: this.requests.filter(item => item.aid === aid && item.ownerAid === ownerAid && item.target === target)
        .map(({ id, peer, state, createdAt, expiresAt }) => ({ id, peer, state, createdAt, expiresAt })) };
  }

  contactGeneration(aid: string, ownerAid: string, peer: string): number {
    return this.snapshot(aid, ownerAid).contactGeneration[peer] ?? 0;
  }

  contactRestrictions(aid: string, ownerAid: string, peer: string): ContactRestriction[] {
    return (this.snapshot(aid, ownerAid).contactRestrictions[peer] ?? []).map(value => ({ ...value }));
  }

  contactCapturePolicy(aid: string, peer: string): { ownerAid: string; target: string; blocked: boolean;
    contactGeneration: number; source: "manual" | "owner_directory" | "channel_rule"; ready?: boolean } | undefined {
    const current = this.records[aid], target = this.port.target(aid);
    if (!current || !target) return undefined;
    const channelBlocked = !allowedFrom(peer, this.port.allowFrom());
    const restrictions = this.contactRestrictions(aid, current.ownerAid, peer);
    const source = restrictions.some(value => value.restriction_source === "manual" || value.restriction_source === "legacy_local") ? "manual"
      : restrictions.some(value => value.restriction_source === "owner_directory") ? "owner_directory"
        : channelBlocked || restrictions.some(value => value.restriction_source === "channel_rule") ? "channel_rule" : "manual";
    return { ownerAid: current.ownerAid, target, blocked: channelBlocked || !!restrictions.length,
      contactGeneration: this.contactGeneration(aid, current.ownerAid, peer), source, ready: false };
  }

  async changeContact(aid: string, peer: string, ownerAid: string, target: string, action: "remove" | "block" | "unblock",
    expectedAccessRevision: string, guard: () => Promise<void>,
    ownerPolicy?: { restrictions: ContactRestriction[]; restrictionSource: ContactRestrictionSource }): Promise<FriendAccessSnapshot> {
    if (![aid, peer, ownerAid].every(value => resourceValid("allowedAids", [value])) || !target
      || !["remove", "block", "unblock"].includes(action) || !expectedAccessRevision) throw new MenuError("INVALID_ARGUMENT", "联系人操作参数无效");
    if (ownerPolicy && (!object(ownerPolicy) || Object.keys(ownerPolicy).some(key => !["restrictions", "restrictionSource"].includes(key))
      || !restrictionsValid(ownerPolicy.restrictions) || !["manual", "legacy_local", "owner_directory", "channel_rule"].includes(ownerPolicy.restrictionSource))) throw new MenuError("INVALID_ARGUMENT", "Owner 屏蔽来源无效");
    return this.mutate(async () => {
      const verify = async () => {
        await guard();
        if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "Owner 或 Agent 关联已变更，请刷新联系人");
      };
      await verify();
      if (peer === ownerAid && action !== "unblock") throw new MenuError("NOT_ALLOWED", "真实 Owner 不能删除或拉黑");
      const current = this.snapshot(aid, ownerAid);
      if (current.accessRevision !== expectedAccessRevision) throw new MenuError("CONFLICT", "联系人准入策略已变更，请重新读取后操作");
      const previous = current.contactRestrictions[peer] ?? [];
      const source = ownerPolicy?.restrictionSource ?? (previous.some(value => value.restriction_source === "manual") ? "manual"
        : previous.some(value => value.restriction_source === "legacy_local") ? "legacy_local" : "manual");
      const restrictions = ownerPolicy ? ownerPolicy.restrictions.map(value => ({ ...value })) : action === "remove" ? previous
        : [...previous.filter(value => value.restriction_source !== source), ...(action === "block" ? [{ restriction_source: source }] : [])];
      const others = (values: ContactRestriction[]) => JSON.stringify(values.filter(value => action === "remove" || value.restriction_source !== source)
        .map(value => ({ restriction_source: value.restriction_source, ...(value.source_revision === undefined ? {} : { source_revision: value.source_revision }) }))
        .sort((left, right) => left.restriction_source.localeCompare(right.restriction_source)));
      if (others(previous) !== others(restrictions) || action === "block" && !restrictions.some(value => value.restriction_source === source)
        || action === "unblock" && restrictions.some(value => value.restriction_source === source)) throw new MenuError("CONFLICT", "联系人操作只能修改指定的屏蔽来源");
      if (action === "unblock" && !ownerPolicy && !previous.some(value => value.restriction_source === source)) throw new MenuError("CONFLICT", "对象不在本机黑名单，请刷新后核对屏蔽来源");
      const generation = this.contactGeneration(aid, ownerAid, peer);
      if (action !== "unblock" && generation === Number.MAX_SAFE_INTEGER) throw new MenuError("CONFLICT", "联系人代次已达上限");
      const next: AccessRecord = { ...current, accessRevision: randomUUID(),
        ...(!this.records[aid] && current.policy.allowAllContacts ? { legacyOpen: true as const } : {}),
        removedAids: [...new Set([...current.removedAids, peer])],
        contactGeneration: { ...current.contactGeneration, [peer]: generation + (action === "unblock" ? 0 : 1) },
        contactRestrictions: { ...current.contactRestrictions, [peer]: restrictions.sort((left, right) => left.restriction_source.localeCompare(right.restriction_source)) },
        policy: { ...current.policy, allowedAids: current.policy.allowedAids.filter(value => value !== peer),
          deniedAids: restrictions.some(value => value.restriction_source === "manual" || value.restriction_source === "legacy_local")
            ? [...new Set([...current.policy.deniedAids, peer])] : current.policy.deniedAids.filter(value => value !== peer) } };
      const requests = this.requests.map(request => request.aid === aid && request.ownerAid === ownerAid && request.target === target
        && request.peer === peer && request.state === "pending" ? { ...request, state: "rejected" as const } : request);
      await this.save(aid, ownerAid, target, { ...this.records, [aid]: next }, requests, verify);
      await verify();
      if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid || this.records[aid] !== next
        || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "联系人保存后 Owner、关联或策略已变化，请刷新核对");
      return this.friendSnapshot(aid, ownerAid, target);
    });
  }

  async contactCandidates(aid: string, ownerAid: string): Promise<Array<{ aid: string; label?: string; sources: string[] }>> {
    const target = this.port.target(aid), current = this.records[aid];
    if (!target || await this.port.owner(aid) !== ownerAid || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "联系人查询的 Owner 或关联无效");
    const rows = new Map<string, { aid: string; label?: string; sources: string[] }>();
    const confirm = async () => {
      if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid || this.records[aid] !== current
        || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "读取联系人期间 Owner、关联或策略已变更");
    };
    const add = (peer: string, source: string, label?: string) => {
      if (!resourceValid("allowedAids", [peer]) || peer === aid) return;
      const row = rows.get(peer) ?? { aid: peer, sources: [] };
      if (!row.sources.includes(source)) row.sources.push(source);
      if (label && !row.label) row.label = label;
      rows.set(peer, row);
    };
    for (const peer of this.snapshot(aid, ownerAid).policy.allowedAids) add(peer, "explicit");
    add(ownerAid, "owner");
    for (const peer of this.port.internalPeers?.(aid) ?? []) if (await this.port.internalPeerOwner?.(aid, peer) === ownerAid) add(peer, "internal");
    let directory: Record<string, any>;
    try { directory = await this.port.directory(aid, ownerAid); }
    catch {
      await confirm();
      throw Object.assign(new MenuError("CONTACT_DIRECTORY_UNAVAILABLE", "Owner 名录不可读，已保留显式好友及可核验的本机身份"), { candidates: [...rows.values()], source: "directory" });
    }
    if (directory.personal_assistant) add(directory.personal_assistant.aid, "personal_assistant", directory.personal_assistant.name ?? directory.personal_assistant.remark);
    for (const entry of directory.entries) add(entry.aid, "directory", entry.name ?? entry.remark);
    for (const entry of directory.blocked_aids) if (entry.target_type === "aid") add(entry.target_id, "directory");
    await confirm();
    return [...rows.values()];
  }

  async approveFriend(aid: string, peer: string, ownerAid: string, target: string, guard: () => Promise<void>,
    options?: { generation: number; restore?: boolean }): Promise<string> {
    return this.mutate(async () => {
      const access = await this.bindingAccess(aid, peer);
      if (access.ownerAid !== ownerAid || access.target !== target || access.blocked) throw new MenuError("NOT_ALLOWED", "当前 Owner、Agent 关联或屏蔽状态不允许批准好友");
      const current = this.snapshot(aid, ownerAid), saved = this.records[aid];
      const generation = this.contactGeneration(aid, ownerAid, peer);
      if (options && (!Number.isSafeInteger(options.generation) || options.generation !== generation)
        || current.removedAids.includes(peer) && options?.restore !== true) throw new MenuError("CONFLICT", "联系人已删除或代次已变化，请通过当前代次的新申请恢复好友");
      await guard();
      if (!access.explicit) await this.save(aid, ownerAid, target, { ...this.records, [aid]: { ...current, ownerAid, accessRevision: randomUUID(),
        removedAids: current.removedAids.filter(value => value !== peer),
        ...((!saved || saved.ownerAid === ownerAid && saved.legacyOpen) && current.policy.allowAllContacts ? { legacyOpen: true as const } : {}),
        policy: { ...current.policy, allowedAids: [...new Set([...current.policy.allowedAids, peer])] } } }, this.requests, guard);
      await guard();
      const confirmed = await this.bindingAccess(aid, peer);
      if (!confirmed.explicit || confirmed.blocked || confirmed.ownerAid !== ownerAid || confirmed.target !== target) throw new MenuError("NOT_ALLOWED", "好友白名单保存后未能回读确认");
      return this.snapshot(aid, ownerAid).accessRevision;
    });
  }

  async decideAccessRequest(aid: string, id: string, ownerAid: string, target: string, approve: boolean, guard: () => Promise<void>): Promise<void> {
    await this.mutate(async () => {
      await guard();
      const request = this.requests.find(item => item.id === id && item.aid === aid && item.ownerAid === ownerAid && item.target === target);
      if (!request || request.expiresAt <= Date.now()) throw new MenuError("NOT_ALLOWED", "申请不存在、已过期或关联已变化");
      if (request.state !== "pending") {
        if (request.state !== (approve ? "approved" : "rejected")) throw new MenuError("CONFLICT", "原申请已有不同决定");
        return;
      }
      await this.saveAccessDecision(request, approve, guard);
    });
  }

  private async saveAccessDecision(request: ChatAccessRequest, approve: boolean, guard?: () => Promise<void>): Promise<void> {
    const { aid, ownerAid, target } = request;
    if (approve && await this.isBlocked(aid, ownerAid, request.peer)) throw new MenuError("NOT_ALLOWED", "Peer 仍被 allow_from 或屏蔽名单禁止，请先在原设置中解除限制");
    const current = this.snapshot(aid, ownerAid);
    if (approve && (request.contactGeneration ?? 0) !== this.contactGeneration(aid, ownerAid, request.peer)) throw new MenuError("CONFLICT", "申请创建后联系人代次已变化，请重新申请");
    const records = approve ? { ...this.records, [aid]: { ...current, ownerAid, accessRevision: randomUUID(),
      removedAids: current.removedAids.filter(peer => peer !== request.peer),
      policy: { ...current.policy, allowedAids: [...new Set([...current.policy.allowedAids, request.peer])] } } } : this.records;
    await this.save(aid, ownerAid, target, records, this.requests.map(item => item.id === request.id
      ? { ...item, state: approve ? "approved" : "rejected" } : item), guard);
  }

  async requestChatAccess(aid: string, raw: Record<string, any>): Promise<void> {
    const peer = raw.from ?? raw.envelope?.from;
    if (typeof peer !== "string" || !this.directText(aid, raw, peer)) return;
    try {
      await this.mutate(async () => {
        const target = this.port.target(aid), ownerAid = await this.port.owner(aid);
        if (!target || !ownerAid || peer === ownerAid || this.records[aid]?.ownerAid !== ownerAid
          || await this.isBlocked(aid, ownerAid, peer) || await this.allowsChat(aid, peer)) return;
        let request = this.requests.find(item => item.aid === aid && item.peer === peer && item.ownerAid === ownerAid
          && item.target === target && item.expiresAt > Date.now()
          && (item.contactGeneration ?? 0) === this.contactGeneration(aid, ownerAid, peer));
        if (!request) {
          const remaining = this.requests.filter(item => item.expiresAt > Date.now());
          if (remaining.length >= maxAccessRequests) { this.port.log("AUN 聊天准入申请数量已达上限", { aid, peer }); return; }
          request = { id: randomUUID(), aid, peer, ownerAid, target, createdAt: Date.now(),
            expiresAt: Date.now() + requestLifetime, state: "pending", nextNotifyAt: 0,
            contactGeneration: this.contactGeneration(aid, ownerAid, peer) };
          await this.save(aid, ownerAid, target, this.records, [...remaining, request]);
        }
        if (request.state === "pending") await this.notifyAccess(request);
      });
    } catch (error) {
      this.port.log("AUN 聊天准入申请未能保存", { aid, peer, reason: error instanceof MenuError ? error.message : "请检查策略目录写入权限" });
    }
  }

  async acceptAccess(aid: string, raw: Record<string, any>): Promise<boolean> {
    const body = object(raw.payload) ? raw.payload : undefined;
    const text = typeof raw.payload === "string" ? raw.payload : typeof body?.text === "string" ? body.text : "";
    const thread = typeof body?.thread_id === "string" ? body.thread_id : undefined;
    const reply = ["批准", "拒绝"].includes(text) && this.requests.some(item => `access-${item.id}` === thread
      && item.aid === aid && item.target === this.port.target(aid) && item.state === "pending" && item.expiresAt > Date.now());
    if (!/^\s*\/access(?:\s|$)/.test(text) && !reply) return false;
    const peer = raw.from ?? raw.envelope?.from;
    if (typeof peer !== "string" || !allowedFrom(peer, this.port.allowFrom()) || !this.directText(aid, raw, peer)) return true;
    const target = this.port.target(aid), ownerAid = await this.port.owner(aid);
    if (!target || ownerAid !== peer) return true;
    try {
      const command = reply ? { action: text === "批准" ? "approve" : "reject", id: thread!.slice(7) }
        : (() => { const match = text.match(/^\/access (pending|approve|reject)(?: ([0-9a-f-]{36}))?$/);
          return match ? { action: match[1], id: match[2] } : undefined; })();
      if (!command || (command.action === "pending" ? command.id !== undefined : !command.id)) throw new MenuError("INVALID_ARGUMENT", "用法：/access pending、/access approve <申请ID>、/access reject <申请ID>");
      await this.mutate(async () => {
        if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid) throw new MenuError("NOT_ALLOWED", "Owner 或 Agent 关联已变更");
        if (command.action === "pending") {
          const pending = this.requests.filter(item => item.aid === aid && item.ownerAid === ownerAid && item.target === target
            && item.expiresAt > Date.now() && item.state === "pending");
          if (!pending.length) await this.accessText(aid, peer, "当前没有待处理的普通聊天准入申请。", thread);
          for (const item of pending) {
            await this.accessText(aid, peer, `待处理申请：${item.id}\nPeer：${item.peer}\n目标：${aid}\n到期：${new Date(item.expiresAt).toISOString()}\n/access approve ${item.id}\n/access reject ${item.id}`, `access-${item.id}`);
            await this.save(aid, ownerAid, target, this.records,
              this.requests.map(request => request.id === item.id ? { ...request, notifiedAt: Date.now() } : request));
          }
          return;
        }
        const request = this.requests.find(item => item.id === command.id && item.aid === aid && item.ownerAid === ownerAid && item.target === target);
        if (!request || request.expiresAt <= Date.now()) throw new MenuError("NOT_ALLOWED", "申请已过期、关联已变化或不存在，请让 Peer 重新发送消息申请");
        if (request.state !== "pending") { await this.accessText(aid, peer, `申请已处理：${request.state === "approved" ? "已批准" : "已拒绝"}。`, thread); return; }
        const approve = command.action === "approve";
        await this.saveAccessDecision(request, approve);
        try { await this.accessText(aid, peer, `普通聊天准入申请已${approve ? "批准" : "拒绝"}：${request.peer}。${approve ? "已保存允许名单，请 Peer 重发原消息。" : "本申请到期前不会重复通知。"}`, thread); }
        catch { this.port.log("AUN 聊天准入审批已保存，但 Owner 回执失败", { aid, peer, requestId: request.id }); }
        if (approve) {
          try { await this.accessText(aid, request.peer, `Owner 已批准你与 ${aid} 的普通聊天，请重发原消息。原任务尚未执行。`, undefined, "notice"); }
          catch { this.port.log("AUN 聊天准入已批准，但 Peer 通知失败", { aid, peer: request.peer, requestId: request.id }); }
        }
      });
    } catch (error) {
      try { await this.accessText(aid, peer, `聊天授权操作未完成：${error instanceof MenuError ? error.message : "保存或回复失败，请用 /access pending 核对状态后重试"}`, thread); }
      catch { this.port.log("AUN 聊天授权管理回复失败", { aid, peer }); }
    }
    return true;
  }

  private snapshot(aid: string, ownerAid: string): AccessRecord {
    const exists = Object.hasOwn(this.records, aid);
    const saved = exists ? this.records[aid] : undefined;
    if (saved?.ownerAid === ownerAid) return this.normalizeRecord(saved);
    // 旧身份尚无策略时，查询如实反映既有全开放行为，显式写入后才启用名录准入。
    const policy: AccessPolicy = { requestLimit: { maxTimes: 600, coolDown: 3600 }, allowInternalContacts: !exists,
      allowExternalContacts: !exists, allowAllContacts: !exists, allowedAids: [], deniedAids: [] };
    return { ownerAid, policy, removedAids: [], contactGeneration: {}, contactRestrictions: {}, accessRevision: `legacy-${hash(JSON.stringify([aid, ownerAid, saved?.accessRevision, policy]))}` };
  }

  async accept(aid: string, raw: Record<string, any>): Promise<boolean> {
    const req = raw.payload;
    if (!object(req) || typeof req.type !== "string" || !req.type.startsWith("menu.")) return false;
    if (req.type === "menu.response" || req.type === "menu.event") return true;
    const peer = raw.from ?? raw.envelope?.from;
    if (typeof peer !== "string" || !peer || peer === aid || !allowedFrom(peer, this.port.allowFrom())) return true;
    if (typeof req.id !== "string" || !req.id.trim() || req.id.length > 256) return true;
    const started = Date.now();
    const fields = { aid, peer, type: logField(req.type), id: logField(req.id), name: logField(req.name ?? req.cmd) };
    this.port.log("AUN 菜单请求已收到", fields);
    const header = { type: "menu.response", id: req.id, ...(typeof req.name === "string" ? { name: req.name } : {}) };
    let response: Record<string, unknown>;
    try {
      if (!requestTypes.has(req.type)) throw new MenuError("NOT_SUPPORTED", "当前 AUN 插件不支持此菜单请求");
      if (raw.encrypted !== true || raw.to !== aid || raw.envelope?.from !== undefined && raw.envelope.from !== peer
        || raw.envelope?.to !== undefined && raw.envelope.to !== aid || raw.group_id || raw.group_aid || req.agent !== undefined
        || req.args !== undefined && !object(req.args)) throw new MenuError("NOT_ALLOWED", "菜单仅接受当前身份的直接加密私信");
      const target = this.port.target(aid);
      if (!target) throw new MenuError("AGENT_UNAVAILABLE", "当前 Agent 关联不可用");
      const ownerAid = await this.port.owner(aid);
      if (ownerAid !== peer || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "需要当前身份的已确认 Owner");
      if (req.args?.self !== undefined && req.args.self !== aid) throw new MenuError("NOT_ALLOWED", "菜单目标身份不匹配");
      for (const key of ["sender_device_id", "sender_slot_id"]) if (raw[key] !== undefined && (typeof raw[key] !== "string"
        || !raw[key].trim() || raw[key].length > 256 || /[\u0000-\u001f\u007f]/.test(raw[key]))) throw new MenuError("NOT_ALLOWED", "菜单发送端身份无效");
      const subject = JSON.stringify([aid, peer, target, raw.sender_device_id ?? "", raw.sender_slot_id ?? ""]);
      const now = Date.now();
      for (const [key, token] of this.tokens) if (now - token.lastUsed >= this.idleSeconds * 1000) this.tokens.delete(key);
      if (req.type === "menu.token.request") {
        if (this.tokens.size >= 1000 && !this.tokens.has(subject)) throw new MenuError("MENU_TOKEN_REJECTED", "菜单授权数量已达上限");
        const token = `mt_${randomBytes(32).toString("base64url")}`;
        this.tokens.set(subject, { hash: hash(token), lastUsed: now });
        response = { ...header, data: { menu_token: token, idle_timeout: this.idleSeconds } };
      } else {
        const token = this.tokens.get(subject);
        if (!token || typeof req.menu_token !== "string" || req.menu_token.length > 256 || token.hash !== hash(req.menu_token)) throw new MenuError("MENU_TOKEN_REQUIRED", "请重新申请菜单授权");
        token.lastUsed = now;
        const authorized = () => this.tokens.get(subject) === token && this.port.target(aid) === target
          && Date.now() - token.lastUsed < this.idleSeconds * 1000;
        if (req.type === "menu.update" || req.type === "menu.action" && (["ability", "topic", "agent"].includes(req.name) || ["/ability", "/topic", "/agent"].includes(req.cmd)
          || (req.name === "connect" || req.cmd === "/connect") && contactActions.includes(req.args?.action))) {
          const key = JSON.stringify([subject, req.id]), requestHash = hash(JSON.stringify({ ...req, menu_token: undefined }));
          for (const [key, item] of this.responses) if (now - item.at > 10 * 60_000) this.responses.delete(key);
          const cached = this.responses.get(key);
          if (cached && cached.hash !== requestHash) throw new MenuError("INVALID_ARGUMENT", "同一请求 ID 不能用于不同更新");
          if (cached) response = await cached.response;
          else {
            const pending = this.execute(req, aid, ownerAid, target, authorized, key).then(data => ({ ...header, data }));
            this.responses.set(key, { hash: requestHash, at: now, response: pending });
            while (this.responses.size > 1000) this.responses.delete(this.responses.keys().next().value!);
            try { response = await pending; } catch (error) { this.responses.delete(key); throw error; }
          }
        } else if (this.port.agentmd && (req.name === "aid" || req.cmd === "/aid" || req.type === "menu.list" && req.args?.view === "catalog")) {
          response = await this.port.agentmd(aid, raw);
          if (this.port.thread && req.type === "menu.list" && req.args?.view === "catalog" && object(response.data) && Array.isArray(response.data.entries)) {
            response.data.entries.push({ id: "topic", name: "topic", type: "action", label: "话题管理", section: "relation", order: 72,
              operations: { options: { supported: true, allowed: true, cmd: "/topic", args: { metadataOnly: true } } } });
          }
        } else response = { ...header, data: await this.execute(req, aid, ownerAid, target, authorized) };
      }
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const known = error instanceof MenuError || error instanceof AbilityApprovalMenuError || error instanceof AunThreadError
        || error instanceof Error && typeof code === "string" && /^(?:CONTACT|FRIEND)_[A-Z][A-Z0-9_]{0,63}$/.test(code);
      response = { ...header, error: known ? { code, message: (error as Error).message }
        : { code: "INTERNAL_ERROR", message: "菜单处理失败，请稍后重试" } };
    }
    response.processing_ms ??= Date.now() - started;
    const outcome = { ...fields, processing_ms: response.processing_ms, code: object(response.error) ? response.error.code : "OK" };
    this.port.log("AUN 菜单请求已处理", outcome);
    // 旧手机 SDK 不消费短时游标及设备定向回复；只根据已认证头判断版本。
    const modern = volatileReply(raw.protected_headers?.sdk_version);
    const device = typeof raw.sender_device_id === "string" && raw.sender_device_id.length <= 256
      && !/[\u0000-\u001f\u007f]/.test(raw.sender_device_id) ? raw.sender_device_id.trim() : "";
    if (modern && raw.sender_device_id !== undefined && !device) {
      this.port.log("AUN 菜单响应发送失败", { ...outcome, code: "INVALID_MENU_REPLY_DEVICE" });
      return true;
    }
    try {
      await this.port.send(aid, { to: peer, payload: response, encrypt: true, message_class: "control",
        ...(modern ? { ttl: 60, ...(device ? { to_device_id: device } : {}) } : {}) });
      this.port.log("AUN 菜单响应已发送", outcome);
    } catch (error) {
      this.port.log("AUN 菜单响应发送失败", { ...outcome, code: "SEND_FAILED" });
      throw error;
    }
    return true;
  }

  private async execute(req: Record<string, any>, aid: string, ownerAid: string, target: string, authorized: () => boolean, operationKey = ""): Promise<unknown> {
    if (req.type === "menu.list") {
      if (req.args?.view !== undefined) throw new MenuError("NOT_SUPPORTED", "当前不支持此菜单目录视图");
      return [{ group: "权限管理", commands: [
        { cmd: "/agent", label: "身份归属", desc: "读取当前身份及已确认的 Owner" },
        { cmd: "/baseagent", label: "关联 Agent", desc: "读取当前关联的本地 Agent" },
        { cmd: "/connect", label: "通信准入", desc: "读取及更新联系人准入策略" },
        ...(this.port.thread ? [{ cmd: "/topic", label: "话题管理", desc: "查看话题、摘要及管理状态" }] : []),
        ...(this.port.ability ? [{ cmd: "/ability", label: "能力审批", desc: "查询调用申请、批准、拒绝及管理持续授权" }] : []),
        ...(this.port.agentmd ? [{ cmd: "/aid", label: "能力介绍与名片", desc: "读取及发布当前身份的能力介绍" }] : []),
        ...(this.port.runtime ? [
          { cmd: "/model", label: "模型", desc: "读取当前关联 Agent 的模型信息" },
          { cmd: "/effort", label: "推理强度", desc: "读取当前关联 Agent 的推理强度" },
          { cmd: "/chatmode", label: "对话模式", desc: "读取当前私聊对话模式" },
        ] : []),
      ] }];
    }
    const name = req.name ?? (typeof req.cmd === "string" ? req.cmd.replace(/^\//, "") : undefined);
    if (req.name !== undefined && req.cmd !== undefined && req.cmd !== `/${req.name}`) throw new MenuError("INVALID_ARGUMENT", "菜单名称与命令不一致");
    if (this.port.thread && ["topic", "cli"].includes(name)) return this.port.thread(aid, ownerAid, req, operationKey, authorized);
    if (name === "ability" && this.port.ability) return this.port.ability(aid, ownerAid, req, authorized);
    const baseagent = this.port.baseagent(aid);
    if (name === "slash-commands" && baseagent === "codex") {
      const args = req.args ?? {}, level = args.level ?? "common";
      if (req.type !== "menu.query" || args.view !== "commands" || !["common", "normal", "all"].includes(level)
        || Object.keys(args).some(key => !["view", "level"].includes(key))) throw new MenuError("INVALID_ARGUMENT", "命令清单需要 view=commands，level 可为 common、normal 或 all");
      if (req.thread_id !== undefined && this.port.thread) await this.port.thread(aid, ownerAid,
        { type: "menu.query", name: "topic", args: { target: req.thread_id } }, operationKey, authorized);
      const commands = [
        { command: "/stop", aliases: ["/cancel"], description: "停止当前话题任务和待发消息，保留终端与历史", common: true },
        { command: "/status", description: "查看当前话题的运行状态、终端和工作目录", common: true },
        { command: "/hs", aliases: ["/history", "/resume"], args: "[1–100] [更早页游标]", description: "读取当前话题历史；/resume 为历史别名", common: true },
        { command: "/goal", args: "[目标|edit <目标>|pause|resume|complete|clear]", description: "查询或管理当前话题原生目标", common: true },
        { command: "/pause", description: "暂停当前目标的后续执行；中断当前任务请用 /stop", common: true },
        { command: "/exit", args: "[force]", description: "退出终端并保留历史；force 可中断当前任务", common: false },
        { command: "/thread", args: "<子命令>", description: "管理话题、标题、状态及历史", common: false },
        { command: "/help", args: "[session|history|goal|all]", description: "查看命令帮助", common: false },
      ].filter(item => level === "all" || (level === "common" ? item.common : !item.common))
        .map(item => ({ ...item, category: "会话管理", roles: ["owner"] }));
      return { commands, categories: ["常用", "会话管理"] };
    }
    if (baseagent === "codex" && this.port.runtimeUpdate
      && (req.type === "menu.action" && name === "agent" && req.action === "update"
        || req.type === "menu.update" && ["model", "effort"].includes(name))) {
      return this.port.runtimeUpdate(aid, ownerAid, req, authorized);
    }
    const codexBatch = baseagent === "codex" && name === "menu" && req.type === "menu.query" && req.args?.view === "queries";
    if (this.port.runtime && (codexBatch || ["agent", "model", "effort", "chatmode", "role"].includes(name))) {
      if (req.args?.aid !== undefined && req.args.aid !== aid) throw new MenuError("NOT_ALLOWED", "只能查询当前身份");
      const options = req.type === "menu.options" && ["model", "effort"].includes(name) && baseagent === "codex";
      if (req.type === "menu.options" && ["model", "effort", "chatmode"].includes(name) && !options) return [];
      if (req.type !== "menu.query" && !options) throw new MenuError("NOT_SUPPORTED", "运行信息仅支持读取，请在关联客户端修改设置");
      if (!baseagent) throw new MenuError("AGENT_UNAVAILABLE", "关联 Agent 不可用");
      const snapshot = await this.port.runtime(aid, options || baseagent === "codex" && name === "model" && ["page", "catalog"].includes(req.args?.view),
        baseagent === "codex" && name === "model" && req.args?.view === "catalog" ? req.args.providerId : undefined);
      if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "读取期间身份归属或关联发生变化");
      try { return codexBatch ? codexRuntimeMenuBatch(req.args, aid, ownerAid, snapshot) : runtimeMenuQuery(name, req.args ?? {}, aid, ownerAid, baseagent, snapshot, options); }
      catch (error) { throw new MenuError((error as { code?: string }).code ?? "INTERNAL_ERROR", "运行信息请求参数不受支持"); }
    }
    if (req.type === "menu.query" && (name === "baseagent" || name === "agent")) {
      if (req.args?.aid !== undefined && req.args.aid !== aid) throw new MenuError("NOT_ALLOWED", "只能查询当前身份");
      if (name === "agent" && req.args?.aid !== aid) throw new MenuError("INVALID_ARGUMENT", "agent 菜单需要当前 aid");
      if (!baseagent || this.port.target(aid) !== target) throw new MenuError("AGENT_UNAVAILABLE", "当前 Agent 关联不可用");
      if (name === "baseagent") return { baseagent, scope: "agent", override: null, source: "agent" };
      const config = { owner: ownerAid, owners: [ownerAid], active_baseagent: baseagent };
      return { aid, config, safeConfig: config };
    }
    if ((req.name !== "connect" && req.cmd !== "/connect") || req.name !== undefined && req.name !== "connect"
      || req.cmd !== undefined && req.cmd !== "/connect") throw new MenuError("NOT_SUPPORTED", "当前仅支持 connect/access 菜单");
    if (req.args?.self !== aid) throw new MenuError("INVALID_ARGUMENT", "connect 菜单需要当前 self AID");
    if (req.type === "menu.action" && contactActions.includes(req.args?.action)) {
      if (!this.port.contactAction) throw new MenuError("CONTACT_OWNER_SYNC_REQUIRED", "当前服务尚不支持 Owner 联系人策略同步");
      return this.port.contactAction(aid, ownerAid, req, authorized);
    }
    if (req.type === "menu.query" && req.args?.view === "contact") {
      if (!this.port.contactQuery) throw new MenuError("NOT_SUPPORTED", "当前服务尚不支持 Owner 联系人策略回读");
      return this.port.contactQuery(aid, ownerAid, req, authorized);
    }
    if (req.type === "menu.query" && req.args?.view === "access") {
      const snapshot = this.snapshot(aid, ownerAid);
      return { $schema_version: 1, self: aid, view: "access", policy: snapshot.policy, accessRevision: snapshot.accessRevision };
    }
    if (req.type !== "menu.update") throw new MenuError("NOT_SUPPORTED", "当前不支持此菜单操作");
    const resource = req.args?.resource as Resource;
    if (!resources.includes(resource)) throw new MenuError("NOT_SUPPORTED", "不支持此访问策略资源");
    if (typeof req.value !== "string" || typeof req.args?.expectedAccessRevision !== "string" || !req.args.expectedAccessRevision) throw new MenuError("INVALID_ARGUMENT", "需要 JSON 字符串和访问策略版本");
    let value: unknown;
    try { value = JSON.parse(req.value); } catch { throw new MenuError("INVALID_ARGUMENT", "访问策略值必须是有效 JSON 字符串"); }
    if (!resourceValid(resource, value)) throw new MenuError("INVALID_ARGUMENT", "访问策略值的类型或范围无效");
    const guard = async () => {
      if (!authorized() || this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid
        || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "菜单授权、Owner 或 Agent 关联已变化");
    };
    if (resource === "allowedAids" || resource === "deniedAids") {
      const current = this.snapshot(aid, ownerAid), peers = value as string[];
      if (current.accessRevision !== req.args.expectedAccessRevision) throw new MenuError("CONFLICT", "访问策略已变更，请重新读取后操作");
      const added = peers.filter(peer => !current.policy[resource].includes(peer));
      const removed = current.policy[resource].filter(peer => !peers.includes(peer));
      if (resource === "allowedAids" && added.some(peer => current.removedAids.includes(peer) || current.policy.deniedAids.includes(peer))) throw new MenuError("CONFLICT", "联系人仍被删除或屏蔽，请通过当前代次的新申请恢复好友");
      const transitions = resource === "deniedAids" ? [...added, ...removed] : removed;
      if (transitions.length > 1 || transitions.length && resource === "allowedAids" && added.length) throw new MenuError("NOT_SUPPORTED", "请到联系人页逐个删除、拉黑或解除；本次未修改名单");
      if (transitions.length) {
        const peer = transitions[0], action = resource === "allowedAids" ? "remove" : added.length ? "block" : "unblock";
        if (peer === ownerAid && action !== "unblock") throw new MenuError("NOT_ALLOWED", "真实 Owner 不能删除或拉黑");
        if (!this.port.contactChange) throw new MenuError("CONTACT_OWNER_SYNC_REQUIRED", "联系人修改需要真实 Owner 的策略同步，请到联系人页操作");
        await guard();
        const updated = await this.port.contactChange(aid, peer, ownerAid, target, action, current.accessRevision, guard);
        await guard();
        return { $schema_version: 1, self: aid, resource, policy: this.snapshot(aid, ownerAid).policy,
          accessRevision: updated.accessRevision, changed: true };
      }
    }
    return this.mutate(async () => {
      await guard();
      const current = this.snapshot(aid, ownerAid);
      if (current.accessRevision !== req.args.expectedAccessRevision) throw new MenuError("CONFLICT", "访问策略已变更，请重新读取后操作");
      const changed = resource === "requestLimit"
        ? current.policy.requestLimit.maxTimes !== (value as AccessPolicy["requestLimit"]).maxTimes
          || current.policy.requestLimit.coolDown !== (value as AccessPolicy["requestLimit"]).coolDown
        : JSON.stringify(current.policy[resource]) !== JSON.stringify(value);
      const saved = this.records[aid];
      if (!changed && saved?.ownerAid === ownerAid) return { $schema_version: 1, self: aid, resource, policy: current.policy, accessRevision: current.accessRevision, changed };
      if (resource === "allowedAids" && (value as string[]).some(peer => current.removedAids.includes(peer) || current.policy.deniedAids.includes(peer))) throw new MenuError("CONFLICT", "联系人已删除或屏蔽，请通过新申请恢复好友");
      const next: AccessRecord = { ownerAid, removedAids: current.removedAids, contactGeneration: current.contactGeneration, contactRestrictions: current.contactRestrictions,
        policy: { ...current.policy, [resource]: value }, accessRevision: randomUUID() };
      const records = { ...this.records, [aid]: next };
      await this.save(aid, ownerAid, target, records, this.requests, guard);
      return { $schema_version: 1, self: aid, resource, policy: next.policy, accessRevision: next.accessRevision, changed };
    });
  }

  async allowsChat(aid: string, peer: string, preserveOwnershipError = false): Promise<boolean> {
    const saved = this.records[aid];
    if (!saved) return allowedFrom(peer, this.port.allowFrom());
    const target = this.port.target(aid);
    try {
      const ownerAid = await this.port.owner(aid);
      if (saved.ownerAid !== ownerAid || !allowedFrom(peer, this.port.allowFrom())
        || this.contactRestrictions(aid, ownerAid, peer).length || this.snapshot(aid, ownerAid).removedAids.includes(peer)) return false;
      let directory: Record<string, any> | undefined;
      try { directory = await this.port.directory(aid, ownerAid); }
      catch { /* 名录不可读时，仍尊重 Owner 已保存的显式允许名单。 */ }
      if (directory?.blocked_aids.some((entry: Record<string, unknown>) => entry.target_type === "aid" && entry.target_id === peer)) return false;
      const internal = (saved.policy.allowInternalContacts || saved.policy.allowAllContacts)
        && !!ownerAid && await this.port.internalPeerOwner?.(aid, peer) === ownerAid;
      if (this.records[aid] !== saved || this.port.target(aid) !== target) return false;
      if (await this.port.owner(aid) !== ownerAid || this.records[aid] !== saved || this.port.target(aid) !== target) return false;
      if (internal) return true;
      if (!directory) return saved.legacyOpen === true || peer === ownerAid || saved.policy.allowedAids.includes(peer);
      if (peer === ownerAid || peer === directory.personal_assistant?.aid) return true;
      if (saved.policy.allowAllContacts || saved.policy.allowedAids.includes(peer)) return true;
      const contact = directory.entries.find((entry: Record<string, unknown>) => entry.aid === peer);
      return Boolean(contact && (contact.owner_aid === ownerAid ? saved.policy.allowInternalContacts : saved.policy.allowExternalContacts));
    } catch (error) {
      if (preserveOwnershipError && error instanceof AunFsError && error.code === "OWNERSHIP_UNAVAILABLE") throw error;
      return false;
    }
  }
}

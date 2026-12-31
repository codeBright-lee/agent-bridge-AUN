import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AID_PATTERN } from "../../aid-pattern";
import type { FriendBinding, Invite, InviteResult } from "./friends";

const retention = 3 * 86400000;
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,512}$/.test(value);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export interface AutoRejectionGroup {
  id: string; aid: string; from: string; messageId: string; receivedAt: number; invite: Invite;
  contactGeneration: number; policyGeneration: number; policySource: string;
  ownerAid?: string; association?: string;
  binding?: FriendBinding; transferKeys: string[];
  state: "waiting_policy" | "waiting" | "sent" | "expired" | "invalidated";
  decision?: InviteResult; error?: string;
}
interface AutoFile { schemaVersion: 1; aid: string; groups: AutoRejectionGroup[]; }
export class AutoRejectionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function validGroup(value: unknown, aid: string): value is AutoRejectionGroup {
  if (!object(value) || value.aid !== aid || !validId(value.id) || !AID_PATTERN.test(value.from) || !validId(value.messageId)
    || !Number.isSafeInteger(value.receivedAt) || value.receivedAt <= 0 || !object(value.invite)
    || !Array.isArray(value.transferKeys) || value.transferKeys.some((key: unknown) => !validId(key))
    || !Number.isSafeInteger(value.contactGeneration) || value.contactGeneration < 0
    || !Number.isSafeInteger(value.policyGeneration) || value.policyGeneration < 0 || typeof value.policySource !== "string"
    || value.ownerAid !== undefined && (typeof value.ownerAid !== "string" || !AID_PATTERN.test(value.ownerAid))
    || value.association !== undefined && (typeof value.association !== "string" || !value.association)
    || !["waiting_policy", "waiting", "sent", "expired", "invalidated"].includes(value.state)) return false;
  const invite = value.invite;
  if (invite.type !== "friend.invite.v1" || invite.schema_version !== 1 || !validId(invite.invite_id)
    || !AID_PATTERN.test(invite.applicant_aid) || invite.target_aid !== aid || invite.applicant_aid === aid
    || typeof invite.introduction !== "string" || !invite.introduction.trim() || invite.introduction.includes("\0")
    || !Number.isSafeInteger(invite.created_at_ms) || invite.created_at_ms <= 0 || invite.expires_at_ms !== invite.created_at_ms + retention) return false;
  if (invite.qr_proof !== undefined && (!object(invite.qr_proof) || invite.qr_proof.version !== 1 || typeof invite.qr_proof.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(invite.qr_proof.token))) return false;
  if (value.binding && (!object(value.binding) || value.binding.aid !== aid || !AID_PATTERN.test(value.binding.ownerAid)
    || !Number.isSafeInteger(value.binding.relationVersion) || value.binding.relationVersion < 1
    || typeof value.binding.pluginId !== "string" || !value.binding.pluginId || typeof value.binding.association !== "string" || !value.binding.association
    || typeof value.binding.canApprove !== "boolean")) return false;
  if (value.state === "sent" && !value.decision) return false;
  if (value.decision) {
    const result = value.decision;
    if (!object(result) || result.type !== "friend.invite.result.v1" || result.schema_version !== 1 || !value.binding
      || result.invite_id !== invite.invite_id || result.applicant_aid !== invite.applicant_aid || result.target_aid !== aid
      || result.responder_aid !== value.binding.ownerAid || result.relation_version !== value.binding.relationVersion
      || !["rejected", "expired"].includes(result.status) || !validId(result.decision_id)
      || !Number.isSafeInteger(result.decided_at_ms) || result.decided_at_ms < invite.created_at_ms - 60_000
      || result.status === "rejected" && result.decided_at_ms >= invite.expires_at_ms
      || result.status === "expired" && result.decided_at_ms < invite.expires_at_ms) return false;
  }
  return true;
}

/** 每个受管 AID 独立限额，旧申请迁移快照与新收件额度分开保存。 */
export class FriendAutoRejections {
  private readonly files = new Map<string, AutoFile>();
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private readonly root: string) {}
  private key(aid: string, backlog: boolean): string { return `${backlog ? "backlog" : "inbox"}:${aid}`; }
  private path(aid: string, backlog: boolean): string { return join(this.root, backlog ? "friend-auto-rejection-backlogs" : "friend-auto-rejections", `${hash(aid)}.json`); }
  private serial<T>(run: () => Promise<T>): Promise<T> { const task = this.writes.then(run); this.writes = task.catch(() => undefined); return task; }
  async load(aids: string[]): Promise<void> {
    this.files.clear();
    for (const aid of new Set(aids)) for (const backlog of [false, true]) {
      let raw: string;
      try { raw = await readFile(this.path(aid, backlog), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      const limit = backlog ? 32 * 1024 * 1024 : 2 * 1024 * 1024;
      if (Buffer.byteLength(raw) > limit) throw new AutoRejectionError("FRIEND_AUTO_STORE_INVALID", "自动拒绝账本超过允许大小");
      let parsed: unknown; try { parsed = JSON.parse(raw); } catch { throw new AutoRejectionError("FRIEND_AUTO_STORE_INVALID", "自动拒绝账本不是有效 JSON"); }
      if (!object(parsed) || parsed.schemaVersion !== 1 || parsed.aid !== aid || !Array.isArray(parsed.groups)
        || parsed.groups.length > (backlog ? 2048 : 256) || new Set(parsed.groups.map((row: any) => row?.id)).size !== parsed.groups.length
        || parsed.groups.some((row: unknown) => !validGroup(row, aid))) throw new AutoRejectionError("FRIEND_AUTO_STORE_INVALID", "自动拒绝账本记录或引用无效");
      this.files.set(this.key(aid, backlog), parsed as unknown as AutoFile);
    }
  }
  groups(aid?: string): Array<{ group: AutoRejectionGroup; backlog: boolean }> {
    const rows: Array<{ group: AutoRejectionGroup; backlog: boolean }> = [];
    for (const [key, file] of this.files) if (!aid || file.aid === aid) for (const group of file.groups) rows.push({ group: structuredClone(group), backlog: key.startsWith("backlog:") });
    return rows;
  }
  find(aid: string, id: string): AutoRejectionGroup | undefined { return this.groups(aid).find(row => row.group.id === id)?.group; }
  private clean(file: AutoFile): AutoFile { return { ...file, groups: file.groups.filter(row => row.invite.expires_at_ms + retention > Date.now()) }; }
  private check(file: AutoFile, backlog: boolean): void {
    if (file.groups.length > (backlog ? 2048 : 256) || Buffer.byteLength(JSON.stringify(file)) + 1 > (backlog ? 32 : 2) * 1024 * 1024) {
      throw new AutoRejectionError("FRIEND_AUTO_CAPACITY", backlog ? "该身份旧申请迁移快照已达上限，请等待原任务结束" : "该身份自动拒绝队列已满，请稍后重试原消息");
    }
  }
  async preflight(aid: string, rows: AutoRejectionGroup[], backlog: boolean): Promise<void> {
    this.proposed(aid, rows, backlog);
  }
  private proposed(aid: string, rows: AutoRejectionGroup[], backlog: boolean): Array<{ next: AutoFile; backlog: boolean }> {
    const primary = this.clean(structuredClone(this.files.get(this.key(aid, backlog)) ?? { schemaVersion: 1 as const, aid, groups: [] }));
    const other = this.clean(structuredClone(this.files.get(this.key(aid, !backlog)) ?? { schemaVersion: 1 as const, aid, groups: [] }));
    for (const row of rows) this.merge(other.groups.some(item => item.id === row.id) ? other : primary, [row]);
    this.check(primary, backlog); this.check(other, !backlog);
    return [{ next: primary, backlog }, { next: other, backlog: !backlog }];
  }
  private merge(next: AutoFile, rows: AutoRejectionGroup[]): void {
    for (const row of rows) {
      if (!validGroup(row, next.aid)) throw new AutoRejectionError("FRIEND_AUTO_INVALID", "自动拒绝的原邀请或来源无效");
      const old = next.groups.find(item => item.id === row.id);
      if (old) {
        if (JSON.stringify(old.invite) !== JSON.stringify(row.invite)) throw new AutoRejectionError("FRIEND_CONFLICT", "相同自动拒绝邀请内容发生冲突");
        old.transferKeys = [...new Set([...old.transferKeys, ...row.transferKeys])];
      } else next.groups.push(structuredClone(row));
    }
  }
  async put(aid: string, rows: AutoRejectionGroup[], backlog = false): Promise<void> {
    await this.serial(async () => {
      for (const item of this.proposed(aid, rows, backlog)) {
        const current = this.files.get(this.key(aid, item.backlog));
        if ((!current && !item.next.groups.length) || current && JSON.stringify(current) === JSON.stringify(item.next)) continue;
        await this.save(item.next, item.backlog);
      }
    });
  }
  async update(aid: string, id: string, backlog: boolean, change: (row: AutoRejectionGroup) => void): Promise<void> {
    await this.serial(async () => {
      const current = this.files.get(this.key(aid, backlog)); if (!current) return;
      const next = structuredClone(current), row = next.groups.find(item => item.id === id); if (!row) return;
      change(row); if (!validGroup(row, aid)) throw new AutoRejectionError("FRIEND_AUTO_INVALID", "自动拒绝决定与原邀请不匹配"); await this.save(next, backlog);
    });
  }
  async prune(): Promise<void> {
    await this.serial(async () => { for (const [key, file] of this.files) { const next = this.clean(file); if (next.groups.length !== file.groups.length) await this.save(next, key.startsWith("backlog:")); } });
  }
  private async save(file: AutoFile, backlog: boolean): Promise<void> {
    this.check(file, backlog);
    const directory = join(this.root, backlog ? "friend-auto-rejection-backlogs" : "friend-auto-rejections"); await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = this.path(file.aid, backlog), temporary = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, `${JSON.stringify(file)}\n`, { flag: "wx", mode: 0o600 }); await rename(temporary, path); this.files.set(this.key(file.aid, backlog), file); }
    finally { await rm(temporary, { force: true }); }
    if (!file.groups.length) { await rm(path, { force: true }); this.files.delete(this.key(file.aid, backlog)); }
  }
}

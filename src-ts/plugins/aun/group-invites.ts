import { AID_PATTERN } from "../../aid-pattern";

type GroupInviteClient = {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  group?: { acceptInvite?(params: Record<string, unknown>): Promise<unknown> };
};

export interface AunGroupInvitesOptions {
  aid: string;
  client: GroupInviteClient;
  current(): boolean;
  normalizeGroupAid(raw: unknown): string;
  log(message: string, fields: Record<string, unknown>): void;
}

type Invitation = { groupAid: string; ids: string[] };
const pageSize = 200;
const retryDelays = [100, 500];
const acceptedStatuses = new Set(["accepted", "joined", "success"]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function listPage(value: unknown): { items: unknown[]; meta: Record<string, unknown> } {
  if (Array.isArray(value)) return { items: value, meta: {} };
  const root = object(value);
  if (!root || root.ok === false || root.error) throw new Error("AUN 群列表查询失败或响应格式无效");
  const data = object(root.data);
  if (data?.ok === false || data?.error) throw new Error("AUN 群列表查询失败");
  const items = [root.items, root.invites, data?.items].find(Array.isArray);
  if (!items) throw new Error("AUN 群列表响应缺少数组");
  return { items, meta: { ...root, ...data } };
}

export class AunGroupInvites {
  private refreshPromise?: Promise<void>;
  private refreshRequested = false;
  private closed = false;
  private readonly retryTimers = new Map<ReturnType<typeof setTimeout>, (retry: boolean) => void>();
  private readonly acceptedInviteIds = new Set<string>();

  constructor(private readonly options: AunGroupInvitesOptions) {}

  refresh(): Promise<void> {
    if (!this.current()) return Promise.resolve();
    if (this.refreshPromise) {
      this.refreshRequested = true;
      return this.refreshPromise;
    }
    this.refreshRequested = false;
    const refresh = this.refreshLoop();
    this.refreshPromise = refresh;
    void refresh.finally(() => { if (this.refreshPromise === refresh) this.refreshPromise = undefined; }).catch(() => undefined);
    return refresh;
  }

  private async refreshLoop(): Promise<void> {
    let firstError: unknown;
    do {
      this.refreshRequested = false;
      try { await this.refreshInvites(); }
      catch (error) { firstError ??= error; }
    } while (this.refreshRequested && this.current());
    if (firstError) throw firstError;
  }

  close(): void {
    this.closed = true;
    for (const [timer, finish] of this.retryTimers) { clearTimeout(timer); finish(false); }
    this.retryTimers.clear();
  }

  private current(): boolean { return !this.closed && this.options.current(); }

  private groupAid(raw: unknown): string | undefined {
    const row = object(raw);
    if (!row) return;
    try {
      const ids = [row.group_aid, row.group_id].filter(value => value !== undefined).map(value => this.options.normalizeGroupAid(value));
      if (ids.length && ids.every(id => id === ids[0]) && AID_PATTERN.test(ids[0])) return ids[0];
    } catch { return; }
  }

  private invitations(rows: unknown[]): Invitation[] {
    const groups = new Map<string, Set<string>>();
    for (const raw of rows) {
      const row = object(raw), groupAid = this.groupAid(raw);
      if (!row || !groupAid || row.invitee_aid !== this.options.aid) continue;
      if (row.status !== undefined && row.status !== "pending") continue;
      // 先校验业务字段，再兼容旧字段；任一字段过期均拒绝，0 表示永不过期。
      if ([row.expires_at, row.expires_at_ms].some(expiresAt => expiresAt !== undefined
        && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt < 0 || expiresAt > 0 && expiresAt <= Date.now()))) continue;
      const values = [...(Array.isArray(row.invite_ids) ? row.invite_ids : []), row.invite_id];
      const ids = groups.get(groupAid) ?? new Set<string>();
      for (const id of values) {
        if (typeof id === "string" && id.trim() === id && id.length > 0 && !id.includes("\0") && !this.acceptedInviteIds.has(id)) ids.add(id);
      }
      if (ids.size) groups.set(groupAid, ids);
    }
    return [...groups].map(([groupAid, ids]) => ({ groupAid, ids: [...ids] }));
  }

  private async refreshInvites(): Promise<void> {
    const invites = this.invitations(await this.list("group.list_my_invites"));
    const errors: unknown[] = [];
    for (const invite of invites) {
      if (!this.current()) return;
      try { await this.accept(invite); }
      catch (error) {
        this.options.log("AUN 群邀请自动接受失败", { aid: this.options.aid, groupAid: invite.groupAid, inviteId: invite.ids[0], stage: "接受群邀请" });
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "AUN 群邀请自动接受失败");
  }

  private async list(method: string): Promise<unknown[]> {
    const items: unknown[] = [], seen = new Set<string>();
    let params: Record<string, unknown> = { page: 1, size: pageSize };
    // 页数封顶防止服务端忽略分页且不断返回满页。
    for (let page = 0; page < 1000; page++) {
      if (!this.current()) return [];
      const key = JSON.stringify(params);
      if (seen.has(key)) throw new Error("AUN 群列表游标重复");
      seen.add(key);
      const response = await this.options.client.call(method, params);
      if (!this.current()) return [];
      const { items: rows, meta } = listPage(response);
      items.push(...rows);
      const cursor = meta.next_cursor ?? meta.nextCursor ?? meta.cursor;
      const hasMore = meta.has_more ?? meta.hasMore;
      if (hasMore === false) return items;
      if (cursor !== undefined && cursor !== null) {
        if (cursor === "") return items;
        if (typeof cursor !== "string" && typeof cursor !== "number") throw new Error("AUN 群列表游标无效");
        params = { cursor, size: pageSize };
        continue;
      }
      const responsePage = Number(meta.page ?? params.page ?? page + 1), size = Number(meta.size ?? pageSize);
      const total = typeof meta.total === "number" ? meta.total : undefined;
      const more = hasMore === true || (total !== undefined ? responsePage * size < total : rows.length >= size);
      if (!more) return items;
      if (!Number.isSafeInteger(responsePage) || responsePage < 1 || !Number.isSafeInteger(size) || size < 1 || rows.length === 0) throw new Error("AUN 群列表分页未前进");
      params = { page: responsePage + 1, size: pageSize };
    }
    throw new Error("AUN 群列表分页超过安全上限");
  }

  private async joined(groupAid: string): Promise<boolean> {
    return (await this.list("group.list_my")).some(row => this.groupAid(row) === groupAid);
  }

  private async accept(invitation: Invitation): Promise<void> {
    let inviteId = invitation.ids[0], lastError: unknown, confirmationUnknown = false;
    const complete = (stage: string) => {
      for (const id of invitation.ids) this.acceptedInviteIds.add(id);
      this.options.log("AUN 群邀请已自动接受", { aid: this.options.aid, groupAid: invitation.groupAid, inviteId, stage });
    };
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      if (!this.current()) return;
      if (attempt > 0) {
        if (!await this.delay(retryDelays[attempt - 1])) return;
        if (confirmationUnknown) {
          try {
            if (await this.joined(invitation.groupAid)) { complete("回读确认已入群"); return; }
            confirmationUnknown = false;
          } catch (error) { lastError = error; continue; }
        }
        const pending = this.invitations(await this.list("group.list_my_invites")).find(row => row.groupAid === invitation.groupAid);
        if (!this.current()) return;
        if (!pending) break;
        invitation = pending;
        inviteId = pending.ids[0];
      }
      if (!this.current()) return;
      try {
        const accept = this.options.client.group?.acceptInvite;
        const result = accept
          ? await accept.call(this.options.client.group, { invite_id: inviteId })
          : await this.options.client.call("group.accept_invite", { invite_id: inviteId });
        if (!this.current()) return;
        if (acceptedStatuses.has(String(object(result)?.status))) { complete("接受响应已确认"); return; }
        lastError = new Error("AUN 群邀请接受响应未确认");
      } catch (error) { lastError = error; }
      if (!this.current()) return;
      try {
        if (await this.joined(invitation.groupAid)) { complete("回读确认已入群"); return; }
      } catch (error) { confirmationUnknown = true; lastError = error; }
    }
    if (this.current()) throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private delay(ms: number): Promise<boolean> {
    if (!this.current()) return Promise.resolve(false);
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.retryTimers.delete(timer); resolve(this.current()); }, ms);
      this.retryTimers.set(timer, resolve);
    });
  }
}

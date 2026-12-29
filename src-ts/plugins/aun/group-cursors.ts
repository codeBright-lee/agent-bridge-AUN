import { AID_PATTERN } from "../../aid-pattern";
import type { NormalizeGroupAid } from "./group-messages";

type GroupCursorOptions = {
  client: { call(method: string, params: Record<string, unknown>): Promise<unknown> };
  aid: string;
  normalizeGroupAid: NormalizeGroupAid;
  current(): boolean;
  log(message: string, fields: Record<string, unknown>): void;
};

const joinActions = new Set(["member_added", "joined", "join_approved", "invite_code_used"]);
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export class AunGroupCursors {
  private closed = false;
  private scan?: Promise<void>;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly initialized = new Set<string>();

  constructor(private readonly options: GroupCursorOptions) {}

  close(): void { this.closed = true; }

  refresh(): Promise<void> {
    if (!this.current()) return Promise.resolve();
    return this.scan ??= this.refreshGroups().finally(() => { this.scan = undefined; });
  }

  onGroupChanged(value: unknown): Promise<void> | undefined {
    const event = asRecord(value);
    if (!event || !this.current()) return;
    const action = event.action;
    const joined = event.joined_aid ?? event.member_aid ?? event.aid;
    if (typeof action !== "string" || !joinActions.has(action) ||
      !(joined === this.options.aid || !joined && (action === "joined" || action === "invite_code_used") && event.actor_aid === this.options.aid)) return;
    // 原始事件仅用于唤起查询，群服务用当前身份和设备验证成员资格。
    const groupAid = this.groupAid(event);
    if (groupAid) return this.initialize(groupAid);
  }

  private current(): boolean { return !this.closed && this.options.current(); }

  private groupAid(row: Record<string, unknown>): string | undefined {
    const raw = row.group_aid ?? row.group_id;
    if (typeof raw !== "string" || !AID_PATTERN.test(raw)) return;
    const aid = this.options.normalizeGroupAid(raw);
    if (AID_PATTERN.test(aid)) return aid;
  }

  private async refreshGroups(): Promise<void> {
    const seen = new Set<string>();
    let cursor = "";
    do {
      if (!this.current()) return;
      seen.add(cursor);
      const page = asRecord(await this.options.client.call("group.list_my", { size: 200, cursor }));
      if (!this.current()) return;
      if (!Array.isArray(page?.items)) throw new Error("AUN 群目录响应无效");
      for (const value of page.items) {
        if (!this.current()) return;
        const row = asRecord(value);
        if (!row || row.status !== undefined && row.status !== "active") continue;
        const groupAid = this.groupAid(row);
        if (groupAid && !this.initialized.has(groupAid)) await this.initialize(groupAid);
      }
      if (page.has_more !== true) return;
      if (typeof page.next_cursor !== "string" || !page.next_cursor || seen.has(page.next_cursor)) throw new Error("AUN 群目录游标未前进");
      cursor = page.next_cursor;
    } while (this.current());
  }

  private initialize(groupAid: string): Promise<void> {
    const pending = this.pending.get(groupAid);
    if (pending) return pending;
    const work = this.readCursor(groupAid).finally(() => { this.pending.delete(groupAid); });
    this.pending.set(groupAid, work);
    return work;
  }

  private async readCursor(groupAid: string): Promise<void> {
    const fields = { aid: this.options.aid, groupAid, stage: "建立群收件游标" };
    try {
      // 首次调用会保存当前设备的可见下界。沿用 SDK 的设备和 slot，不读正文也不推进已有游标。
      const response = asRecord(await this.options.client.call("group.get_cursor", { group_id: groupAid }));
      if (!this.current()) return;
      const joinSeq = asRecord(response?.msg_cursor)?.join_seq;
      if (!Number.isSafeInteger(joinSeq)) throw new Error("AUN 群收件游标未确认");
      this.initialized.add(groupAid);
      this.options.log("AUN 群收件游标已确认", { ...fields, joinSeq });
    } catch {
      if (this.current()) this.options.log("AUN 群收件游标未确认", fields);
    }
  }
}

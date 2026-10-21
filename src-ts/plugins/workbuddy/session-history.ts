import { randomUUID } from "node:crypto";
import type { SessionHistoryPage, SessionHistoryProvider, SessionHistoryQuery, SessionHistoryReadPage, SessionHistoryReadQuery, SessionHistoryTurn, SessionHistoryUnsupported } from "../../session-history";
import type { WorkbuddyClient } from "./cdp-client";

export interface WorkbuddyHistorySnapshot {
  conversationId?: string;
  messages: Array<{ id?: string; role: string; text: string; complete: boolean }>;
  missingReasons: string[];
  unavailableReason?: string;
}
interface HistoryOptions {
  scope: string;
  supported(): boolean;
  client(): WorkbuddyClient | undefined;
  run<T>(work: () => Promise<T>): Promise<T | SessionHistoryUnsupported>;
}
interface HistorySnapshot {
  sessionId: string;
  turns: SessionHistoryTurn[];
  missingReasons: string[];
  readAt: string;
  offset: number;
  cursor?: string;
}
const unsupported = (reason: string): SessionHistoryUnsupported => ({ supported: false, reason });

export class WorkbuddySessionHistoryProvider implements SessionHistoryProvider {
  readonly scope: string;
  readonly limitation = "仅支持配置实例中当前已选任务的已加载完成正文；不枚举、切换任务，无法证明完整历史。";
  private listedSessionId?: string;
  private snapshot?: HistorySnapshot;

  constructor(private readonly options: HistoryOptions) { this.scope = options.scope; }
  get mode(): "current" | "unsupported" { return this.options.supported() ? "current" : "unsupported"; }

  async listSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage | SessionHistoryUnsupported> {
    const invalid = this.validateQuery(query, 50);
    if (invalid) return unsupported(invalid);
    if (query.cursor !== undefined) return unsupported("WorkBuddy 当前任务列表没有后续页");
    return this.options.run(async () => {
      this.listedSessionId = undefined;
      this.snapshot = undefined;
      const client = this.options.client()!;
      const state = await client.historyAvailability!();
      if (state.waiting) return unsupported("WorkBuddy 正在等待用户选择，暂不读取历史");
      const before = state.conversationId;
      const after = await client.conversationId!();
      if (!before || before !== after) return unsupported("WorkBuddy 当前任务身份不可核验或读取期间已切换");
      this.listedSessionId = before;
      return { supported: true, sessions: [{ id: before, title: "WorkBuddy 当前任务" }], complete: false, missingReasons: [this.limitation], readAt: new Date().toISOString() };
    });
  }

  async readSession(query: SessionHistoryReadQuery): Promise<SessionHistoryReadPage | SessionHistoryUnsupported> {
    const invalid = this.validateQuery(query, 100);
    if (invalid) return unsupported(invalid);
    if (!this.listedSessionId || query.sessionId !== this.listedSessionId) return unsupported("WorkBuddy 仅支持读取本实例刚列出的当前任务");
    return this.options.run(async () => {
      const client = this.options.client()!;
      const before = await client.conversationId!();
      if (!before || before !== query.sessionId) { this.snapshot = undefined; return unsupported("WorkBuddy 当前任务已切换，请重新列出任务"); }
      const current = await client.historyAvailability!();
      if (current.waiting) { this.snapshot = undefined; return unsupported("WorkBuddy 正在等待用户选择，暂不读取历史"); }
      if (current.conversationId !== before) { this.snapshot = undefined; return unsupported("WorkBuddy 读取前后任务身份发生变化"); }
      let state = this.snapshot;
      if (query.cursor !== undefined) {
        if (!state || state.sessionId !== before || !state.cursor || query.cursor !== state.cursor) return unsupported("WorkBuddy 历史游标无效或已过期");
      } else {
        this.snapshot = undefined;
        const raw = await client.readHistorySnapshot!();
        if (raw.unavailableReason) return unsupported(raw.unavailableReason);
        if (raw.conversationId !== before) return unsupported("WorkBuddy 正文与当前任务身份不一致");
        if (!Array.isArray(raw.messages) || !Array.isArray(raw.missingReasons) || raw.missingReasons.some(reason => typeof reason !== "string")) return unsupported("WorkBuddy 历史快照格式无效");
        const turns: SessionHistoryTurn[] = [];
        const missingReasons = [this.limitation, ...raw.missingReasons];
        const ids = new Set<string>();
        let characters = 0;
        for (const message of raw.messages) {
          if (!message || typeof message.id !== "string" || !message.id.trim() || typeof message.text !== "string" || (message.role !== "user" && message.role !== "assistant")) { missingReasons.push("部分消息缺少稳定 ID 或可核验角色，已排除。"); continue; }
          if (message.complete !== true) { missingReasons.push("当前任务存在未完成消息，已排除未完成正文。"); continue; }
          if (ids.has(message.id)) return unsupported("WorkBuddy 历史出现重复消息 ID，无法核验正文");
          ids.add(message.id);
          const text = message.text.trim();
          if (!text) continue;
          characters += text.length;
          if (characters > 60_000) return unsupported("WorkBuddy 历史正文超过 60000 字符，拒绝读取而不截断");
          turns.push({ id: message.id, role: message.role, text });
        }
        if (!turns.some(turn => turn.role === "user")) missingReasons.push("当前 DOM 没有可核验的用户消息，不能证明完整对话。");
        state = { sessionId: before, turns, missingReasons: [...new Set(missingReasons)], readAt: new Date().toISOString(), offset: 0 };
      }
      if (await client.conversationId!() !== before) { this.snapshot = undefined; return unsupported("WorkBuddy 读取前后任务身份发生变化"); }
      const turns = state!.turns.slice(state!.offset, state!.offset + query.limit);
      state!.offset += turns.length;
      state!.cursor = state!.offset < state!.turns.length ? randomUUID() : undefined;
      this.snapshot = state;
      return { supported: true, session: { id: before, title: "WorkBuddy 当前任务" }, turns, ...(state!.cursor ? { nextCursor: state!.cursor } : {}), complete: false, missingReasons: state!.missingReasons, readAt: state!.readAt };
    });
  }

  private validateQuery(query: SessionHistoryQuery, maximum: number): string | undefined {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > maximum) return `WorkBuddy 每页数量必须为 1–${maximum}`;
    if (query.cursor !== undefined && (typeof query.cursor !== "string" || !query.cursor.trim())) return "WorkBuddy 历史游标无效";
    return undefined;
  }
}

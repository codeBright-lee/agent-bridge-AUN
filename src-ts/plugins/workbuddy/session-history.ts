import { createHash, randomUUID } from "node:crypto";
import type { SessionHistoryActivationPage, SessionHistoryPage, SessionHistoryProvider, SessionHistoryQuery, SessionHistoryReadPage, SessionHistoryReadQuery, SessionHistoryTurn, SessionHistoryUnsupported } from "../../session-history";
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
  canActivate(): boolean;
  client(): WorkbuddyClient | undefined;
  bind(bindingId: string, conversationId: string): Promise<void>;
  run<T>(work: () => Promise<T>): Promise<T | SessionHistoryUnsupported>;
}
interface HistorySnapshot {
  sessionId: string;
  turns: SessionHistoryTurn[];
  missingReasons: string[];
  fingerprint: string;
  readAt: string;
  offset: number;
  cursor?: string;
}
const unsupported = (reason: string): SessionHistoryUnsupported => ({ supported: false, reason });
const snapshotFingerprint = (snapshot: { turns: SessionHistoryTurn[]; missingReasons: string[] }): string => createHash("sha256").update(JSON.stringify([snapshot.turns, snapshot.missingReasons])).digest("hex");

export class WorkbuddySessionHistoryProvider implements SessionHistoryProvider {
  readonly scope: string;
  readonly limitation = "仅列出桌面任务目录中当前可见的会话；正文只包含已加载完成内容，无法证明完整历史。";
  private readonly listedSessions = new Map<string, { id: string; title: string; updatedAt?: string }>();
  private snapshot?: HistorySnapshot;

  constructor(private readonly options: HistoryOptions) { this.scope = options.scope; }
  get mode(): "current" | "sidebar" | "unsupported" { return !this.options.supported() ? "unsupported" : this.options.canActivate() ? "sidebar" : "current"; }
  get activateSession(): SessionHistoryProvider["activateSession"] {
    return this.options.canActivate() ? query => this.activate(query) : undefined;
  }

  async listSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage | SessionHistoryUnsupported> {
    const invalid = this.validateQuery(query, 50);
    if (invalid) return unsupported(invalid);
    if (query.cursor !== undefined) return unsupported("WorkBuddy 可见任务列表没有后续页");
    return this.options.run(async () => {
      this.listedSessions.clear();
      this.snapshot = undefined;
      const client = this.options.client()!;
      const state = await client.historyAvailability!();
      if (state.waiting) return unsupported("WorkBuddy 正在等待用户选择，暂不读取历史");
      const before = state.conversationId;
      const after = await client.conversationId!();
      if (!before || before !== after) return unsupported("WorkBuddy 当前任务身份不可核验或读取期间已切换");
      const raw = client.listConversations ? await client.listConversations() : [{ id: before, title: "WorkBuddy 当前任务" }];
      if (!Array.isArray(raw)) return unsupported("WorkBuddy 可见任务目录格式无效");
      const sessions: Array<{ id: string; title: string; updatedAt?: string }> = [];
      for (const item of raw) {
        if (!item || typeof item.id !== "string" || !item.id.trim() || item.id.length > 512 || typeof item.title !== "string" || item.title.length > 1000 || (item.updatedAt !== undefined && (typeof item.updatedAt !== "string" || !Number.isFinite(Date.parse(item.updatedAt))))) continue;
        if (this.listedSessions.has(item.id)) continue;
        const session = { id: item.id, title: item.title.trim() || item.id, ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}) };
        this.listedSessions.set(item.id, session);
        sessions.push(session);
      }
      if (await client.conversationId!() !== before) { this.listedSessions.clear(); return unsupported("WorkBuddy 读取任务目录期间已切换会话"); }
      const reasons = [this.limitation, "目录只覆盖当前已渲染的任务项。"];
      if (sessions.length > query.limit) reasons.push("当前页仅返回 limit 范围内的可见任务，暂无后续页。");
      return { supported: true, sessions: sessions.slice(0, query.limit), complete: false, missingReasons: reasons, readAt: new Date().toISOString() };
    });
  }

  async readSession(query: SessionHistoryReadQuery): Promise<SessionHistoryReadPage | SessionHistoryUnsupported> {
    const invalid = this.validateQuery(query, 100);
    if (invalid) return unsupported(invalid);
    const listed = this.listedSessions.get(query.sessionId);
    if (!listed) return unsupported("WorkBuddy 只允许读取最近列出的可见任务");
    return this.options.run(async () => {
      const client = this.options.client()!;
      const before = await client.conversationId!();
      if (!before || before !== query.sessionId) { this.snapshot = undefined; return unsupported("WorkBuddy 当前任务与读取目标不一致，请先切换到目标任务"); }
      const current = await client.historyAvailability!();
      if (current.waiting) { this.snapshot = undefined; return unsupported("WorkBuddy 正在等待用户选择，暂不读取历史"); }
      if (current.conversationId !== before) { this.snapshot = undefined; return unsupported("WorkBuddy 读取前后任务身份发生变化"); }
      let state = this.snapshot;
      if (query.cursor !== undefined) {
        if (!state || state.sessionId !== before || !state.cursor || query.cursor !== state.cursor) return unsupported("WorkBuddy 历史游标无效或已过期");
        this.snapshot = undefined;
        const loaded = await this.loadedTurns(client, before);
        if (!loaded.supported) return loaded;
        if (snapshotFingerprint(loaded) !== state.fingerprint) return unsupported("WorkBuddy 历史正文快照已变化，请重新读取第一页");
      } else {
        this.snapshot = undefined;
        const loaded = await this.loadedTurns(client, before);
        if (!loaded.supported) return loaded;
        state = { sessionId: before, turns: loaded.turns, missingReasons: loaded.missingReasons, fingerprint: snapshotFingerprint(loaded), readAt: loaded.readAt, offset: 0 };
      }
      if (await client.conversationId!() !== before) { this.snapshot = undefined; return unsupported("WorkBuddy 读取前后任务身份发生变化"); }
      const turns = state!.turns.slice(state!.offset, state!.offset + query.limit);
      state!.offset += turns.length;
      state!.cursor = state!.offset < state!.turns.length ? randomUUID() : undefined;
      this.snapshot = state;
      return { supported: true, session: listed, turns, ...(state!.cursor ? { nextCursor: state!.cursor } : {}), complete: false, missingReasons: state!.missingReasons, readAt: state!.readAt };
    });
  }

  private async activate(query: { sessionId: string; bindingId: string }): Promise<SessionHistoryActivationPage | SessionHistoryUnsupported> {
    if (typeof query.sessionId !== "string" || !query.sessionId.trim() || typeof query.bindingId !== "string" || !query.bindingId.trim() || query.bindingId.length > 512) return unsupported("WorkBuddy 历史会话绑定无效");
    const listed = this.listedSessions.get(query.sessionId);
    if (!listed) return unsupported("WorkBuddy 只允许切换到最近列出的可见任务");
    const result = await this.options.run(async () => {
      const client = this.options.client()!;
      const availability = await client.historyAvailability!();
      const busy = this.busyReason(availability);
      const previous = await client.conversationId!();
      if (busy) return unsupported(busy);
      if (!previous || previous !== availability.conversationId) return unsupported("WorkBuddy 当前任务身份不可核验，未切换");
      if (!client.activateConversation) return unsupported("WorkBuddy 客户端不支持安全切换任务");
      try {
        await client.activateConversation(query.sessionId, true);
        if (await client.conversationId!() !== query.sessionId) throw new Error("WorkBuddy 切换后任务身份校验失败");
        const targetState = await client.historyAvailability!();
        const targetBusy = this.busyReason(targetState);
        if (targetBusy) throw new Error(targetBusy);
        const loaded = await this.loadedTurns(client, query.sessionId, true);
        if (!loaded.supported) throw new Error(loaded.reason);
        await this.options.bind(query.bindingId, query.sessionId);
        return { supported: true as const, session: listed, turns: loaded.turns.slice(-5), complete: false, missingReasons: [...new Set([...loaded.missingReasons, "仅回显当前已加载的最后5条消息。"])], readAt: loaded.readAt };
      } catch (error) {
        if (previous !== query.sessionId) await client.activateConversation(previous, true).catch(() => undefined);
        return unsupported(error instanceof Error ? error.message : "WorkBuddy 切换任务失败");
      }
    });
    return result;
  }

  private async loadedTurns(client: WorkbuddyClient, sessionId: string, switching = false): Promise<{ supported: true; turns: SessionHistoryTurn[]; missingReasons: string[]; readAt: string } | SessionHistoryUnsupported> {
    const before = await client.conversationId!();
    if (!before || before !== sessionId) return unsupported("WorkBuddy 正文与目标任务身份不一致");
    const availability = await client.historyAvailability!();
    const busy = switching ? this.busyReason(availability) : availability.waiting ? "WorkBuddy 正在等待用户选择，暂不读取历史" : undefined;
    if (busy) return unsupported(busy);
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
    if (await client.conversationId!() !== before) return unsupported("WorkBuddy 读取前后任务身份发生变化");
    return { supported: true, turns, missingReasons: [...new Set(missingReasons)], readAt: new Date().toISOString() };
  }

  private busyReason(state: { waiting: boolean; generating?: boolean; draft?: boolean }): string | undefined {
    if (state.waiting) return "WorkBuddy 正在等待用户选择，暂不读取或切换历史会话";
    if (state.generating) return "WorkBuddy 正在生成回复，暂不切换历史会话";
    if (state.draft) return "WorkBuddy 编辑框有未提交草稿，暂不切换历史会话";
    return undefined;
  }

  private validateQuery(query: SessionHistoryQuery, maximum: number): string | undefined {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > maximum) return `WorkBuddy 每页数量必须为 1–${maximum}`;
    if (query.cursor !== undefined && (typeof query.cursor !== "string" || !query.cursor.trim())) return "WorkBuddy 历史游标无效";
    return undefined;
  }
}

import type { SessionHistoryPage, SessionHistoryProvider, SessionHistoryQuery, SessionHistoryReadPage, SessionHistoryReadQuery, SessionHistoryTurn, SessionHistoryUnsupported } from "../../session-history";
import type { DoubaoClient, DoubaoHistoryConversation } from "./cdp-client";

interface HistoryOptions { scope: string; client(): DoubaoClient | undefined; }
const unsupported = (reason: string): SessionHistoryUnsupported => ({ supported: false, reason });

export class DoubaoSessionHistoryProvider implements SessionHistoryProvider {
  readonly mode = "all" as const;
  readonly limitation = "豆包通过原生历史目录和单会话消息链分页只读读取对话正文。";
  private listed = new Map<string, DoubaoHistoryConversation>();
  private listedSessions = new Map<string, { id: string; title: string; updatedAt?: string }>();
  private readAt = "";
  private snapshotAt = 0;
  private listBoundaries = new Map<string, { id: string; at: number }>();

  constructor(private readonly options: HistoryOptions) {}
  get scope(): string { return this.options.scope; }

  async listSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage | SessionHistoryUnsupported> {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 50) return unsupported("豆包每页会话数量必须为 1–50");
    if (query.cursor !== undefined && (typeof query.cursor !== "string" || !query.cursor.trim())) return unsupported("豆包会话目录游标无效");
    const client = this.options.client();
    if (!client?.connected() || !client.listHistory) return unsupported("豆包 CDP 未连接或当前客户端不提供只读历史目录接口");
    try {
      const page = await client.listHistory(query.cursor, query.limit);
      if (!Array.isArray(page.conversations) || typeof page.complete !== "boolean" || !Array.isArray(page.missingReasons)) return unsupported("豆包会话目录格式无效");
      if (query.cursor === undefined) { this.listed.clear(); this.listedSessions.clear(); }
      this.readAt = new Date().toISOString();
      this.snapshotAt = Date.now();
      for (const [cursor, boundary] of this.listBoundaries) if (Date.now() - boundary.at > 120_000) this.listBoundaries.delete(cursor);
      const boundary = query.cursor === undefined ? undefined : this.listBoundaries.get(query.cursor)?.id;
      const conversations = page.conversations.filter((conversation, index) => !(boundary !== undefined && index === 0 && conversation?.id === boundary));
      const ids = new Set<string>();
      for (const conversation of conversations) {
        if (ids.has(conversation?.id)) return unsupported("豆包会话目录包含重复条目");
        ids.add(conversation?.id);
        if (!conversation || typeof conversation.id !== "string" || !conversation.id || !Array.isArray(conversation.messages)) return unsupported("豆包会话目录包含无效条目");
        this.listed.set(conversation.id, conversation);
        this.listedSessions.set(conversation.id, { id: conversation.id, title: conversation.title, ...(conversation.updatedAt ? { updatedAt: conversation.updatedAt } : {}) });
      }
      const lastId = page.conversations.at(-1)?.id;
      if (page.nextCursor && lastId) this.listBoundaries.set(page.nextCursor, { id: lastId, at: Date.now() });
      const missingReasons = [...new Set(page.missingReasons)];
      return {
        supported: true,
        sessions: conversations.map(item => ({ id: item.id, title: item.title, ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}) })),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        complete: page.complete,
        missingReasons,
        readAt: this.readAt,
      };
    } catch (error) {
      return unsupported("豆包历史目录读取失败，请检查桌面端接口或版本兼容性");
    }
  }

  async readSession(query: SessionHistoryReadQuery): Promise<SessionHistoryReadPage | SessionHistoryUnsupported> {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) return unsupported("豆包每页消息数量必须为 1–100");
    const since = query.since;
    const sinceMs = since === undefined ? undefined : Date.parse(since);
    if (since !== undefined && !Number.isFinite(sinceMs)) return unsupported("豆包会话正文起始时间无效");
    let nativeCursor: string | undefined;
    if (query.cursor !== undefined) {
      const bound = query.cursor.match(/^db-read:(\d+):([1-9]\d*)$/);
      if (bound) {
        if (sinceMs !== Number(bound[1])) return unsupported("豆包会话正文游标与起始时间不匹配");
        nativeCursor = bound[2];
      } else if (/^[1-9]\d*$/.test(query.cursor) && sinceMs === undefined) nativeCursor = query.cursor;
      else return unsupported("豆包会话正文游标无效");
    }
    const session = this.listedSessions.get(query.sessionId);
    if (!session) return unsupported("请先分页列出豆包会话目录，再读取该会话");
    if (Date.now() - this.snapshotAt > 120_000) { this.listed.clear(); this.listedSessions.clear(); return unsupported("豆包历史快照已过期，请重新列出会话目录"); }
    const client = this.options.client();
    if (!client?.connected() || !client.readHistory) return unsupported("豆包 CDP 未连接或当前客户端不提供只读会话正文分页接口");
    let page;
    try { page = await client.readHistory(query.sessionId, nativeCursor, query.limit, since); }
    catch { return unsupported("豆包会话正文读取失败，请检查桌面端接口或版本兼容性"); }
    if (page.conversationId !== query.sessionId || !Array.isArray(page.messages) || typeof page.hasMore !== "boolean" || typeof page.complete !== "boolean" || !Array.isArray(page.missingReasons)) return unsupported("豆包会话正文格式或会话身份无效");
    if (page.nextCursor !== undefined && (!/^[1-9]\d*$/.test(page.nextCursor) || page.nextCursor === nativeCursor)) return unsupported("豆包会话正文返回无效或重复游标");
    const pageTimes = page.messages.map(message => message.time ? Date.parse(message.time) : NaN).filter(Number.isFinite);
    const oldest = pageTimes.length ? Math.min(...pageTimes) : undefined;
    const reachedSince = sinceMs !== undefined && (page.reachedSince === true || oldest !== undefined && oldest < sinceMs);
    const visible = sinceMs === undefined ? page.messages : page.messages.filter(message => !message.time || Date.parse(message.time) >= sinceMs);
    const turns: SessionHistoryTurn[] = visible.map(message => ({
      ...(message.id ? { id: message.id } : {}),
      role: message.role,
      text: message.text,
      ...(message.time ? { time: message.time } : {}),
    }));
    const missingReasons = [...page.missingReasons];
    if (page.hasMore && !page.nextCursor && !reachedSince) missingReasons.push("豆包会话正文仍有后续消息，但分页游标缺失。");
    if (!turns.every(turn => Boolean(turn.id && turn.time))) missingReasons.push("部分豆包消息缺少稳定标识或发送时间，无法确认正文完整性。");
    return {
      supported: true,
      session,
      turns,
      ...(page.nextCursor && !reachedSince ? { nextCursor: sinceMs === undefined ? page.nextCursor : `db-read:${sinceMs}:${page.nextCursor}` } : {}),
      complete: page.complete && (!page.hasMore || Boolean(page.nextCursor) || reachedSince) && missingReasons.length === 0,
      missingReasons: [...new Set(missingReasons)],
      readAt: this.readAt,
    };
  }
}

import { createHash, randomUUID } from "node:crypto";
import type {
  SessionHistoryPage,
  SessionHistoryProvider,
  SessionHistoryQuery,
  SessionHistoryReadPage,
  SessionHistoryReadQuery,
  SessionHistorySession,
  SessionHistoryTurn,
  SessionHistoryUnsupported,
} from "../../session-history";

type HistoryQuery = (path: "chats.list" | "chats.listArchived" | "chats.listDeleted" | "chats.get" | "chats.listBySubChat", input: Record<string, unknown>) => Promise<unknown>;
type ChatRow = Record<string, unknown> & { id: string; name?: string; updatedAt?: string | Date; archivedAt?: string | Date | null; deletedAt?: string | Date | null };
type SubChatRow = Record<string, unknown> & { id: string; name?: string; createdAt?: string | Date; updatedAt?: string | Date };

const MAX_SESSIONS = 1000;
const MAX_MESSAGE_PAGES = 20;
const MESSAGE_PAGE_SIZE = 100;
const MAX_READ_TURNS = MAX_MESSAGE_PAGES * MESSAGE_PAGE_SIZE;

export interface QwenworkSessionHistoryOptions {
  scope: string;
  unavailableReason: () => string;
  query: HistoryQuery;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function rows(value: unknown): { rows: ChatRow[]; malformed: boolean } {
  if (!Array.isArray(value)) return { rows: [], malformed: true };
  const valid = value.filter((item): item is ChatRow => typeof object(item)?.id === "string");
  return { rows: valid, malformed: valid.length !== value.length };
}

function asTime(value: unknown): string | undefined {
  const time = value instanceof Date ? value.toISOString() : typeof value === "string" ? value : undefined;
  return time && Number.isFinite(Date.parse(time)) ? new Date(time).toISOString() : undefined;
}

function subChats(value: unknown): { rows: SubChatRow[]; malformed: boolean } {
  const chat = object(value);
  if (!Array.isArray(chat?.subChats)) return { rows: [], malformed: true };
  const valid = chat.subChats.filter((item): item is SubChatRow => typeof object(item)?.id === "string");
  return { rows: valid, malformed: valid.length !== chat.subChats.length };
}

function sessionFromChat(chat: ChatRow): SessionHistorySession {
  const updatedAt = asTime(chat.updatedAt);
  return { id: chat.id, title: typeof chat.name === "string" && chat.name.trim() ? chat.name.trim() : "未命名会话", ...(updatedAt ? { updatedAt } : {}) };
}

type CursorSnapshot = { kind: "list" | "read"; offset: number; fingerprint: string; sessionId?: string; since?: string; expires: number };

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** 千问桌面端内置数据库的只读 tRPC 会话接口。 */
export class QwenworkSessionHistoryProvider implements SessionHistoryProvider {
  readonly mode = "all" as const;
  readonly scope: string;
  readonly limitation = "读取千问桌面端可列出的任务及其 sub-chat；每个会话最多读取 20 页消息。";
  private readonly unavailableReason: QwenworkSessionHistoryOptions["unavailableReason"];
  private readonly query: HistoryQuery;
  private readonly cursors = new Map<string, CursorSnapshot>();

  constructor(options: QwenworkSessionHistoryOptions) {
    this.scope = options.scope;
    this.unavailableReason = options.unavailableReason;
    this.query = options.query;
  }

  async listSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage | SessionHistoryUnsupported> {
    if (!this.available()) return { supported: false, reason: this.unavailableReason() };
    const cursor = this.resolveCursor(query.cursor, "list");
    if (!cursor) return { supported: false, reason: "千问会话目录游标无效或已过期，请重新列举" };
    try {
      const [active, archived, deleted] = await Promise.all([
        this.query("chats.list", {}), this.query("chats.listArchived", {}), this.query("chats.listDeleted", {}),
      ]);
      const parsedLists = [rows(active), rows(archived), rows(deleted)];
      if (parsedLists.some(result => result.malformed && result.rows.length === 0)) return { supported: false, reason: "千问会话目录返回了无法识别的结构" };
      const combined = new Map<string, ChatRow>();
      for (const chat of parsedLists.flatMap(result => result.rows)) combined.set(chat.id, chat);
      const all = [...combined.values()].sort((a, b) => (asTime(b.updatedAt) ?? "").localeCompare(asTime(a.updatedAt) ?? ""));
      const dataFingerprint = fingerprint(all);
      if (query.cursor && cursor.fingerprint !== dataFingerprint) return { supported: false, reason: "千问会话目录在分页期间发生变化，请重新列举" };
      const capReached = all.length > MAX_SESSIONS;
      const limited = all.slice(0, MAX_SESSIONS);
      const limit = Math.max(1, Math.min(100, Math.floor(query.limit) || 50));
      const page = limited.slice(cursor.offset, cursor.offset + limit);
      const nextOffset = cursor.offset + page.length;
      const nextCursor = nextOffset < limited.length ? this.createCursor({ kind: "list", offset: nextOffset, fingerprint: dataFingerprint }) : undefined;
      const missingReasons: string[] = [];
      if (parsedLists.some(result => result.malformed)) missingReasons.push("千问会话目录含有无法识别的条目");
      if (capReached) missingReasons.push(`千问会话超过 ${MAX_SESSIONS} 项读取上限`);
      if (page.some(chat => !asTime(chat.updatedAt))) missingReasons.push("部分会话缺少有效更新时间，无法判断是否属于今天");
      return {
        supported: true,
        sessions: page.map(sessionFromChat),
        ...(nextCursor ? { nextCursor } : {}),
        complete: !capReached && missingReasons.length === 0,
        missingReasons,
        readAt: new Date().toISOString(),
      };
    } catch (error) {
      return { supported: false, reason: error instanceof Error ? error.message : "千问会话目录只读查询失败" };
    }
  }

  async readSession(query: SessionHistoryReadQuery): Promise<SessionHistoryReadPage | SessionHistoryUnsupported> {
    if (!this.available()) return { supported: false, reason: this.unavailableReason() };
    const since = query.since === undefined ? undefined : asTime(query.since);
    if (query.since !== undefined && !since) return { supported: false, reason: "千问 since 时间格式无效" };
    const cursor = this.resolveCursor(query.cursor, "read", query.sessionId, since);
    if (!cursor) return { supported: false, reason: "千问消息游标无效或已过期，请重新读取会话" };
    try {
      const rawChat = await this.query("chats.get", { id: query.sessionId });
      const chat = object(rawChat) as ChatRow | undefined;
      if (!chat || chat.id !== query.sessionId) return { supported: false, reason: "千问会话不存在或已不可读取" };
      const parsedChildren = subChats(chat);
      const children = parsedChildren.rows;
      const missingReasons: string[] = [];
      if (parsedChildren.malformed) missingReasons.push("千问 sub-chat 目录缺失或含有无法识别的条目");
      const turns: SessionHistoryTurn[] = [];
      const fingerprintMessages: unknown[] = [];
      for (const child of children) {
        let beforeSequence: number | undefined;
        let pageCount = 0;
        let moreBefore = false;
        while (pageCount < MAX_MESSAGE_PAGES) {
          const input = { subChatId: child.id, limit: MESSAGE_PAGE_SIZE, ...(beforeSequence === undefined ? {} : { beforeSequence }) };
          const result = object(await this.query("chats.listBySubChat", input));
          const messages = Array.isArray(result?.messages) ? result.messages : undefined;
          if (!messages) {
            missingReasons.push(`sub-chat ${child.id} 消息列表格式无效`);
            fingerprintMessages.push({ subChatId: child.id, malformed: true, response: result });
            break;
          }
          fingerprintMessages.push({ subChatId: child.id, beforeSequence, result });
          for (const rawMessage of messages) {
            const message = object(rawMessage);
            if (!message) { missingReasons.push(`sub-chat ${child.id} 含有无法识别的消息`); continue; }
            if (message.role !== "user" && message.role !== "assistant") continue;
            const time = asTime(message.createdAt);
            if (!time) missingReasons.push(`消息 ${String(message.id ?? "未知 ID")} 缺少有效创建时间`);
            if (since && time && Date.parse(time) < Date.parse(since)) continue;
            if (!Array.isArray(message.parts)) { missingReasons.push(`消息 ${String(message.id ?? "未知 ID")} 的 parts 格式无效`); continue; }
            const visibleParts: string[] = [];
            let malformedParts = false;
            for (const rawPart of message.parts) {
              const part = object(rawPart);
              if (!part || typeof part.type !== "string") { malformedParts = true; continue; }
              if (part.type === "text") {
                if (typeof part.text !== "string") malformedParts = true;
                else visibleParts.push(part.text);
              } else if (part.type === "data-file") {
                visibleParts.push(`[附件：${typeof part.filename === "string" ? part.filename : "附件"}]`);
              } else if (part.type === "artifact") {
                visibleParts.push(`[文件产物：${typeof part.fileName === "string" ? part.fileName : typeof part.mediaType === "string" ? part.mediaType : "产物"}]`);
              } else if (part.type.startsWith("tool-") || ["reasoning", "tool-call", "tool-Thinking", "thinking"].includes(part.type)) {
                // 思考过程和工具调用属于执行细节，不作为用户可见正文。
              } else {
                malformedParts = true;
              }
            }
            if (malformedParts) missingReasons.push(`消息 ${String(message.id ?? "未知 ID")} 含有无法识别的 parts`);
            const text = visibleParts.join("\n").trim();
            if (!text) continue;
            turns.push({ role: message.role, text, ...(typeof message.id === "string" ? { id: message.id } : {}), ...(time ? { time } : {}) });
          }
          pageCount++;
          moreBefore = result?.hasMoreBefore === true;
          if (!moreBefore) break;
          const oldest = Number(result?.oldestSequence);
          if (!Number.isSafeInteger(oldest) || oldest < 0 || beforeSequence === oldest) {
            missingReasons.push(`sub-chat ${child.id} 消息分页游标无效`);
            break;
          }
          beforeSequence = oldest;
        }
        if (pageCount === MAX_MESSAGE_PAGES && moreBefore) missingReasons.push(`sub-chat ${child.id} 超过 ${MAX_MESSAGE_PAGES} 页读取上限`);
      }

      const unique = new Map<string, SessionHistoryTurn>();
      for (const turn of turns) unique.set(turn.id ?? `${turn.role}:${turn.time ?? ""}:${turn.text}`, turn);
      const allTurns = [...unique.values()].sort((a, b) => (a.time ?? "").localeCompare(b.time ?? "") || (a.id ?? "").localeCompare(b.id ?? ""));
      if (allTurns.length > MAX_READ_TURNS) missingReasons.push(`千问会话消息超过 ${MAX_READ_TURNS} 条读取上限`);
      const limitedTurns = allTurns.slice(0, MAX_READ_TURNS);
      const dataFingerprint = fingerprint({ chat, messages: fingerprintMessages });
      if (query.cursor && cursor.fingerprint !== dataFingerprint) return { supported: false, reason: "千问会话正文在分页期间发生变化，请重新读取会话" };
      const limit = Math.max(1, Math.min(200, Math.floor(query.limit) || 100));
      const pageTurns = limitedTurns.slice(cursor.offset, cursor.offset + limit);
      const nextOffset = cursor.offset + pageTurns.length;
      const nextCursor = nextOffset < limitedTurns.length ? this.createCursor({ kind: "read", offset: nextOffset, fingerprint: dataFingerprint, sessionId: query.sessionId, ...(since ? { since } : {}) }) : undefined;
      return {
        supported: true,
        session: sessionFromChat(chat),
        turns: pageTurns,
        ...(nextCursor ? { nextCursor } : {}),
        complete: missingReasons.length === 0,
        missingReasons: [...new Set(missingReasons)],
        readAt: new Date().toISOString(),
      };
    } catch (error) {
      return { supported: false, reason: error instanceof Error ? error.message : "千问会话正文只读查询失败" };
    }
  }

  private resolveCursor(token: string | undefined, kind: CursorSnapshot["kind"], sessionId?: string, since?: string): CursorSnapshot | undefined {
    const now = Date.now();
    for (const [key, value] of this.cursors) if (value.expires <= now) this.cursors.delete(key);
    if (token === undefined) return { kind, offset: 0, fingerprint: "", ...(sessionId ? { sessionId } : {}), ...(since ? { since } : {}), expires: now + 5 * 60_000 };
    const cursor = this.cursors.get(token);
    if (!cursor || cursor.kind !== kind || cursor.sessionId !== sessionId || cursor.since !== since) return undefined;
    this.cursors.delete(token);
    return cursor;
  }

  private createCursor(cursor: Omit<CursorSnapshot, "expires">): string {
    if (this.cursors.size >= 1000) this.cursors.delete(this.cursors.keys().next().value!);
    const token = `qwen:${randomUUID()}`;
    this.cursors.set(token, { ...cursor, expires: Date.now() + 5 * 60_000 });
    return token;
  }

  private available(): boolean { return !this.unavailableReason(); }
}

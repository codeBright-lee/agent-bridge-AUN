/** 原生历史读取固定在插件配置的应用实例内，不允许切换会话或发送任务。 */
export interface SessionHistorySession {
  id: string;
  title: string;
  updatedAt?: string;
}

export interface SessionHistoryQuery { cursor?: string; limit: number; }
export interface SessionHistoryReadQuery extends SessionHistoryQuery { sessionId: string; since?: string; }
export interface SessionHistoryTurn {
  id?: string;
  role: "user" | "assistant";
  text: string;
  time?: string;
}
export interface SessionHistoryUnsupported { supported: false; reason: string; }
export interface SessionHistoryPage {
  supported: true;
  sessions: SessionHistorySession[];
  nextCursor?: string;
  complete: boolean;
  missingReasons: string[];
  readAt: string;
}
export interface SessionHistoryReadPage {
  supported: true;
  session: SessionHistorySession;
  turns: SessionHistoryTurn[];
  nextCursor?: string;
  complete: boolean;
  missingReasons: string[];
  readAt: string;
}
export interface SessionHistoryActivationQuery { sessionId: string; bindingId: string; }
export interface SessionHistoryActivationPage {
  supported: true;
  session: SessionHistorySession;
  turns: SessionHistoryTurn[];
  complete: boolean;
  missingReasons: string[];
  readAt: string;
}
export interface SessionHistoryProvider {
  readonly scope: string;
  readonly mode: "current" | "sidebar" | "all" | "unsupported";
  readonly limitation: string;
  listSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage | SessionHistoryUnsupported>;
  readSession(query: SessionHistoryReadQuery): Promise<SessionHistoryReadPage | SessionHistoryUnsupported>;
  activateSession?(query: SessionHistoryActivationQuery): Promise<SessionHistoryActivationPage | SessionHistoryUnsupported>;
}

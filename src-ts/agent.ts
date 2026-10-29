export interface AgentImage {
  data: Uint8Array;
  filename: string;
  contentType: string;
}

export interface AgentAttachment extends AgentImage {
  kind: "image" | "file";
}

export interface AgentRequest {
  task: string;
  sessionId?: string;
  /** 首轮由后端分配真实会话 ID，不能把逻辑 ID 当作续聊目标。 */
  newSession?: boolean;
  cwd?: string;
  timeoutMs?: number;
  /** Claude CLI 的无工具模型推理请求，使用该 Schema 约束输出。 */
  modelResponseSchema?: Record<string, unknown>;
  /** 上游请求结束或取消时终止仍在运行的 CLI。 */
  signal?: AbortSignal;
  attachments?: AgentAttachment[];
  /** 当前调用来源支持向原通道回传附件。 */
  attachmentOutput?: boolean;
  /** 将执行中用户可见的消息送回原通道；不包含思考过程。 */
  onMessage?: (text: string) => Promise<void>;
  /** 仅由核心从可信通道请求注入，普通调用者不能自行构造。 */
  readonly management?: import("./plugin").RequestManagement;
}

export interface AgentImage {
  data: Uint8Array;
  contentType: string;
  filename: string;
}

export interface AgentResponse {
  text: string;
  sessionId?: string;
  attachments?: AgentAttachment[];
  images?: AgentImage[];
}

export interface SessionControlRequest {
  operation: "new";
  sessionId: string;
  name?: string;
}

export interface Agent {
  readonly name: string;
  send(request: AgentRequest): Promise<AgentResponse>;
}

export class AgentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AgentError";
  }
}

/** 保留底层错误码，避免只留下 fetch failed 或超时这类表层提示。 */
export function errorDetails(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current && !seen.has(current) && seen.size < 5;) {
    seen.add(current);
    const value = current as { message?: unknown; code?: unknown; cause?: unknown };
    const message = typeof value.message === "string" ? value.message : String(current);
    parts.push(`${message}${value.code ? `（${String(value.code)}）` : ""}`);
    current = value.cause;
  }
  return parts.join("；原因：") || String(error);
}

export class AgentOperationError extends AgentError {
  constructor(readonly code: string, readonly stage: string, cause: unknown) {
    super(`${code}：${stage}失败：${errorDetails(cause)}`, { cause });
  }
}

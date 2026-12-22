export interface AgentImage {
  data: Uint8Array;
  filename: string;
  contentType: string;
}

export interface AgentAttachment extends AgentImage {
  kind: "image" | "file";
}

export interface AgentToolCall {
  callId: string;
  name: string;
  status: "running" | "completed" | "failed";
  summary: string;
  arguments?: string;
  exitCode?: number;
}

declare const aunExecutionBrand: unique symbol;
export interface AunExecutionInput {
  providerAid: string;
  callerAid: string;
  requestId: string;
  chain?: import("./plugins/aun/collaboration-context").CollaborationChain;
}
/** 仅宿主签发；对象引用是原生会话关联的认证证据，不能复制或从任务参数重建。 */
export interface AunExecutionContext extends Readonly<AunExecutionInput> { readonly [aunExecutionBrand]: true; }

export interface AgentRequest {
  task: string;
  interactionMode?: "task-bound";
  readonly aunExecution?: AunExecutionContext;
  /** AUN 插件的本机原始会话核验及结果交付，不作为远端消息传输。 */
  aunMessage?: { action: "origin" | "reply"; nativeSessionId: string; requestId?: string; createdAt?: number; guard?: () => void };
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
  /** 将执行中用户可见的消息送回原通道；delta 表示正文追加片段，不按内容去重；不包含思考过程。 */
  onMessage?: (text: string, options?: { delta?: boolean; toolCall?: AgentToolCall }) => Promise<void>;
  /** 仅由核心从可信通道请求注入，普通调用者不能自行构造。 */
  readonly management?: import("./plugin").RequestManagement;
}

export interface AgentImage {
  data: Uint8Array;
  contentType: string;
  filename: string;
}

export interface AgentUsageItem {
  credits: number;
  originalCredits?: number;
  messageId: string;
}

export interface AgentUsage {
  credits: number;
  originalCredits?: number;
  source: "workbuddy";
  conversationId?: string;
  messageId?: string;
  /** 多条已完成消息的实际用量，按原生消息 ID 去重。 */
  items?: AgentUsageItem[];
}

export interface AgentResponse {
  aunMessage?: { state: "waiting" | "delivered"; error?: string; nativeRequestId?: string };
  interaction?: import("./agent-interaction").AgentInteraction;
  text: string;
  sessionId?: string;
  attachments?: AgentAttachment[];
  images?: AgentImage[];
  usage?: AgentUsage;
}

export interface SessionControlRequest {
  operation: "new" | "history" | "delete" | "status";
  sessionId: string;
  name?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface Agent {
  readonly name: string;
  send(request: AgentRequest): Promise<AgentResponse>;
}

export async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // promise 已在调用方启动，先观察其拒绝，避免预取消时产生未处理拒绝。
    void promise.catch(() => undefined);
    signal.throwIfAborted();
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then((value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }, (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
  });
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

import { errorDetails } from "../../agent";
import type { AgentRequest } from "../../agent";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

export interface ChatMessage { role?: string; content?: unknown }
export interface ChatRequest { messages?: ChatMessage[]; model?: string; stream?: boolean }
export interface CompletionContext { sessionId: string; peerId?: string; agentAid?: string }
export type Complete = (prompt: string, signal?: AbortSignal, context?: CompletionContext, onMessage?: AgentRequest["onMessage"]) => Promise<string>;

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(body);
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) return String((part as { text?: unknown }).text ?? "");
      return "";
    }).join("");
  }
  return content == null ? "" : String(content);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > 2 * 1024 * 1024) throw new Error("请求体超过 2 MiB");
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface OpenAIAdapterOptions {
  model?: string;
  prefix?: string;
  onLog?: (message: string) => void;
  onExchange?: (direction: "request" | "reply" | "error", text: string, peer?: string, agentAid?: string) => void;
}

/** 千问办公与平台路由共用的 OpenAI 兼容 HTTP 适配器。 */
export class OpenAIAdapter {
  private readonly model: string;
  private readonly onLog?: (message: string) => void;
  private readonly onExchange?: OpenAIAdapterOptions["onExchange"];
  private readonly prefix: string;
  private server?: Server;

  constructor(private readonly complete: Complete, options: OpenAIAdapterOptions = {}) {
    this.model = options.model ?? "qwenwork";
    this.onLog = options.onLog;
    this.onExchange = options.onExchange;
    this.prefix = (options.prefix ?? "/v1").replace(/\/+$/, "") || "/v1";
  }

  models(): unknown {
    return { object: "list", data: [{ id: this.model, object: "model", owned_by: "qwenwork" }] };
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === "GET" && requestPath === `${this.prefix}/models`) {
      json(res, 200, this.models());
      return;
    }
    if (req.method !== "POST" || requestPath !== `${this.prefix}/chat/completions`) {
      json(res, 404, { error: { message: "Not found", type: "invalid_request_error" } });
      return;
    }
    const session = req.headers["x-evolcore-session-id"];
    for (const name of ["x-evolcore-session-id", "x-aun-peer", "x-evolcore-agent-aid"]) {
      const value = req.headers[name];
      if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(value))) {
        json(res, 400, { error: { message: `${name} 必须是 1 到 256 个字符且不含控制字符的字符串`, type: "invalid_request_error" } });
        return;
      }
    }
    const abort = new AbortController();
    const peer = req.headers["x-aun-peer"];
    const peerId = typeof peer === "string" && peer.length <= 256 ? peer : undefined;
    const receivingAid = req.headers["x-evolcore-agent-aid"];
    const agentAid = typeof receivingAid === "string" && receivingAid.length <= 256 ? receivingAid : undefined;
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.once("close", onClose);
    let heartbeat: NodeJS.Timeout | undefined;
    let emit: ((text: string, options?: { delta?: boolean }) => void) | undefined;
    let finish: (() => void) | undefined;
    try {
      const payload = JSON.parse(await readBody(req)) as ChatRequest;
      const lastUser = [...(payload.messages ?? [])].reverse().find((message) => message.role === "user");
      const prompt = messageText(lastUser?.content);
      if (!prompt.trim()) {
        json(res, 400, { error: { message: "messages 中没有 user 内容", type: "invalid_request_error" } });
        return;
      }
      this.onLog?.(`chat request model=${payload.model ?? this.model} stream=${Boolean(payload.stream)}`);
      this.onExchange?.("request", prompt, peerId, agentAid);
      const hasSessionContext = typeof session === "string" || peerId !== undefined || agentAid !== undefined;
      const now = Math.floor(Date.now() / 1000);
      const id = `chatcmpl-${randomUUID()}`;
      const model = payload.model ?? this.model;
      const forwarded = new Set<string>();
      let streamedText = "";
      if (payload.stream) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();
        const chunk = (delta: unknown, finish_reason: string | null) => {
          if (!abort.signal.aborted && !res.destroyed) res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: now, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        };
        emit = (text, options) => {
          if (options?.delta) { if (text) { chunk({ role: "assistant", content: text }, null); streamedText += text; } }
          else if (text.trim() && !forwarded.has(text)) { chunk({ role: "assistant", content: `${forwarded.size ? "\n\n" : ""}${text}` }, null); forwarded.add(text); }
        };
        finish = () => { chunk({}, "stop"); res.end("data: [DONE]\n\n"); };
        // 只保持 HTTP 连接，不探测或操作桌面任务。
        heartbeat = setInterval(() => { if (!res.destroyed && !abort.signal.aborted) res.write(": keep-alive\n\n"); }, 15_000);
        heartbeat.unref();
      }
      const content = await this.complete(prompt, abort.signal, hasSessionContext ? { sessionId: typeof session === "string" ? session : "", peerId, agentAid } : undefined, payload.stream ? async (text, options) => { emit?.(text, options); } : undefined);
      this.onExchange?.("reply", content, peerId, agentAid);
      if (abort.signal.aborted || res.destroyed) return;
      if (emit && finish) {
        if (streamedText && !content.startsWith(streamedText)) throw new Error("流式正文已被目标改写，未重复回传完整结果");
        emit(content.slice(streamedText.length));
        finish();
        return;
      }
      json(res, 200, {
        id, object: "chat.completion", created: now, model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (error) {
      this.onExchange?.("error", error instanceof Error ? error.message : String(error), peerId, agentAid);
      if (abort.signal.aborted || res.destroyed) return;
      const details = errorDetails(error);
      if (emit && finish) {
        emit(`任务处理失败：${details}`);
        finish();
      } else {
        const operation = error as { code?: string; stage?: string };
        json(res, operation.stage ? 422 : 500, { error: { message: details, type: operation.stage ? "agent_task_error" : "server_error", ...(operation.code ? { code: operation.code } : {}) } });
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      res.off("close", onClose);
    }
  }

  createServer(): Server {
    return createServer((req, res) => void this.handle(req, res));
  }

  async listen(port = 17893, host = "127.0.0.1"): Promise<void> {
    if (this.server) return;
    this.server = this.createServer();
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => resolve());
    });
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

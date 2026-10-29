import { join } from "node:path";
import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import type { PluginContext, PluginHealth } from "../../plugin";
import { resolveRuntimePort } from "../../plugin";
import { OpenAIAdapter } from "../qwenwork/openai-adapter";
import { DshSessionHistoryProvider } from "./session-history";
import type { SessionHistoryProvider } from "../../session-history";
import { DshCdpClient, type DshDesktopClient } from "./cdp-client";

export const dshManifest = {
  id: "dsh",
  version: "1.0.12",
  displayName: "DeepSeek Harness",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health"],
  configSchema: "config.schema.json",
};

type Status = "failed" | "ready" | "degraded";
export interface DshPluginOptions { client?: DshDesktopClient }
type DshPluginContext = {
  config: Readonly<Record<string, unknown>>;
  logger?: { info?(message: string, fields?: Record<string, unknown>): void; error?(message: string): void };
  http?: PluginContext["http"];
  runtime?: PluginContext["runtime"];
};

export class DshPlugin {
  readonly manifest = dshManifest;
  readonly attachmentInput = true;
  readonly sessionOperations = ["new"] as const;
  sessionHistory?: SessionHistoryProvider;
  private client?: DshDesktopClient;
  private status: Status = "failed";
  private message = "插件尚未启动";
  private adapter?: OpenAIAdapter;
  private activeRequests = 0;
  private port = 9226;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly pendingSessions = new Set<string>();
  private unregister: Array<() => void> = [];

  constructor(private readonly options: DshPluginOptions = {}) {}

  async activate(context: DshPluginContext): Promise<void> {
    this.port = resolveRuntimePort(context.config, context.runtime, "dsh", "DSH_CDP_PORT", 9226);
    const sessionsRoot = typeof context.config.sessionsRoot === "string" ? context.config.sessionsRoot : undefined;
    this.sessionHistory = new DshSessionHistoryProvider({
      ...(sessionsRoot ? { sessionsRoot } : {}),
      unavailableReason: () => this.status !== "ready" ? "DSH 插件尚未就绪" : this.activeRequests ? "DSH 正在处理任务，暂不读取持久化历史" : "",
    });
    this.client = this.options.client ?? new DshCdpClient({
      port: this.port,
      timeoutMs: typeof context.config.timeoutMs === "number" && context.config.timeoutMs > 0 ? context.config.timeoutMs : undefined,
      connectionTimeoutMs: typeof context.config.startupTimeoutMs === "number" && context.config.startupTimeoutMs > 0 ? context.config.startupTimeoutMs : undefined,
      readDeliveryState: sessionId => (this.sessionHistory as DshSessionHistoryProvider).readDeliveryState(sessionId),
    });
    this.adapter = new OpenAIAdapter((prompt) => this.handle({ task: prompt, timeoutMs: 240_000 }).then(result => result.text), {
      model: "dsh", prefix: "/dsh/v1",
      onExchange: (direction, text, peer, agentAid) => context.logger?.info?.("DSH 通信", { direction, text, peer, agentAid }),
    });
    try {
      await this.client.connect();
      this.status = "ready";
      this.message = "";
    } catch (error) {
      this.status = "failed";
      this.message = error instanceof Error ? error.message : String(error);
      context.logger?.error?.(this.message);
      this.client.close();
      throw error;
    }
    if (context.http) {
      for (const [method, path] of [["GET", "/dsh/v1/models"], ["POST", "/dsh/v1/chat/completions"], ["OPTIONS", "/dsh/v1/chat/completions"]] as const) {
        const dispose = context.http.register({ method, path, handler: (req, res) => this.adapter!.handle(req as never, res as never) });
        if (typeof dispose === "function") this.unregister.push(dispose);
      }
    }
    context.logger?.info?.("DSH 桌面 CDP 已连接", { port: this.port });
  }

  async deactivate(): Promise<void> {
    this.status = "failed";
    this.message = "插件正在停止";
    await this.queue;
    for (const dispose of this.unregister.splice(0)) dispose();
    await this.adapter?.close();
    this.adapter = undefined;
    this.client?.close();
    this.client = undefined;
    this.sessionHistory = undefined;
    this.pendingSessions.clear();
    this.status = "failed";
    this.message = "插件已停止";
  }

  async health(): Promise<PluginHealth> {
    const connected = this.client?.connected() === true;
    return {
      status: connected ? "ready" : this.status === "failed" ? "failed" : "degraded",
      ...(!connected ? { message: this.message || "DSH CDP 已断开" } : {}),
      details: { transport: "cdp", port: this.port, connected },
    };
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error(`DSH 不支持会话操作：${String(request.operation)}`);
    if (!request.sessionId?.trim()) throw new Error("DSH 新会话缺少 sessionId");
    return this.enqueue(async () => {
      this.assertConnected();
      const sessionId = await this.client!.createSession();
      this.pendingSessions.add(sessionId);
      return { text: "DSH 已创建新会话", sessionId };
    });
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    return this.enqueue(async () => {
      this.assertConnected();
      this.activeRequests++;
      try {
        const current = await this.client!.activeSession();
        let sessionId = request.sessionId?.trim();
        if (request.newSession) {
          if (sessionId && (this.pendingSessions.has(sessionId) || current === sessionId)) {
            if (current !== sessionId) await this.client!.activateSession(sessionId);
            this.pendingSessions.delete(sessionId);
          } else {
            sessionId = await this.client!.createSession();
          }
        } else if (sessionId) {
          if (current !== sessionId) await this.client!.activateSession(sessionId);
        } else {
          sessionId = await this.client!.createSession();
        }
        const response = await this.client!.complete(request);
        return { ...response, sessionId };
      } finally { this.activeRequests--; }
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private assertConnected(): void {
    if (!this.client || this.status !== "ready" || !this.client.connected()) throw new Error(this.message || `DSH CDP ${this.port} 未连接`);
  }
}

export default DshPlugin;

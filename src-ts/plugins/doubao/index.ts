import type { AgentRequest, AgentResponse } from "../../agent";
import { DoubaoCdpClient, type DoubaoClient } from "./cdp-client";
import { resolveRuntimePort } from "../../plugin";

export const doubaoManifest = {
  id: "doubao",
  version: "1.0.4",
  displayName: "豆包",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health"],
  configSchema: "config.schema.json",
};

export class DoubaoPlugin {
  readonly manifest = doubaoManifest;
  private client?: DoubaoClient;
  private state: "stopped" | "ready" | "failed" = "stopped";
  private message = "";
  constructor(private readonly injectedClient?: DoubaoClient) {}

  private disposer?: () => void;
  async activate(context: { config: Readonly<Record<string, unknown>>; logger?: { warn?(message: string): void }; http?: { register(route: { method: string; path: string; handler: (request: any, response: any) => Promise<void> }): (() => void) | void }; runtime?: { ports?: Readonly<Record<string, number>> } }): Promise<void> {
    this.client = this.injectedClient ?? new DoubaoCdpClient({
      port: resolveRuntimePort(context.config, context.runtime, "doubao", "DOUBAO_CDP_PORT", 9227),
      conversationId: typeof context.config.conversationId === "string" ? context.config.conversationId : undefined,
      botId: typeof context.config.botId === "string" ? context.config.botId : undefined,
      pluginList: Array.isArray(context.config.pluginList) ? context.config.pluginList.filter((value): value is string => typeof value === "string") : undefined,
      timeoutMs: typeof context.config.timeoutMs === "number" ? context.config.timeoutMs : undefined,
    });
    try {
      await this.client.connect();
      if (context.http) this.disposer = context.http.register({ method: "POST", path: "/doubao/v1/chat/completions", handler: (request, response) => this.handleHttp(request, response) }) || undefined;
      this.state = "ready"; this.message = "";
    }
    catch (error) { this.state = "failed"; this.message = error instanceof Error ? error.message : String(error); context.logger?.warn?.(this.message); throw error; }
  }

  async deactivate(): Promise<void> {
    this.disposer?.(); this.disposer = undefined; this.client?.close(); this.client = undefined; this.state = "stopped";
  }

  async health(): Promise<{ status: "degraded" | "ready"; message?: string; details: Record<string, unknown> }> {
    return this.state === "ready" && this.client?.connected()
      ? { status: "ready", details: { adapter: "doubao", cdp: true } }
      : { status: "degraded", message: this.message || "豆包 CDP 未连接", details: { adapter: "doubao", cdp: false } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (this.state !== "ready" || !this.client) throw new Error("豆包插件未就绪");
    return { text: await this.client.direct(request.task) };
  }

  private async handleHttp(request: { on(event: string, listener: (...args: any[]) => void): void }, response: { statusCode: number; setHeader(name: string, value: string): void; end(body: string): void }): Promise<void> {
    let raw = "";
    for await (const chunk of request as any) raw += chunk;
    const payload = JSON.parse(raw || "{}");
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const last = messages.at(-1);
    const task = typeof last?.content === "string" ? last.content : "";
    if (!task.trim()) { response.statusCode = 400; response.end(JSON.stringify({ error: "缺少用户消息" })); return; }
    const result = await this.handle({ task });
    response.statusCode = 200; response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ id: `doubao-${Date.now()}`, object: "chat.completion", model: payload.model ?? "doubao", choices: [{ index: 0, message: { role: "assistant", content: result.text }, finish_reason: "stop" }] }));
  }
}

export default DoubaoPlugin;

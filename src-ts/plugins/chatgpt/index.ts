import type { AgentRequest, AgentResponse } from "../../agent";
import type { PluginContext, PluginHealth } from "../../plugin";
import { ChatgptCdpClient, type ChatgptClient, type SshOptions } from "./cdp-client";

export const chatgptManifest = {
  id: "chatgpt",
  version: "1.0.0",
  displayName: "ChatGPT（Codex）",
  type: "agent" as const,
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health"],
  configSchema: "config.schema.json",
};

export interface ChatgptPluginOptions { client?: ChatgptClient }

function port(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65_535
    ? value
    : fallback;
}

export class ChatgptPlugin {
  readonly manifest = chatgptManifest;
  private client?: ChatgptClient;
  private failure?: string;
  private remote = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ChatgptPluginOptions = {}) {}

  async activate(context: Pick<PluginContext, "config" | "logger">): Promise<void> {
    const config = context.config;
    const hasSshHost = config.sshHost !== undefined;
    const hasSshUser = config.sshUser !== undefined;
    if (hasSshHost !== hasSshUser || (hasSshHost && (
      typeof config.sshHost !== "string" || !config.sshHost.trim()
      || typeof config.sshUser !== "string" || !config.sshUser.trim()
    ))) {
      throw new Error("sshHost 和 sshUser 必须同时填写有效值");
    }
    if (config.sshKeyPath !== undefined && typeof config.sshKeyPath !== "string") {
      throw new Error("sshKeyPath 必须是字符串");
    }

    const ssh: SshOptions | undefined = hasSshHost ? {
      host: (config.sshHost as string).trim(),
      user: (config.sshUser as string).trim(),
      port: port(config.sshPort, 22),
      keyPath: typeof config.sshKeyPath === "string" ? config.sshKeyPath : undefined,
      remotePort: port(config.remoteCdpPort, 9230),
      localPort: port(config.localCdpPort, 9230),
    } : undefined;

    this.remote = Boolean(ssh);
    this.failure = undefined;
    this.client = this.options.client ?? new ChatgptCdpClient({
      port: port(config.localCdpPort, 9230),
      timeoutMs: typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : 30_000,
      ssh,
    });
    try {
      await this.client.connect();
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      context.logger.warn(this.failure);
      throw error;
    }
  }

  async deactivate(): Promise<void> {
    await this.queue;
    this.client?.close();
    this.client = undefined;
    this.remote = false;
  }

  async health(): Promise<PluginHealth> {
    return this.client?.connected()
      ? { status: "ready", details: { transport: "cdp", remote: this.remote } }
      : { status: "failed", message: this.failure ?? "ChatGPT CDP 未连接", details: { transport: "cdp", remote: this.remote } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!request.task.trim()) throw new Error("消息内容不能为空");
    if (!this.client?.connected()) throw new Error("ChatGPT CDP 未连接");

    const run = this.queue.then(() => this.client!.direct(request.task, request.timeoutMs));
    this.queue = run.then(() => undefined, () => undefined);
    return { text: await run, sessionId: request.sessionId };
  }
}

export { ChatgptCdpClient } from "./cdp-client";
export default ChatgptPlugin;

import type { AgentRequest, AgentResponse } from "../../agent";
import { OpenAIAdapter } from "./openai-adapter";
import { QwenCdpClient, type QwenClient } from "./cdp-client";
import { resolveRuntimePort } from "../../plugin";
import { findWindowsExecutable, launchAndWait } from "../desktop-launch";

export interface QwenworkManifest {
  id: "qwenwork";
  version: string;
  displayName: string;
  entry: string;
  apiVersion: string;
  process: "in-process";
  capabilities: string[];
  configSchema: string;
  defaults: { cdpPort: number; httpPort: number };
}

export const qwenworkManifest: QwenworkManifest = {
  id: "qwenwork",
  version: "1.0.4",
  displayName: "千问办公",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process",
  capabilities: ["chat", "openai-compatible", "health"],
  configSchema: "config.schema.json",
  defaults: { cdpPort: 9228, httpPort: 17893 },
};

export interface PluginLogger { info(message: string, fields?: Record<string, unknown>): void; error(message: string): void }
export interface PluginHttpRoute {
  method: string;
  path: string;
  handler: (req: unknown, res: unknown) => Promise<void> | void;
}
export interface PluginHttpRegistry { register(route: PluginHttpRoute): (() => void) | void }
export interface PluginContext {
  dataDir: string;
  config: Readonly<Record<string, unknown>>;
  logger?: PluginLogger;
  http?: PluginHttpRegistry;
  callPlugin?: (id: string, request: AgentRequest) => Promise<AgentResponse>;
  pluginStatus?: (id: string) => string | undefined;
  runtime?: { ports?: Readonly<Record<string, number>> };
}
export interface PluginHealth { status: "starting" | "ready" | "degraded" | "stopped" | "failed"; message?: string; details?: Record<string, unknown> }
export interface QwenworkPluginContract {
  readonly manifest: QwenworkManifest;
  activate(context: PluginContext): Promise<void>;
  deactivate(reason: "stop" | "reload" | "uninstall"): Promise<void>;
  health(): Promise<PluginHealth>;
  handle(request: AgentRequest): Promise<AgentResponse>;
}

export interface QwenworkPluginOptions {
  client?: QwenClient;
  cdpPort?: number;
  httpPort?: number;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Dynamic qwenwork plugin. It returns text to the platform and never emits AUN messages itself. */
export class QwenworkPlugin implements QwenworkPluginContract {
  readonly manifest = qwenworkManifest;
  private readonly injectedClient?: QwenClient;
  private client?: QwenClient;
  private adapter?: OpenAIAdapter;
  private readonly configuredCdpPort?: number;
  private activeCdpPort?: number;
  private configuredHttpPort?: number;
  private relayTarget?: "dsh";
  private callPlugin?: PluginContext["callPlugin"];
  private pluginStatus?: PluginContext["pluginStatus"];
  private disposers: Array<() => void> = [];
  private requestQueue: Promise<unknown> = Promise.resolve();
  private state: PluginHealth["status"] = "stopped";
  private message = "";

  constructor(options: QwenworkPluginOptions = {}) {
    this.injectedClient = options.client;
    this.configuredCdpPort = options.cdpPort;
    this.configuredHttpPort = options.httpPort;
  }

  async activate(context: PluginContext): Promise<void> {
    if (this.state === "ready") return;
    this.state = "starting";
    try {
      const config = context.config;
      const relayTarget = config.relayTarget;
      if (relayTarget !== undefined && relayTarget !== "dsh") throw new Error("无效的中继目标，仅支持 dsh");
      if (relayTarget === "dsh" && !context.callPlugin) throw new Error("中继目标 dsh 不可调用");
      this.relayTarget = relayTarget === "dsh" ? relayTarget : undefined;
      this.callPlugin = context.callPlugin;
      this.pluginStatus = context.pluginStatus;
      this.activeCdpPort = resolveRuntimePort(config, context.runtime, "qwenwork", "QWEN_CDP_PORT", this.configuredCdpPort ?? qwenworkManifest.defaults.cdpPort);
      if (!this.relayTarget) {
        const client = this.injectedClient ?? new QwenCdpClient({
          port: this.activeCdpPort,
          subChatId: typeof config.subChatId === "string" ? config.subChatId : undefined,
          chatId: typeof config.chatId === "string" ? config.chatId : undefined,
          workspace: typeof config.workspace === "string" ? config.workspace : undefined,
        });
        this.client = client;
        try { await client.connect(); }
        catch (first) {
          if (config.autoStart === false || this.injectedClient || process.platform !== "win32") throw first;
          const executable = await findWindowsExecutable("QwenWorkCN.exe", typeof config.executablePath === "string" ? config.executablePath : undefined);
          if (!executable) throw new Error("未找到 QwenWorkCN.exe，请配置 executablePath");
          context.logger?.info(`千问办公已启动，等待 CDP ${this.activeCdpPort}`);
          try { await launchAndWait(executable, [`--remote-debugging-port=${this.activeCdpPort}`], () => client.connect(), typeof config.startupTimeoutMs === "number" ? config.startupTimeoutMs : 30_000); }
          catch (error) { throw new Error(`已启动千问办公，但 CDP ${this.activeCdpPort} 未就绪：${error instanceof Error ? error.message : String(error)}`); }
        }
      }
      this.adapter = new OpenAIAdapter((prompt, signal) => this.enqueue(() => this.complete(prompt, asNumber(config.timeoutMs, 240_000), signal)), {
        onLog: (message) => context.logger?.info(message),
        onExchange: (direction, text, peer, agentAid) => context.logger?.info("千问通信", { direction, text, peer, agentAid }),
      });
      if (context.http) {
        this.registerRoutes(context.http);
      } else {
        this.configuredHttpPort = asNumber(config.httpPort, this.configuredHttpPort ?? qwenworkManifest.defaults.httpPort);
        if (this.configuredHttpPort > 0) await this.adapter.listen(this.configuredHttpPort);
      }
      this.state = "ready";
      this.message = "";
    } catch (error) {
      this.state = "failed";
      this.message = error instanceof Error ? error.message : String(error);
      context.logger?.error(this.message);
      await this.cleanup();
      throw error;
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    await this.cleanup();
    this.state = "stopped";
  }

  async health(): Promise<PluginHealth> {
    const details = { cdpPort: this.activeCdpPort ?? qwenworkManifest.defaults.cdpPort, httpPort: this.configuredHttpPort ?? qwenworkManifest.defaults.httpPort };
    if (this.state === "ready" && this.relayTarget && this.pluginStatus?.(this.relayTarget) !== "ready") return { status: "degraded", message: "DSH 中继目标未就绪", details: { ...details, relayTarget: this.relayTarget } };
    if (this.state === "ready" && this.client && !this.client.connected()) return { status: "degraded", message: "千问 CDP 已断开", details };
    return { status: this.state, ...(this.message ? { message: this.message } : {}), details };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (this.state !== "ready" || (!this.relayTarget && !this.client)) throw new Error("qwenwork 插件未就绪");
    const text = await this.enqueue(() => this.complete(request.task, request.timeoutMs ?? 240_000));
    return { text };
  }

  private async complete(prompt: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    if (this.relayTarget) {
      const response = await this.callPlugin!(this.relayTarget, { task: prompt, timeoutMs });
      return response.text;
    }
    if (!this.client) throw new Error("qwenwork 插件未就绪");
    return this.client.direct(prompt, timeoutMs, signal);
  }

  private registerRoutes(http: PluginHttpRegistry): void {
    if (!this.adapter) return;
    const handler = (req: unknown, res: unknown) => this.adapter!.handle(req as never, res as never);
    for (const [method, path] of [["GET", "/v1/models"], ["POST", "/v1/chat/completions"], ["OPTIONS", "/v1/chat/completions"]] as const) {
      const disposer = http.register({ method, path, handler });
      if (typeof disposer === "function") this.disposers.push(disposer);
    }
  }

  private async cleanup(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) dispose();
    await this.adapter?.close();
    this.adapter = undefined;
    this.client?.close();
    this.client = undefined;
    this.relayTarget = undefined;
    this.callPlugin = undefined;
    this.pluginStatus = undefined;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.requestQueue.then(operation, operation);
    this.requestQueue = run.then(() => undefined, () => undefined);
    return run;
  }
}

export function createQwenworkPlugin(options: QwenworkPluginOptions = {}): QwenworkPlugin {
  return new QwenworkPlugin(options);
}

export default createQwenworkPlugin;

import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { OpenAIAdapter } from "./openai-adapter";
import { isQwenApiUnavailableReply, QwenCdpClient, type QwenClient } from "./cdp-client";
import { resolveRuntimePort } from "../../plugin";
import { findWindowsExecutable, launchAndWait } from "../desktop-launch";
import { QwenworkSessionHistoryProvider } from "./session-history";
import type { SessionHistoryProvider } from "../../session-history";

const CHAT_HEARTBEAT_INTERVAL_MS = 2 * 60 * 60_000;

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
  version: "1.0.21",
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
  healthIntervalMs?: number;
  restartDesktop?: () => Promise<void>;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** 千问插件由后台守护，所有通道共用请求队列和恢复流程。 */
export class QwenworkPlugin implements QwenworkPluginContract {
  readonly manifest = qwenworkManifest;
  sessionHistory?: SessionHistoryProvider;
  get attachmentInput(): boolean { return Boolean(this.relayTarget || this.client?.attachmentInput); }
  sessionOperations: readonly string[] = [];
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
  private readonly healthIntervalMs: number;
  private readonly restartDesktop?: () => Promise<void>;
  private healthTimer?: NodeJS.Timeout;
  private recovery?: Promise<void>;
  private restart?: () => Promise<void>;
  private context?: PluginContext;
  private checking = false;
  private failures = 0;
  private lastHeartbeatAttempt?: string;
  private lastHeartbeat?: string;
  private restarts = 0;
  private busy = false;
  private taskCount = 0;
  private stopped = true;

  constructor(options: QwenworkPluginOptions = {}) {
    this.injectedClient = options.client;
    this.configuredCdpPort = options.cdpPort;
    this.configuredHttpPort = options.httpPort;
    this.healthIntervalMs = options.healthIntervalMs ?? 30_000;
    this.restartDesktop = options.restartDesktop;
  }

  async activate(context: PluginContext): Promise<void> {
    if (this.state === "ready") return;
    this.state = "starting";
    this.stopped = false;
    this.lastHeartbeatAttempt = undefined;
    this.lastHeartbeat = undefined;
    this.context = context;
    try {
      const config = context.config;
      const relayTarget = config.relayTarget;
      if (relayTarget !== undefined && relayTarget !== "dsh") throw new Error("无效的中继目标，仅支持 dsh");
      if (relayTarget === "dsh" && !context.callPlugin) throw new Error("中继目标 dsh 不可调用");
      this.relayTarget = relayTarget === "dsh" ? relayTarget : undefined;
      this.callPlugin = context.callPlugin;
      this.pluginStatus = context.pluginStatus;
      this.activeCdpPort = resolveRuntimePort(config, context.runtime, "qwenwork", "QWEN_CDP_PORT", this.configuredCdpPort ?? qwenworkManifest.defaults.cdpPort);
      this.sessionHistory = new QwenworkSessionHistoryProvider({
        scope: `qwenwork:cdp:${this.activeCdpPort}`,
        unavailableReason: () => this.relayTarget ? "千问办公中继模式不支持原生历史读取" : this.busy ? "千问办公当前忙，暂不读取历史" : this.recovery ? "千问办公正在恢复，暂不读取历史" : this.client && !this.client.connected() ? "千问办公当前离线，暂不读取历史" : this.state !== "ready" ? "千问办公当前未就绪，暂不读取历史" : "",
        query: async (path, input) => {
          if (!this.client?.queryHistory) throw new Error("当前千问客户端没有只读会话查询能力");
          return this.client.queryHistory(path, input);
        },
      });
      if (!this.relayTarget) {
        const client = this.injectedClient ?? new QwenCdpClient({
          port: this.activeCdpPort,
          dataDir: context.dataDir,
          subChatId: typeof config.subChatId === "string" ? config.subChatId : undefined,
          chatId: typeof config.chatId === "string" ? config.chatId : undefined,
          workspace: typeof config.workspace === "string" ? config.workspace : undefined,
        });
        this.client = client;
        this.restart = async () => {
          if (config.autoStart === false) throw new Error("千问自动启动已禁用");
          if (process.platform !== "win32") throw new Error("仅支持在 Windows 上自动重启千问办公");
          const executable = await findWindowsExecutable("QwenWorkCN.exe", typeof config.executablePath === "string" ? config.executablePath : undefined);
          if (!executable) throw new Error("未找到 QwenWorkCN.exe，请配置 executablePath");
          context.logger?.info("正在自动重启千问办公", { executablePath: executable });
          await promisify(execFile)("taskkill", ["/IM", "QwenWorkCN.exe", "/T", "/F"], { timeout: 10_000 }).catch(() => undefined);
          await launchAndWait(executable, [`--remote-debugging-port=${this.activeCdpPort}`], async () => {
            try { await client.connect(); }
            catch (error) { client.close(); throw error; }
          }, asNumber(config.startupTimeoutMs, 60_000));
        };
        try { await client.connect(); }
        catch (first) {
          if (config.autoStart === false || this.injectedClient || process.platform !== "win32") throw first;
          const executable = await findWindowsExecutable("QwenWorkCN.exe", typeof config.executablePath === "string" ? config.executablePath : undefined);
          if (!executable) throw new Error("未找到 QwenWorkCN.exe，请配置 executablePath");
          context.logger?.info(`正在启动千问办公，等待 CDP ${this.activeCdpPort}`, { executablePath: executable });
          try { await launchAndWait(executable, [`--remote-debugging-port=${this.activeCdpPort}`], () => client.connect(), typeof config.startupTimeoutMs === "number" ? config.startupTimeoutMs : 30_000); }
          catch (error) { throw new Error(`已启动千问办公，但 CDP ${this.activeCdpPort} 未就绪：${error instanceof Error ? error.message : String(error)}`); }
        }
      }
      this.adapter = new OpenAIAdapter((prompt, signal) => this.enqueueTask(() => this.complete(prompt, asNumber(config.timeoutMs, 240_000), signal)), {
        onLog: (message) => context.logger?.info(message),
        onExchange: (direction, text, peer, agentAid) => context.logger?.info("千问通信", { direction, text, peer, agentAid }),
      });
      this.sessionOperations = this.client?.createSession ? ["new"] : [];
      if (context.http) {
        this.registerRoutes(context.http);
      } else {
        this.configuredHttpPort = asNumber(config.httpPort, this.configuredHttpPort ?? qwenworkManifest.defaults.httpPort);
        if (this.configuredHttpPort > 0) await this.adapter.listen(this.configuredHttpPort);
      }
      this.state = "ready";
      this.message = "";
      this.startHealthWatch();
      void this.checkHealth();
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
    this.stopped = true;
  }

  async health(): Promise<PluginHealth> {
    const details = { cdpPort: this.activeCdpPort ?? qwenworkManifest.defaults.cdpPort, httpPort: this.configuredHttpPort ?? qwenworkManifest.defaults.httpPort, lastHeartbeat: this.lastHeartbeat, restarts: this.restarts, recovering: Boolean(this.recovery) };
    if (this.state === "ready" && this.relayTarget && this.pluginStatus?.(this.relayTarget) !== "ready") return { status: "degraded", message: "DSH 中继目标未就绪", details: { ...details, relayTarget: this.relayTarget } };
    if (this.state === "ready" && this.client && !this.client.connected()) return { status: "degraded", message: "千问 CDP 已断开", details };
    return { status: this.state, ...(this.message ? { message: this.message } : {}), details };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (this.recovery) await this.recovery;
    if (this.state === "stopped" || (!this.relayTarget && !this.client)) throw new Error("qwenwork 插件未就绪");
    return this.enqueueTask(() => this.completeRequest(request));
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error(`千问办公不支持会话操作：${String(request.operation)}`);
    const sessionId = request.sessionId?.trim();
    if (!sessionId) throw new Error("千问办公新会话缺少 sessionId");
    if (this.busy || this.recovery) throw new Error("千问办公当前忙，无法创建新会话");
    if (!this.client?.createSession) throw new Error("千问办公当前传输不支持新建会话");
    if (!this.client.connected()) throw new Error("千问办公 CDP 未连接");
    return this.enqueueTask(async () => {
      await this.client!.createSession!(request.name);
      return { text: "千问办公已创建新会话", sessionId };
    });
  }

  private async complete(prompt: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    if (this.relayTarget) {
      const response = await this.callPlugin!(this.relayTarget, { task: prompt, timeoutMs });
      return response.text;
    }
    if (!this.client) throw new Error("qwenwork 插件未就绪");
    try {
      if (!this.client.connected()) throw new Error("千问 CDP 已断开，等待空闲后自动恢复");
      const reply = await this.client.direct(prompt, timeoutMs, signal);
      if (isQwenApiUnavailableReply(reply)) throw new Error("千问生成接口不可用");
      this.failures = 0;
      this.state = "ready";
      this.message = "";
      return reply;
    } catch (error) {
      if (!signal?.aborted) {
        this.message = error instanceof Error ? error.message : String(error);
        this.failures = this.client.connected() ? 0 : 2;
        this.state = "degraded";
      }
      throw error;
    }
  }

  private async completeRequest(request: AgentRequest): Promise<AgentResponse> {
    if (this.relayTarget) {
      return this.callPlugin!(this.relayTarget, request);
    }
    if (!this.client) throw new Error("qwenwork 插件未就绪");
    try {
      if (!this.client.connected()) throw new Error("千问 CDP 已断开，等待空闲后自动恢复");
      if (request.attachments?.length && (!this.client.attachmentInput || !this.client.complete)) throw new Error("千问当前客户端不支持附件输入");
      const response = this.client.complete
        ? await this.client.complete(request.task, request.timeoutMs ?? 240_000, undefined, undefined, request.attachments)
        : { text: await this.complete(request.task, request.timeoutMs ?? 240_000) };
      if (isQwenApiUnavailableReply(response.text)) throw new Error("千问生成接口不可用");
      this.failures = 0;
      this.state = "ready";
      this.message = "";
      return response;
    } catch (error) {
      this.message = error instanceof Error ? error.message : String(error);
      this.failures = this.client.connected() ? 0 : 2;
      this.state = "degraded";
      throw error;
    }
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
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    this.state = "stopped";
    this.stopped = true;
    await this.requestQueue;
    if (this.recovery) await this.recovery;
    for (const dispose of this.disposers.splice(0)) dispose();
    await this.adapter?.close();
    this.adapter = undefined;
    this.client?.close();
    this.client = undefined;
    this.relayTarget = undefined;
    this.callPlugin = undefined;
    this.pluginStatus = undefined;
  }

  private startHealthWatch(): void {
    if (this.relayTarget || (!this.client?.healthCheck && !this.client?.chatHeartbeat) || this.healthTimer) return;
    this.healthTimer = setInterval(() => { void this.checkHealth(); }, this.healthIntervalMs);
    this.healthTimer.unref();
  }

  private async checkHealth(): Promise<void> {
    if (this.checking || this.busy || this.recovery || this.state === "stopped" || (!this.client?.healthCheck && !this.client?.chatHeartbeat)) return;
    const client = this.client;
    this.checking = true;
    await this.enqueue(async () => { try {
      if (this.stopped || this.busy) return;
      if (!client.connected()) { await this.recover(); return; }
      if (client.chatHeartbeat && (!this.lastHeartbeatAttempt || Date.now() - Date.parse(this.lastHeartbeatAttempt) >= CHAT_HEARTBEAT_INTERVAL_MS)) {
        this.lastHeartbeatAttempt = new Date().toISOString();
        await client.chatHeartbeat();
        this.lastHeartbeat = new Date().toISOString();
        this.state = "ready";
        this.message = "";
      } else {
        await client.healthCheck?.();
      }
      if (this.stopped) return;
      this.failures = 0;
    }
    catch (error) {
      if (this.stopped) return;
      this.state = "degraded";
      this.message = error instanceof Error ? error.message : String(error);
      this.context?.logger?.error(`千问心跳失败：${this.message}`);
      if (++this.failures >= 2 && !client.connected()) await this.recover();
    } finally { this.checking = false; } });
  }

  private async recover(): Promise<void> {
    if (this.recovery) return this.recovery;
    if (this.stopped || this.busy) return;
    const client = this.client;
    if (!client || client.connected()) return;
    this.recovery = (async () => {
      this.state = "starting";
      this.context?.logger?.info("千问自动恢复开始", { reason: this.message });
      client.close();
      if (this.restartDesktop) await this.restartDesktop();
      else if (this.restart) await this.restart();
      await client.connect();
      if (client.chatHeartbeat) this.lastHeartbeatAttempt = new Date().toISOString();
      await this.verifyConnection(client);
      if (this.stopped) { client.close(); return; }
      this.state = "ready";
      this.message = "";
      this.failures = 0;
      if (client.chatHeartbeat) this.lastHeartbeat = new Date().toISOString();
      this.restarts += 1;
      this.context?.logger?.info("千问自动恢复成功", { restarts: this.restarts });
    })().catch((error) => {
      if (this.stopped) return;
      this.state = "failed";
      this.message = error instanceof Error ? error.message : String(error);
      this.context?.logger?.error(`千问自动恢复失败，下次心跳继续重试：${this.message}`);
    }).finally(() => { this.recovery = undefined; });
    return this.recovery;
  }

  private async verifyConnection(client: QwenClient): Promise<void> {
    if (client.chatHeartbeat) await client.chatHeartbeat();
    else await client.healthCheck?.();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.requestQueue.then(operation, operation);
    this.requestQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private enqueueTask<T>(operation: () => Promise<T>): Promise<T> {
    this.taskCount += 1;
    this.busy = true;
    return this.enqueue(operation).finally(() => {
      this.taskCount -= 1;
      this.busy = this.taskCount > 0;
    });
  }
}

export function createQwenworkPlugin(options: QwenworkPluginOptions = {}): QwenworkPlugin {
  return new QwenworkPlugin(options);
}

export default createQwenworkPlugin;

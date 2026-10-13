import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import { resolveRuntimePort, type PluginContext, type PluginHealth } from "../../plugin";
import { WorkbuddyCdpClient, type WorkbuddyClient } from "./cdp-client";
import { callCli, findCli } from "./cli-client";

export const workbuddyManifest = {
  id: "workbuddy", version: "1.1.2", displayName: "WorkBuddy", type: "agent" as const,
  entry: "dist/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

export interface WorkbuddyPluginOptions { client?: WorkbuddyClient; executablePath?: string; cdpPort?: number }
type Transport = "auto" | "cli" | "cdp";

export function extractExpertQuery(task: string): string | undefined {
  const text = task.normalize("NFKC");
  const match = text.match(/^(?:请)?(?:只要|调用|使用|帮我找|找|用|选择|切换到)\s*[“「"]?([^，。！？,!?\n“「"]{2,30}?专家(?:团)?)(?!技能)/)
    ?? text.match(/^([A-Za-z\u4e00-\u9fff]{2,24}?专家(?:团)?)(?=[，。！,!:：\s]|$)/);
  return match?.[1]?.trim() || undefined;
}

function findExecutable(configured?: string): string | undefined {
  if (configured) return existsSync(resolve(configured)) ? resolve(configured) : undefined;
  const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  return [join(local, "Programs", "WorkBuddy", "WorkBuddy.exe"), "D:\\Programs\\WorkBuddy\\WorkBuddy.exe"].find(existsSync);
}

export class WorkbuddyPlugin {
  readonly manifest = workbuddyManifest;
  private client?: WorkbuddyClient;
  private process?: ChildProcess;
  private cliPath?: string;
  private model?: string;
  private transport: Transport = "auto";
  private timeoutMs = 240_000;
  private queue: Promise<unknown> = Promise.resolve();
  private failure?: string;
  private expertSession = false;

  constructor(private readonly options: WorkbuddyPluginOptions = {}) {}

  async activate(context: Pick<PluginContext, "config" | "logger" | "runtime">): Promise<void> {
    const config = context.config;
    if (config.transport !== undefined && !["auto", "cli", "cdp"].includes(String(config.transport))) throw new Error("transport 只能是 auto、cli 或 cdp");
    this.transport = (config.transport as Transport | undefined) ?? "auto";
    this.timeoutMs = typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : 240_000;
    this.model = typeof config.model === "string" && config.model.trim() ? config.model : undefined;
    this.cliPath = findCli(typeof config.cliPath === "string" ? config.cliPath : undefined);
    this.failure = undefined;
    if (this.transport === "cli") {
      if (!this.cliPath) throw new Error("未找到 CodeBuddy CLI，请配置 cliPath");
      return;
    }
    const port = resolveRuntimePort(config, context.runtime, "workbuddy", "WORKBUDDY_CDP_PORT", this.options.cdpPort ?? 9229);
    this.client = this.options.client ?? new WorkbuddyCdpClient({ port });
    try { await this.connectOrStart(config, context.logger, port); }
    catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      this.client.close(); this.client = undefined;
      if (this.transport === "cdp" || !this.cliPath) throw error;
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    await this.queue;
    this.client?.close(); this.client = undefined;
    // WorkBuddy 是用户桌面应用，插件停止时不结束桌面进程。
    this.process = undefined;
  }

  async health(): Promise<PluginHealth> {
    if (this.client?.connected()) return { status: "ready", details: { transport: "cdp" } };
    if (this.cliPath && existsSync(this.cliPath)) return { status: "ready", details: { transport: "cli" } };
    return { status: "failed", message: this.failure ?? "WorkBuddy 未连接", details: { transport: this.transport } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!request.task.trim()) throw new Error("消息内容不能为空");
    const run = this.queue.then(() => this.complete(request), () => this.complete(request));
    this.queue = run.then(() => undefined, () => undefined);
    return { text: await run, sessionId: request.sessionId };
  }

  private async complete(request: AgentRequest): Promise<string> {
    const timeout = request.timeoutMs ?? this.timeoutMs;
    const expert = extractExpertQuery(request.task);
    if (expert) {
      if (!this.client?.connected()) throw new Error(`专家请求需要已连接的 WorkBuddy 桌面端：${expert}`);
      this.expertSession = true;
      return this.client.direct(request.task, timeout, expert);
    }
    if (this.cliPath && this.transport !== "cdp") return callCli(this.cliPath, request.task, request.sessionId ?? "local-test", timeout, this.model);
    if (!this.client?.connected()) throw new Error("WorkBuddy CDP 未连接");
    const reset = this.expertSession;
    this.expertSession = false;
    return this.client.direct(request.task, timeout, undefined, reset);
  }

  private async connectOrStart(config: Readonly<Record<string, unknown>>, logger: PluginContext["logger"], port: number): Promise<void> {
    try { await this.client!.connect(); return; }
    catch (first) {
      if (config.autoStart === false || this.options.client) throw first;
      const executable = findExecutable(typeof config.executablePath === "string" ? config.executablePath : this.options.executablePath);
      if (!executable) throw new Error("未找到 WorkBuddy.exe，请配置 executablePath");
      this.process = spawn(executable, [`--remote-debugging-port=${port}`], { detached: true, stdio: "ignore", windowsHide: false });
      this.process.unref();
      logger.info(`WorkBuddy 已启动，等待 CDP ${port}`);
      const deadline = Date.now() + (typeof config.startupTimeoutMs === "number" ? config.startupTimeoutMs : 30_000);
      let last: unknown = first;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        try { await this.client!.connect(); return; } catch (error) { last = error; }
      }
      throw last instanceof Error ? last : new Error("WorkBuddy CDP 启动超时");
    }
  }
}

export default WorkbuddyPlugin;

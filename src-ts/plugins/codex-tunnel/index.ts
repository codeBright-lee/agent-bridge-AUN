import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import type { Plugin, PluginContext, PluginDeactivateOptions, PluginHealth } from "../../plugin";
import { CodexAppServerClient, type CodexAppServerOptions } from "./app-server-client";
import { chooseLoadedThread } from "./thread-router";

export const manifest = {
  id: "codex-tunnel", version: "1.0.0-test.20261120.1", displayName: "Codex 进程通道", type: "agent" as const,
  entry: "dist/src-ts/plugins/codex-tunnel/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};
interface Binding { sessionId: string; threadId: string; identity: string; socketPath: string }
function textConfig(config: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = config[key]; return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function timeoutConfig(config: Readonly<Record<string, unknown>>): number {
  const value = config.timeoutMs; return typeof value === "number" && Number.isSafeInteger(value) && value >= 1000 && value <= 2_147_483_647 ? value : 1_200_000;
}
function socketPath(config: Readonly<Record<string, unknown>>): string {
  const configured = textConfig(config, "socketPath"); if (configured) return configured;
  const home = textConfig(config, "codexHome") ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return join(home, "app-server-control", "app-server-control.sock");
}
export class CodexTunnelPlugin implements Plugin {
  readonly manifest = manifest;
  private client?: CodexAppServerClient;
  private context?: PluginContext;
  private failure?: string;
  private bindings: Binding[] = [];
  private busy = false;

  async activate(context: PluginContext): Promise<void> {
    this.context = context; this.failure = undefined;
    try {
      const data: unknown = JSON.parse(await readFile(join(context.dataDir, "bindings.json"), "utf8"));
      if (!Array.isArray(data) || !data.every(v => v && [v.sessionId, v.threadId, v.identity, v.socketPath].every(s => typeof s === "string" && s))) throw new Error("Codex 会话绑定文件无效，拒绝猜测目标");
      this.bindings = data;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.bindings = []; }
    const terminalPid = context.config.terminalPid;
    if (terminalPid !== undefined && (!Number.isSafeInteger(terminalPid) || Number(terminalPid) <= 0)) throw new Error("Codex CMD 进程 PID 必须是正整数");
    const options: CodexAppServerOptions = { socketPath: socketPath(context.config), timeoutMs: timeoutConfig(context.config), clientVersion: manifest.version, ...(terminalPid ? { terminalPid: Number(terminalPid) } : {}) };
    this.client = new CodexAppServerClient(options);
    try { await this.client.connect(); }
    catch (error) { this.failure = error instanceof Error ? error.message : String(error); context.logger.error("Codex 进程通道连接失败", { error: this.failure, socketPath: options.socketPath }); this.client.close(); throw error; }
  }
  async deactivate(_reason: "stop" | "reload" | "uninstall", _options?: PluginDeactivateOptions): Promise<void> {
    this.client?.close(); this.client = undefined; this.context = undefined;
  }
  async health(): Promise<PluginHealth> {
    return this.client?.connected() ? { status: "ready", details: { transport: "codex-app-server", mode: "existing-process" } } : { status: "failed", message: this.failure ?? "原 Codex socket 已断开，请检查原 CMD 进程", details: { transport: "codex-app-server", mode: "existing-process" } };
  }
  async handle(request: AgentRequest): Promise<AgentResponse> {
    const client = this.client, context = this.context;
    if (!client?.connected() || !context) throw new Error(this.failure ?? "Codex app-server 未连接，请检查原 CMD 进程并重载插件");
    if (this.busy) throw new Error("Codex 通道正在处理另一条消息，请等待本轮完成");
    if (request.attachments?.length) throw new Error("Codex 进程通道暂不支持附件输入");
    const task = request.task?.trim(); if (!task) throw new Error("Codex 消息内容不能为空");
    this.busy = true;
    try {
      const key = request.sessionId?.trim() || randomUUID();
      let binding = this.bindings.find(item => item.sessionId === key);
      if (!binding && request.sessionId && !request.newSession) throw new Error("Codex 会话绑定不存在，拒绝将旧会话投递到其他线程");
      const thread = chooseLoadedThread(await client.loadedThreads(), binding?.threadId, textConfig(context.config, "threadId"), textConfig(context.config, "cwd"));
      const path = socketPath(context.config), identity = client.getIdentity();
      if (binding && (binding.identity !== identity || binding.socketPath !== path)) throw new Error("Codex 原进程或 socket 已变化，拒绝自动迁移旧会话");
      if (this.bindings.some(item => item.threadId === thread.id && item.sessionId !== key)) throw new Error(`Codex 线程 ${thread.id} 已绑定其他 AUN 会话，拒绝串线`);
      if (!binding) {
        binding = { sessionId: key, threadId: thread.id, identity, socketPath: path };
        await mkdir(context.dataDir, { recursive: true, mode: 0o700 });
        const file = join(context.dataDir, "bindings.json"), pending = `${file}.${randomUUID()}.tmp`;
        await writeFile(pending, JSON.stringify([...this.bindings, binding]) + "\n", { mode: 0o600 });
        await rename(pending, file); this.bindings.push(binding);
      }
      const reply = await client.startTurn(thread.id, task, request.signal, request.onMessage ? text => request.onMessage!(text, { delta: true }) : undefined, request.timeoutMs ?? timeoutConfig(context.config));
      return { text: reply.text, sessionId: binding.sessionId };
    } finally { this.busy = false; }
  }
}
export default CodexTunnelPlugin;

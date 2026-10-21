import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import type { PluginContext, PluginHealth, PluginLogger } from "../../plugin";
import { ChatgptCdpClient, type ChatgptClient, type SshOptions } from "./cdp-client";
import { ChatgptSessionStore, formatSessions, type ChatgptSession } from "./session-store";

export const chatgptManifest = {
  id: "chatgpt",
  version: "1.0.8",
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
  sessionOperations: readonly string[] = [];
  get attachmentInput(): boolean { return this.client?.attachmentInput === true; }
  private client?: ChatgptClient;
  private failure?: string;
  private remote = false;
  private queue: Promise<unknown> = Promise.resolve();
  private store?: ChatgptSessionStore;
  private logger?: PluginLogger;

  constructor(private readonly options: ChatgptPluginOptions = {}) {}

  async activate(context: Pick<PluginContext, "config" | "logger"> & Partial<Pick<PluginContext, "dataDir">>): Promise<void> {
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
    this.logger = context.logger;
    this.store = new ChatgptSessionStore(context.dataDir, JSON.stringify(ssh
      ? [ssh.host, ssh.user, ssh.port, ssh.remotePort]
      : ["local", port(config.localCdpPort, 9230)]));
    await this.store.load();
    this.failure = undefined;
    this.client = this.options.client ?? new ChatgptCdpClient({
      port: port(config.localCdpPort, 9230),
      dataDir: context.dataDir,
      timeoutMs: typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : 30_000,
      ssh,
    });
    this.sessionOperations = this.client.createSession ? ["new"] : [];
    try {
      await this.client.connect();
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      context.logger.warn(this.failure);
      if (!this.store.sessions.length) throw error;
    }
  }

  async deactivate(): Promise<void> {
    await this.queue;
    await this.store?.drain();
    this.client?.close();
    this.client = undefined;
    this.remote = false;
  }

  async health(): Promise<PluginHealth> {
    return this.client?.connected()
      ? { status: "ready", details: { transport: "cdp", remote: this.remote } }
      : { status: this.client && this.store?.sessions.length ? "degraded" : "failed", message: this.failure ?? "ChatGPT CDP 未连接", details: { transport: "cdp", remote: this.remote } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!request.task.trim()) throw new Error("消息内容不能为空");
    if (!this.client || !this.store) throw new Error("ChatGPT 插件未启动");
    const run = this.queue.then(() => this.run(request));
    this.queue = run.then(() => undefined, () => undefined);
    const result = await run;
    return { ...(typeof result === "string" ? { text: result } : result), sessionId: request.sessionId };
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error(`ChatGPT 不支持会话操作：${String(request.operation)}`);
    const sessionId = request.sessionId?.trim();
    if (!sessionId) throw new Error("ChatGPT 新会话缺少 sessionId");
    if (!this.client?.createSession || !this.client.listSessions || !this.store) throw new Error("ChatGPT 当前传输不支持新建会话");
    const run = this.queue.then(async () => {
      const existing = new Set((await this.client!.listSessions!()).map(item => JSON.stringify([item.host, item.id])));
      const created = await this.client!.createSession!(request.name);
      if (created) {
        this.store!.remember(created, "", "");
        this.store!.bindings[sessionId] = created;
      } else {
        delete this.store!.bindings[sessionId];
        this.store!.pendingBindings[sessionId] = [...existing];
      }
      this.persist();
      return { text: "ChatGPT 已创建新会话", sessionId };
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private persist(): void {
    void this.store!.save().catch(error => this.logger?.warn("ChatGPT 会话缓存保存失败", { error: String(error) }));
  }

  private async synchronize(): Promise<void> {
    if (!this.client!.connected()) await this.client!.connect();
    if (!this.client!.listSessions) throw new Error("当前 ChatGPT 客户端不支持会话列表");
    this.store!.synchronize(await this.client!.listSessions());
    this.persist();
  }

  private async select(session: ChatgptSession): Promise<void> {
    if (!this.client!.connected()) await this.client!.connect();
    if (!this.client!.switchSession) throw new Error("当前 ChatGPT 客户端不支持会话切换");
    const active = await this.client!.activeSession?.();
    if (active?.id === session.id && active.host === session.host) return;
    try { await this.client!.switchSession(session); }
    catch (error) {
      // 目标消失时只重新同步一次；不在其他会话中代替发送。
      if (!String(error).includes("找不到目标会话")) throw error;
      await this.synchronize();
      const updated = this.store!.sessions.find(item => item.id === session.id && item.host === session.host);
      if (!updated) throw new Error("ChatGPT 目标会话已删除或不在当前侧栏，请刷新最近任务");
      await this.client!.switchSession(updated);
    }
  }

  private async run(request: AgentRequest): Promise<string | AgentResponse> {
    const store = this.store!;
    const text = request.task.trim();
    const refresh = /^(?:刷新最近任务|刷新任务列表|刷新最近会话)$/.test(text);
    const listing = /^(?:最近任务|列出最近会话|有哪些已保存的 ChatGPT 任务)[？?。]?$/.test(text);
    if (refresh || listing) {
      if (refresh || !store.fresh()) {
        try { await this.synchronize(); }
        catch (error) {
          if (refresh || !store.sessions.length) throw error;
          return `远程暂不可用，以下是本地缓存（同步时间：${store.updatedAt}）：\n${formatSessions(store.sessions)}`;
        }
      }
      return `最近会话（当前侧栏缓存；同步时间：${store.updatedAt}）：\n${formatSessions(store.sessions)}`;
    }
    const explicit = text.match(/^切换会话\s*[:：]\s*([^；;\n]+)(?:[；;\n]\s*([\s\S]+))?$/);
    const natural = text.match(/^(?:继续处理|接着处理|继续任务|切换到)\s*(.+?)[。]?$/);
    const query = explicit?.[1].trim() ?? natural?.[1].trim();
    let selected: ChatgptSession | undefined;
    if (query) {
      if (!store.fresh()) await this.synchronize();
      let matches = store.match(query);
      if (!matches.length) { await this.synchronize(); matches = store.match(query); }
      if (!matches.length) return `没有找到会话：${query}。请发送“最近任务”查看可用标题。`;
      if (matches.length > 1) return `找到多个会话，请用完整标题或会话 ID 指定：\n${formatSessions(matches)}`;
      selected = matches[0];
      await this.select(selected);
      if (request.sessionId) store.bindings[request.sessionId] = selected;
      this.persist();
      if ((explicit && !explicit[2]) || text.startsWith("切换到")) return `已切换到：${selected.title}。后续消息将继续此会话。`;
    } else if (request.sessionId && store.bindings[request.sessionId]) {
      selected = store.bindings[request.sessionId];
      await this.select(selected);
    }
    if (!this.client!.connected()) await this.client!.connect();
    selected ??= await this.client!.activeSession?.();
    const message = explicit?.[2]?.trim() || request.task;
    const reply = await this.client!.direct(message, request.timeoutMs, request.attachments);
    const baseline = request.sessionId ? store.pendingBindings[request.sessionId] : undefined;
    if (baseline) {
      try {
        const existing = new Set(baseline);
        const created = (await this.client!.listSessions?.() ?? []).filter(item => !existing.has(JSON.stringify([item.host, item.id])));
        const active = created.length === 1 ? created[0] : await this.client!.activeSession?.();
        if (!active || !created.some(item => item.id === active.id && item.host === active.host)) {
          this.logger?.warn("ChatGPT 已生成回复，但新会话仍待确认", { created: created.length });
          return reply;
        }
        selected = active;
      } catch (error) {
        this.logger?.warn("ChatGPT 已生成回复，但新会话状态读取失败", { error: error instanceof Error ? error.message : String(error) });
        return reply;
      }
      delete store.pendingBindings[request.sessionId!];
    }
    if (selected) {
      const current = await this.client!.activeSession?.().catch(() => undefined);
      const entry = current?.id === selected.id && current.host === selected.host ? current : selected;
      store.remember(entry, message, typeof reply === "string" ? reply : reply.text);
      if (request.sessionId) store.bindings[request.sessionId] = entry;
      this.persist();
    }
    return reply;
  }
}

export { ChatgptCdpClient } from "./cdp-client";
export default ChatgptPlugin;

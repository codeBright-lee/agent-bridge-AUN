import { AgentTaskAbilities } from "../agent-task-abilities";
import { abortable, AgentOperationError, type AgentRequest, type AgentResponse, type SessionControlRequest } from "../../agent";
import { createHash, randomUUID } from "node:crypto";
import type { SessionHistoryProvider, SessionHistoryQuery, SessionHistoryReadQuery, SessionHistoryPage, SessionHistoryReadPage, SessionHistorySession } from "../../session-history";
import type { PluginAbilityInvocation, PluginContext, PluginDeactivateOptions, PluginHealth, PluginLogger } from "../../plugin";
import { ChatgptCdpClient, type ChatgptClient, type SshOptions } from "./cdp-client";
import { ChatgptSessionStore, formatSessions, type ChatgptSession } from "./session-store";
import { findChatgptExecutable, readWindowsExecutableVersion, terminateOwnedProcess, type ManagedDesktopProcess } from "../desktop-launch";
import { isDesktopCdpUnavailable, readDesktopPort, recoverDesktopForPlugin, retainDesktop, startDesktopRecoveryWatch, writeDesktopPort } from "../desktop-runtime";
import { createChatgptAbilities } from "./ability";
import type { DesktopLayoutAdapter, DesktopLayoutsContext } from "../../desktop-layouts/service";
import type { LayoutIdentity, LayoutOperation, LayoutProfile } from "../../desktop-layouts/profile";

export const chatgptManifest = {
  id: "chatgpt",
  version: "1.0.23",
  displayName: "ChatGPT（Codex）",
  type: "agent" as const,
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health", "model-provider", "desktop-layouts"],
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
  private layouts?: DesktopLayoutsContext;
  private runningLayoutIdentity?: LayoutIdentity;
  private layoutExecutable?: string;
  readonly desktopLayoutAdapter: DesktopLayoutAdapter = {
    operations: ["chat", "new-session", "resume-session", "attachment"],
    versions: async signal => {
      signal?.throwIfAborted();
      const executable = process.platform === "win32" && !this.remote ? await findChatgptExecutable(this.layoutExecutable) : undefined;
      const version = executable ? await readWindowsExecutableVersion(executable) : undefined;
      return { running: this.runningLayoutIdentity, ...(version ? { installed: { pluginId: "chatgpt", desktopVersion: version, platform: "win32" as const, channel: "stable", language: "zh-CN" } } : {}) };
    },
    inspect: async signal => {
      if (this.remote || !this.client?.connected()) return { state: "disconnected" };
      if (this.queuedOperations) return { state: "busy" };
      return this.enqueue(async () => {
        const identity = await this.client?.desktopIdentity?.(); this.runningLayoutIdentity = identity;
        const controls = await this.client?.captureLayout?.(signal);
        return identity && controls ? { state: "idle", identity, controls } : { state: "disconnected" };
      });
    },
    probe: async (profile, operation, signal) => {
      if (this.queuedOperations || !this.client?.probeLayout) return { ok: false, reason: "ChatGPT 当前忙或不支持布局探测", controls: {} };
      return this.enqueue(() => this.client!.probeLayout!(profile, operation, signal));
    },
  };
  private readonly taskAbilities = new AgentTaskAbilities({
    scope: action => action === "recent" ? "sidebar" : "current",
    execute: async (context, action, work) => {
      if (action === "recent" || action === "read") return work();
      return this.enqueue(async () => {
        context.signal.throwIfAborted();
        if (!this.client?.connected()) await this.reconnect?.(context.signal);
        context.signal.throwIfAborted();
        return work();
      });
    },
    recent: limit => this.sessionHistory.listSessions({ limit }),
    read: query => this.sessionHistory.readSession(query),
    select: (sessionId, context) => this.selectAbilityTask(sessionId, context),
    run: (request, selectedId, context) => this.runAbilityTask(request, selectedId, context),
  }, ["image", "document"]);
  readonly abilities = [...createChatgptAbilities(() => this.health()), ...this.taskAbilities.abilities];
  get modelProvider() {
    if (!this.client?.createSession || !this.client.listSessions || !this.client.activeSession || !this.client.switchSession || !this.store) return undefined;
    return { complete: (request: import("../../plugin").ModelProviderRequest) => this.completeModelProvider(request) };
  }
  sessionOperations: readonly string[] = [];
  get attachmentInput(): boolean { return this.client?.attachmentInput === true; }
  private client?: ChatgptClient;
  private failure?: string;
  private remote = false;
  private queue: Promise<unknown> = Promise.resolve();
  private queuedOperations = 0;
  private store?: ChatgptSessionStore;
  private logger?: PluginLogger;
  private historyScope = "";
  private historyGeneration = 0;
  private historyProvider?: SessionHistoryProvider;
  private ownedProcess?: ManagedDesktopProcess;
  private recoveryWatch?: ReturnType<typeof startDesktopRecoveryWatch>;
  private activePort?: number;
  private reconnect?: (signal?: AbortSignal) => Promise<void>;
  private pendingAbilityTask?: { sessionId: string; token: string; existing: Set<string> };

  constructor(private readonly options: ChatgptPluginOptions = {}) {}

  get sessionHistory(): SessionHistoryProvider {
    const client = this.client;
    const unsupported = !client?.listSessions || !client.activeSession || !client.readSessionHistory;
    const generation = this.historyGeneration;
    return this.historyProvider ??= {
      scope: this.historyScope,
      mode: unsupported ? "unsupported" : "sidebar",
      limitation: unsupported ? "当前 ChatGPT 客户端不提供只读历史接口" : "仅列举已加载侧栏；仅读取当前活动会话中已加载且可验证的正文，完整性可能受页面虚拟化影响",
      listSessions: query => generation === this.historyGeneration ? this.listNativeSessions(query) : Promise.resolve({ supported: false, reason: "ChatGPT 插件实例已变化，请重新列举历史" }),
      readSession: query => generation === this.historyGeneration ? this.readNativeSession(query) : Promise.resolve({ supported: false, reason: "ChatGPT 插件实例已变化，请重新列举历史" }),
    };
  }

  async activate(context: Pick<PluginContext, "config" | "logger" | "signal" | "registerDesktopProcess" | "desktop" | "desktopStartup"> & Partial<Pick<PluginContext, "dataDir" | "desktopLayouts">>): Promise<void> {
    this.layouts = context.desktopLayouts;
    this.layoutExecutable = typeof context.config.executablePath === "string" ? context.config.executablePath : undefined;
    this.runningLayoutIdentity = undefined;
    this.taskAbilities.reset();
    this.pendingAbilityTask = undefined;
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
    this.historyGeneration++;
    this.historyProvider = undefined;
    this.historyScope = createHash("sha256").update(JSON.stringify(ssh
      ? [ssh.host, ssh.user, ssh.port, ssh.remotePort]
      : ["local", port(config.localCdpPort, 9230)])).digest("hex").slice(0, 24);
    this.logger = context.logger;
    this.store = new ChatgptSessionStore(context.dataDir, JSON.stringify(ssh
      ? [ssh.host, ssh.user, ssh.port, ssh.remotePort]
      : ["local", port(config.localCdpPort, 9230)]));
    await this.store.load();
    this.failure = undefined;
    const preferredPort = port(config.localCdpPort, 9230);
    let activePort = ssh || this.options.client ? preferredPort : await readDesktopPort(context.dataDir, preferredPort);
    this.activePort = ssh?.localPort ?? activePort;
    this.client = this.options.client ?? new ChatgptCdpClient({
      port: activePort,
      createCdp: context.desktop?.createCdp,
      windowsExecutable: () => findChatgptExecutable(typeof config.executablePath === "string" ? config.executablePath : undefined),
      dataDir: context.dataDir,
      timeoutMs: typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : 30_000,
      connectionTimeoutMs: typeof config.startupTimeoutMs === "number" && config.startupTimeoutMs > 0 ? config.startupTimeoutMs : 30_000,
      ssh,
    });
    if (this.layouts && !this.options.client && !this.remote) {
      const direct = this.client.direct.bind(this.client);
      this.client.direct = async (...args) => {
        const operation: LayoutOperation = args[2]?.length ? "attachment" : "chat";
        const selected = await this.prepareLayout(operation, args[3]);
        const response = await direct(...args);
        if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, operation);
        return response;
      };
    }
    const autoStartDesktop = !ssh && config.autoStart !== false && !this.options.client && process.platform === "win32";
    const desktopExecutable = autoStartDesktop
      ? await findChatgptExecutable(typeof config.executablePath === "string" ? config.executablePath : undefined)
      : undefined;
    const desktop = context.desktop;
    const startupTimeoutMs = typeof config.startupTimeoutMs === "number" ? config.startupTimeoutMs : 30_000;
    this.reconnect = async requestSignal => {
      const signal = requestSignal && context.signal ? AbortSignal.any([requestSignal, context.signal]) : requestSignal ?? context.signal;
      signal?.throwIfAborted();
      try { await this.client!.connect(signal); }
      catch (first) {
        signal?.throwIfAborted();
        if (!desktopExecutable || this.pendingAbilityTask || desktop?.createCdp && !isDesktopCdpUnavailable(first)) throw first;
        await recoverDesktopForPlugin(desktop, {
          executable: desktopExecutable, preferredPort: activePort, ownedProcess: this.ownedProcess,
          ...(desktop?.createCdp ? { preserveOtherInstances: true } : {}),
          args: port => [`--remote-debugging-port=${port}`], beforeLaunch: async port => { this.activePort = activePort = port; this.client!.setPort?.(port); await writeDesktopPort(context.dataDir, preferredPort, port); },
          connect: () => this.client!.connect(signal), timeoutMs: startupTimeoutMs,
          onProcess: child => { this.ownedProcess = child; if (child) context.registerDesktopProcess?.(child); }, signal,
        });
      }
      if (desktopExecutable && !desktop?.createCdp) await (desktop ?? { retain: retainDesktop }).retain(desktopExecutable, activePort);
    };
    this.sessionOperations = this.client.createSession ? ["new"] : [];
    try {
      if (context.desktopStartup === "connect-only") await this.client.connect(context.signal);
      else await this.reconnect(context.signal);
    } catch (error) {
      const connectionError = autoStartDesktop && !desktopExecutable
        ? new AgentOperationError("DESKTOP_EXECUTABLE_NOT_FOUND", "启动桌面程序", new Error("未找到 ChatGPT.exe/Codex.exe，请安装客户端或配置 executablePath", { cause: error }))
        : error;
      this.failure = connectionError instanceof Error ? connectionError.message : String(connectionError);
      context.logger.warn(this.failure);
      if (!this.store.sessions.length && context.desktopStartup !== "connect-only") throw connectionError;
    }
    this.recoveryWatch = startDesktopRecoveryWatch({
      eligible: () => !this.options.client && !this.queuedOperations && !this.pendingAbilityTask && !!this.client,
      probe: async () => {
        if (!this.client?.connected()) throw new Error("ChatGPT CDP 未连接");
        try { await this.client.healthCheck?.(); }
        catch (error) { this.client.close(); throw error; }
      },
      enqueue: work => { const run = this.queue.then(work); this.queue = run.then(() => undefined, () => undefined); return run; },
      onError: error => context.logger.warn("ChatGPT 桌面只读健康检查失败，等待下一次用户请求恢复", { error: error instanceof Error ? error.message : String(error) }),
      onCheck: health => context.logger.info("桌面 CDP 探活", { ...health, port: this.activePort }),
    });
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall" = "stop", options?: PluginDeactivateOptions): Promise<void> {
    if (_reason !== "reload" && !options?.preserveDesktop) await terminateOwnedProcess(this.ownedProcess);
    await this.recoveryWatch?.stop();
    this.recoveryWatch = undefined;
    await this.queue;
    this.taskAbilities.reset();
    this.pendingAbilityTask = undefined;
    this.layouts = undefined;
    this.runningLayoutIdentity = undefined;
    this.layoutExecutable = undefined;
    await this.store?.drain();
    this.client?.close();
    if (_reason === "reload" && !options?.preserveDesktop) await terminateOwnedProcess(this.ownedProcess);
    this.ownedProcess = undefined;
    this.reconnect = undefined;
    this.client = undefined;
    this.remote = false;
  }

  async health(): Promise<PluginHealth> {
    const details = { transport: "cdp", remote: this.remote, port: this.activePort, ...(this.recoveryWatch ? { cdpHealth: { ...this.recoveryWatch.health } } : {}) };
    return this.client?.connected()
      ? { status: "ready", details }
      : { status: this.client && this.store?.sessions.length ? "degraded" : "failed", message: this.failure ?? "ChatGPT CDP 未连接", details };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!request.task.trim()) throw new Error("消息内容不能为空");
    if (!this.client || !this.store) throw new Error("ChatGPT 插件未启动");
    const run = this.enqueue(() => this.run(request));
    const result = await run;
    return { ...(typeof result === "string" ? { text: result } : result), sessionId: request.sessionId };
  }

  private async completeModelProvider(request: import("../../plugin").ModelProviderRequest): Promise<{ text: string }> {
    let stage = "ChatGPT 模型排队（queue）";
    try {
      request.signal.throwIfAborted();
      const run = this.enqueue(async () => {
        request.signal.throwIfAborted();
        await this.rejectReservedAbilityBlank();
        stage = "连接 ChatGPT 模型（connect）";
        const store = this.store;
        const client = this.client;
        if (!store || !client?.connected()) throw new Error("ChatGPT CDP 未连接，模型请求不会启动或重启桌面");
        const previous = await client.activeSession!();
        try {
          stage = "准备 ChatGPT 模型会话（submit）";
          if (!store.bindings[request.sessionId]) {
            const existing = new Set((await client.listSessions!()).map(item => JSON.stringify([item.host, item.id])));
            const created = await client.createSession!(undefined, true);
            if (created) {
              store.remember(created, "", "");
              store.bindings[request.sessionId] = created;
              delete store.pendingBindings[request.sessionId];
            } else {
              store.pendingBindings[request.sessionId] = [...existing];
            }
            this.persist();
          }
          request.signal.throwIfAborted();
          stage = "等待 ChatGPT 模型生成（generate）";
          const result = await this.run({ task: request.prompt, sessionId: request.sessionId, timeoutMs: request.timeoutMs, signal: request.signal }, true);
          return { text: typeof result === "string" ? result : result.text };
        } finally {
          if (previous && client.connected()) await this.select(previous, true);
        }
      });
      return await abortable(run, request.signal);
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError("CHATGPT_MODEL_FAILED", stage, error);
    }
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error(`ChatGPT 不支持会话操作：${String(request.operation)}`);
    const sessionId = request.sessionId?.trim();
    if (!sessionId) throw new Error("ChatGPT 新会话缺少 sessionId");
    if (!this.client?.createSession || !this.client.listSessions || !this.store) throw new Error("ChatGPT 当前传输不支持新建会话");
    return this.enqueue(async () => {
      await this.createSession(sessionId, request.name);
      return { text: "ChatGPT 已创建新会话", sessionId };
    });
  }

  private async createSession(sessionId: string, name?: string): Promise<void> {
    await this.rejectReservedAbilityBlank();
    if (!this.client?.createSession || !this.client.listSessions || !this.store) throw new Error("ChatGPT 当前传输不支持隔离任务会话");
    const selected = await this.prepareLayout("new-session");
    const existing = new Set((await this.client.listSessions()).map(item => JSON.stringify([item.host, item.id])));
    const created = await this.client.createSession(name);
    await this.verifyPreparedLayout(selected);
    if (created) {
      this.store.remember(created, "", "");
      this.store.bindings[sessionId] = created;
      delete this.store.pendingBindings[sessionId];
    } else {
      delete this.store.bindings[sessionId];
      this.store.pendingBindings[sessionId] = [...existing];
    }
    if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, "new-session");
    this.persist();
  }

  private async prepareLayout(operation: LayoutOperation, signal?: AbortSignal): Promise<{ identity: LayoutIdentity; hash: string; profile: LayoutProfile } | undefined> {
    const client = this.client;
    if (!this.layouts || !client?.desktopIdentity || await this.layouts.enabled?.() === false || this.remote) { client?.setLayoutProfile?.(undefined); return; }
    const identity = await client.desktopIdentity(); this.runningLayoutIdentity = identity;
    if (!identity) throw new Error("无法确认 ChatGPT 桌面运行版本，未提交任务");
    const result = await this.layouts.resolve(identity, signal);
    if (result.status === "disabled") { client.setLayoutProfile?.(undefined); return; }
    for (const candidate of result.candidates) {
      if ((await client.probeLayout?.(candidate.profile, operation, signal))?.ok) {
        client.setLayoutProfile?.(candidate.profile);
        if (result.newVersion) await this.layouts.report({ identity, kind: "compatible-new-version", latestVerifiedVersion: result.latestVerifiedVersion, profileHashes: [candidate.sha256], missingControls: [], errorCode: "LAYOUT_COMPATIBLE_NEW_VERSION" }, signal);
        return { identity, hash: candidate.sha256, profile: candidate.profile };
      }
    }
    client.setLayoutProfile?.(undefined);
    await this.layouts.report({ identity, kind: result.newVersion ? "adaptation-needed" : result.candidates.some(item => item.source !== "builtin" && item.profile.identity.desktopVersion === identity.desktopVersion) ? "known-version-regression" : "version-unknown", profileHashes: result.candidates.map(item => item.sha256), missingControls: [], errorCode: result.errorCode ?? "LAYOUT_PROBE_FAILED" }, signal);
    throw new AgentOperationError(result.guidance === "upgrade-required" ? "DESKTOP_VERSION_UPGRADE_REQUIRED" : result.guidance === "adaptation-pending" ? "DESKTOP_VERSION_ADAPTATION_PENDING" : "LAYOUT_COMPATIBILITY_UNCONFIRMED", "检查 ChatGPT 布局", new Error(result.guidance === "upgrade-required" ? `请升级 ChatGPT 桌面程序，建议版本：${result.latestVerifiedVersion ?? "受支持版本"}` : `ChatGPT 布局不可用：${result.errorCode ?? "控件或原生会话检查未通过"}`));
  }

  private async verifyPreparedLayout(selected: { profile: LayoutProfile } | undefined, signal?: AbortSignal): Promise<void> {
    if (selected && !(await this.client?.probeLayout?.(selected.profile, "chat", signal))?.ok) throw new Error("ChatGPT 切换会话后布局或原生身份发生变化，未提交任务");
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.queuedOperations++;
    const run = this.queue.then(work).finally(() => { this.queuedOperations--; });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private taskClient(): ChatgptClient {
    const client = this.client;
    if (!client?.listSessions || !client.activeSession || !client.switchSession || !client.createSession) throw new Error("ChatGPT 当前客户端不支持安全任务管理，请使用原生 CDP 客户端");
    if (!client.connected()) throw new Error("ChatGPT CDP 当前未连接，任务管理不会启动或重启桌面");
    return client;
  }

  private sourceId(session: ChatgptSession): string { return JSON.stringify([session.host, session.id]); }

  private async rejectReservedAbilityBlank(exceptId?: string): Promise<void> {
    const pending = this.pendingAbilityTask;
    if (!pending || pending.sessionId === exceptId) return;
    if (!await this.client?.activeSession?.() && await this.client?.blankTaskToken?.() === pending.token) throw new Error("ChatGPT 当前空白任务已绑定远程 Peer，请先由该 Peer 完成首条消息");
    this.pendingAbilityTask = undefined;
  }

  private async abilityTarget(sessionId: string): Promise<ChatgptSession> {
    let pair: unknown;
    try { pair = JSON.parse(sessionId); } catch { throw new Error("ChatGPT 任务 ID 必须是 [host,id] JSON 标识"); }
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some(part => typeof part !== "string" || !part)) throw new Error("ChatGPT 任务 ID 必须是 [host,id] JSON 标识");
    const session = (await this.taskClient().listSessions!()).find(item => item.host === pair[0] && item.id === pair[1]);
    if (!session) throw new Error("ChatGPT 目标任务已删除或不在当前侧栏，未新建任务");
    return session;
  }

  private async selectAbilityTask(sessionId: string | undefined, context: PluginAbilityInvocation): Promise<{ sessionId: string; title: string }> {
    const client = this.taskClient();
    await this.rejectReservedAbilityBlank();
    context.signal.throwIfAborted();
    if (sessionId !== undefined) {
      const target = await this.abilityTarget(sessionId);
      context.signal.throwIfAborted();
      const selected = await this.prepareLayout("resume-session", context.signal);
      await client.switchSession!(target, true);
      context.signal.throwIfAborted();
      const active = await client.activeSession!();
      if (!active || this.sourceId(active) !== sessionId) throw new Error("ChatGPT 切换后任务身份校验失败，选择未保存");
      await this.verifyPreparedLayout(selected, context.signal);
      if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, "resume-session");
      return { sessionId, title: target.title };
    }
    const existing = new Set((await client.listSessions!()).map(item => this.sourceId(item)));
    context.signal.throwIfAborted();
    const selected = await this.prepareLayout("new-session", context.signal);
    const created = await client.createSession!(undefined, true);
    context.signal.throwIfAborted();
    await this.verifyPreparedLayout(selected, context.signal);
    const active = await client.activeSession!();
    if (active) {
      const id = this.sourceId(active);
      if (existing.has(id) || created && this.sourceId(created) !== id) throw new Error("ChatGPT 新建任务身份未确认，拒绝复用原会话");
      if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, "new-session");
      return { sessionId: id, title: active.title };
    }
    const token = await client.blankTaskToken?.();
    context.signal.throwIfAborted();
    if (!token) throw new Error("ChatGPT 不支持校验该空白页身份，请在桌面建立原生会话后重新选择");
    const handle = `chatgpt-pending:${randomUUID()}`;
    this.pendingAbilityTask = { sessionId: handle, token, existing };
    if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, "new-session");
    return { sessionId: handle, title: "ChatGPT 临时空白任务（尚未分配原生 ID）" };
  }

  private async runAbilityTask(request: AgentRequest, selectedId: string | undefined, context: PluginAbilityInvocation): Promise<AgentResponse & { sessionId: string }> {
    if (!this.client?.listSessions || !this.client.activeSession || !this.client.switchSession || !this.client.createSession) {
      if (selectedId) throw new Error("ChatGPT 当前客户端不支持任务续聊");
      const response = await this.run(request);
      return { ...(typeof response === "string" ? { text: response } : response), sessionId: request.sessionId! };
    }
    const independent = !selectedId;
    if (independent) selectedId = (await this.selectAbilityTask(undefined, context)).sessionId;
    try {
      const client = this.taskClient();
      await this.rejectReservedAbilityBlank(selectedId);
      const pending = this.pendingAbilityTask?.sessionId === selectedId ? this.pendingAbilityTask : undefined;
      let target: ChatgptSession | undefined;
      if (selectedId!.startsWith("chatgpt-pending:")) {
        if (!pending || await client.activeSession!() || await client.blankTaskToken?.() !== pending.token) throw new Error("ChatGPT 临时空白任务绑定已失效，未发送消息");
      } else {
        target = await this.abilityTarget(selectedId!);
        context.signal.throwIfAborted();
        const selected = await this.prepareLayout("resume-session", context.signal);
        await client.switchSession!(target, true);
        const active = await client.activeSession!();
        if (!active || this.sourceId(active) !== selectedId) throw new Error("ChatGPT 执行前任务身份不一致，未发送消息");
        await this.verifyPreparedLayout(selected, context.signal);
        if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, "resume-session");
      }
      context.signal.throwIfAborted();
      const reply = await client.direct(request.task, request.timeoutMs, request.attachments, context.signal, true, target ?? null, pending?.token);
      const active = await client.activeSession!();
      const response = typeof reply === "string" ? { text: reply } : reply;
      if (!active || target && this.sourceId(active) !== selectedId || pending && (!response.sessionId || pending.existing.has(this.sourceId(active))) || response.sessionId && response.sessionId !== this.sourceId(active)) throw new Error("ChatGPT 执行期间任务身份改变或新会话无法确认，未返回其他任务结果");
      if (pending) this.pendingAbilityTask = undefined;
      this.store?.remember(active, request.task, response.text);
      this.persist();
      return { ...response, sessionId: this.sourceId(active) };
    } finally {
      if (independent && this.pendingAbilityTask?.sessionId === selectedId) this.pendingAbilityTask = undefined;
    }
  }

  private async listNativeSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage | { supported: false; reason: string }> {
    const client = this.client;
    const reject = (reason: string) => ({ supported: false as const, reason });
    if (!client?.listSessions || !client.activeSession || !client.readSessionHistory) return reject("当前 ChatGPT 客户端不支持只读历史");
    const listSessions = client.listSessions.bind(client);
    if (!client.connected()) return reject("ChatGPT CDP 当前未连接");
    if (this.queuedOperations) return reject("ChatGPT 正在处理其他操作，历史读取已拒绝");
    if (!Number.isInteger(query.limit) || query.limit < 1) throw new Error("ChatGPT 历史页条数无效");
    if (query.cursor !== undefined && !/^list:[a-f0-9]{64}:\d+$/.test(query.cursor)) throw new Error("ChatGPT 历史游标无效");
    return this.enqueue(async () => {
      if (!client.connected()) return reject("ChatGPT CDP 当前未连接");
      if (await client.historyBusy?.()) return reject("ChatGPT 正在生成回复，暂不读取历史");
      const entries = await listSessions();
      const fingerprint = createHash("sha256").update(JSON.stringify([this.historyScope, this.historyGeneration, entries.map(({ host, id, title }) => [host, id, title])])).digest("hex");
      const offset = query.cursor ? Number(query.cursor.split(":").at(-1)) : 0;
      if (query.cursor !== undefined && !query.cursor.startsWith(`list:${fingerprint}:`)) throw new Error("ChatGPT 侧栏已变化，历史游标失效");
      if (!Number.isSafeInteger(offset) || (query.cursor !== undefined && offset >= entries.length)) throw new Error("ChatGPT 历史游标位置无效");
      const limit = Math.min(query.limit, 50);
      const sessions: SessionHistorySession[] = entries.slice(offset, offset + limit).map(item => ({ id: JSON.stringify([item.host, item.id]), title: item.title, ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}) }));
      return { supported: true, sessions, ...(offset + limit < entries.length ? { nextCursor: `list:${fingerprint}:${offset + limit}` } : {}), complete: false, missingReasons: ["仅包含 ChatGPT 当前已加载的侧栏项目，不代表全部历史会话"], readAt: new Date().toISOString() };
    });
  }

  private async readNativeSession(query: SessionHistoryReadQuery): Promise<SessionHistoryReadPage | { supported: false; reason: string }> {
    const client = this.client;
    const reject = (reason: string) => ({ supported: false as const, reason });
    if (!client?.listSessions || !client.activeSession || !client.readSessionHistory) return reject("当前 ChatGPT 客户端不支持只读历史");
    const listSessions = client.listSessions.bind(client);
    const activeSession = client.activeSession.bind(client);
    const readSessionHistory = client.readSessionHistory.bind(client);
    if (!client.connected()) return reject("ChatGPT CDP 当前未连接");
    if (this.queuedOperations) return reject("ChatGPT 正在处理其他操作，历史读取已拒绝");
    if (!Number.isInteger(query.limit) || query.limit < 1) throw new Error("ChatGPT 历史页条数无效");
    if (query.cursor !== undefined && !/^read:[a-f0-9]{64}:\d+$/.test(query.cursor)) throw new Error("ChatGPT 历史游标无效");
    let requested: [string, string];
    try { requested = JSON.parse(query.sessionId); } catch { return reject("ChatGPT 会话 ID 无效"); }
    if (!Array.isArray(requested) || requested.length !== 2 || requested.some(part => typeof part !== "string" || !part)) return reject("ChatGPT 会话 ID 无效");
    return this.enqueue(async () => {
      if (!client.connected()) return reject("ChatGPT CDP 当前未连接");
      if (await client.historyBusy?.()) return reject("ChatGPT 正在生成回复，暂不读取历史");
      const sessions = await listSessions();
      const session = sessions.find(item => item.host === requested[0] && item.id === requested[1]);
      if (!session) return reject("目标会话不在当前 ChatGPT 侧栏中");
      const active = await activeSession();
      if (!active || active.host !== session.host || active.id !== session.id) return reject("ChatGPT 只支持读取当前活动会话");
      if (await client.historyBusy?.()) return reject("ChatGPT 正在生成回复，暂不读取历史");
      const result = await readSessionHistory(session);
      if (!result.supported) return reject(result.reason);
      const after = await activeSession();
      if (!after || after.host !== session.host || after.id !== session.id) return reject("读取期间活动会话身份发生变化");
      const fingerprint = createHash("sha256").update(JSON.stringify([this.historyScope, this.historyGeneration, session.host, session.id, result.turns])).digest("hex");
      const offset = query.cursor ? Number(query.cursor.split(":").at(-1)) : 0;
      if (query.cursor !== undefined && !query.cursor.startsWith(`read:${fingerprint}:`)) throw new Error("ChatGPT 会话内容已变化，历史游标失效");
      if (!Number.isSafeInteger(offset) || (query.cursor !== undefined && offset >= result.turns.length)) throw new Error("ChatGPT 历史游标位置无效");
      const turns = result.turns.map(turn => ({ ...turn }));
      const chars = turns.reduce((total, turn) => total + turn.text.length, 0);
      if (chars > 60_000) throw new Error("ChatGPT 会话正文超过 60,000 字符上限");
      const limit = Math.min(query.limit, 100);
      const pageTurns = turns.slice(offset, offset + limit);
      const reasons = [...result.missingReasons, "仅包含当前页面已加载的可验证正文，页面虚拟化或未加载历史导致完整性无法确认"];
      return { supported: true, session: { id: query.sessionId, title: session.title, ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}) }, turns: pageTurns, ...(offset + limit < turns.length ? { nextCursor: `read:${fingerprint}:${offset + limit}` } : {}), complete: false, missingReasons: reasons, readAt: new Date().toISOString() };
    });
  }

  private persist(): void {
    void this.store!.save().catch(error => this.logger?.warn("ChatGPT 会话缓存保存失败", { error: String(error) }));
  }

  private async synchronize(modelRequest = false, signal?: AbortSignal): Promise<void> {
    if (!this.client!.connected()) {
      if (modelRequest) throw new Error("ChatGPT CDP 已断开，模型请求不会启动或重启桌面");
      await (this.reconnect?.(signal) ?? this.client!.connect(signal));
    }
    if (!this.client!.listSessions) throw new Error("当前 ChatGPT 客户端不支持会话列表");
    this.store!.synchronize(await this.client!.listSessions());
    this.persist();
  }

  private async select(session: ChatgptSession, modelRequest = false, signal?: AbortSignal): Promise<void> {
    if (!this.client!.connected()) {
      if (modelRequest) throw new Error("ChatGPT CDP 已断开，模型请求不会启动或重启桌面");
      await (this.reconnect?.(signal) ?? this.client!.connect(signal));
    }
    if (!this.client!.switchSession) throw new Error("当前 ChatGPT 客户端不支持会话切换");
    const active = await this.client!.activeSession?.();
    if (active?.id === session.id && active.host === session.host) return;
    const selected = await this.prepareLayout("resume-session");
    try { await this.client!.switchSession(session, modelRequest); }
    catch (error) {
      // 目标消失时只重新同步一次；不在其他会话中代替发送。
      if (!String(error).includes("找不到目标会话")) throw error;
      await this.synchronize(modelRequest, signal);
      const updated = this.store!.sessions.find(item => item.id === session.id && item.host === session.host);
      if (!updated) throw new Error("ChatGPT 目标会话已删除或不在当前侧栏，请刷新最近任务");
      await this.client!.switchSession(updated, modelRequest);
    }
    await this.verifyPreparedLayout(selected);
    if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, "resume-session");
  }

  private async run(request: AgentRequest, modelRequest = false): Promise<string | AgentResponse> {
    request.signal?.throwIfAborted();
    await this.rejectReservedAbilityBlank();
    if (request.newSession) {
      if (!request.sessionId) throw new Error("ChatGPT 隔离任务缺少会话标识");
      await this.createSession(request.sessionId);
      request.signal?.throwIfAborted();
    }
    const store = this.store!;
    const text = request.task.trim();
    const commands = !modelRequest && !request.newSession;
    const refresh = commands && /^(?:刷新最近任务|刷新任务列表|刷新最近会话)$/.test(text);
    const listing = commands && /^(?:最近任务|列出最近会话|有哪些已保存的 ChatGPT 任务)[？?。]?$/.test(text);
    if (refresh || listing) {
      if (refresh || !store.fresh()) {
        try { await this.synchronize(false, request.signal); }
        catch (error) {
          if (refresh || !store.sessions.length) throw error;
          return `远程暂不可用，以下是本地缓存（同步时间：${store.updatedAt}）：\n${formatSessions(store.sessions)}`;
        }
      }
      return `最近会话（当前侧栏缓存；同步时间：${store.updatedAt}）：\n${formatSessions(store.sessions)}`;
    }
    const explicit = text.match(/^切换会话\s*[:：]\s*([^；;\n]+)(?:[；;\n]\s*([\s\S]+))?$/);
    const natural = text.match(/^(?:继续处理|接着处理|继续任务|切换到)\s*(.+?)[。]?$/);
    const query = commands ? explicit?.[1].trim() ?? natural?.[1].trim() : undefined;
    let selected: ChatgptSession | undefined;
    if (query) {
      if (!store.fresh()) await this.synchronize(false, request.signal);
      let matches = store.match(query);
      if (!matches.length) { await this.synchronize(false, request.signal); matches = store.match(query); }
      if (!matches.length) return `没有找到会话：${query}。请发送“最近任务”查看可用标题。`;
      if (matches.length > 1) return `找到多个会话，请用完整标题或会话 ID 指定：\n${formatSessions(matches)}`;
      selected = matches[0];
      await this.select(selected, false, request.signal);
      if (request.sessionId) store.bindings[request.sessionId] = selected;
      this.persist();
      if ((explicit && !explicit[2]) || text.startsWith("切换到")) return `已切换到：${selected.title}。后续消息将继续此会话。`;
    } else if (request.sessionId && store.bindings[request.sessionId]) {
      selected = store.bindings[request.sessionId];
      await this.select(selected, modelRequest, request.signal);
    }
    if (!this.client!.connected()) {
      if (modelRequest) throw new Error("ChatGPT CDP 已断开，模型请求不会启动或重启桌面");
      await (this.reconnect?.(request.signal) ?? this.client!.connect(request.signal));
    }
    selected ??= await this.client!.activeSession?.();
    const message = (commands ? explicit?.[2]?.trim() : undefined) || request.task;
    const reply = await this.client!.direct(message, request.timeoutMs, request.attachments, request.signal, modelRequest);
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

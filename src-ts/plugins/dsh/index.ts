import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { abortable, AgentOperationError, errorDetails, type AgentRequest, type AgentResponse, type SessionControlRequest } from "../../agent";
import { DshAgent } from "../../dsh-agent";
import { resolveDshPaths } from "../../dsh-paths";
import type { ModelProviderRequest, PluginContext, PluginHealth, PluginDeactivateOptions } from "../../plugin";
import { resolveRuntimePort } from "../../plugin";
import { findWindowsExecutable, readWindowsExecutableVersion, terminateOwnedProcess, type ManagedDesktopProcess } from "../desktop-launch";
import { isDesktopCdpUnavailable, recoverDesktopForPlugin, retainDesktop, startDesktopRecoveryWatch, type DesktopRuntime } from "../desktop-runtime";
import { OpenAIAdapter } from "../qwenwork/openai-adapter";
import { DshSessionHistoryProvider } from "./session-history";
import type { SessionHistoryProvider } from "../../session-history";
import { DshCdpClient, type DshDesktopClient } from "./cdp-client";
import { createDshAbilities } from "./ability";
import { DshDesktopSelection } from "./desktop-selection";
import { DshTaskAbilities } from "./task-abilities";
import type { DesktopLayoutAdapter, DesktopLayoutsContext } from "../../desktop-layouts/service";
import type { LayoutIdentity } from "../../desktop-layouts/profile";

export const dshManifest = {
  id: "dsh",
  version: "1.0.56",
  displayName: "DeepSeek Harness",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "health", "model-provider", "desktop-layouts"],
  configSchema: "config.schema.json",
};

type Status = "failed" | "ready" | "degraded";
export interface DshPluginOptions { client?: DshDesktopClient; recoveryIntervalMs?: number; pluginId?: string; defaultPort?: number; pageUrlPrefix?: string; manifest?: typeof dshManifest; modelProvider?: boolean; sessionHistory?: boolean; autoStart?: boolean }
type DshPluginContext = {
  config: Readonly<Record<string, unknown>>;
  dataDir?: string;
  logger?: { info?(message: string, fields?: Record<string, unknown>): void; warn?(message: string, fields?: Record<string, unknown>): void; error?(message: string): void };
  http?: PluginContext["http"];
  runtime?: PluginContext["runtime"];
  signal?: AbortSignal;
  registerDesktopProcess?: PluginContext["registerDesktopProcess"];
  desktop?: DesktopRuntime;
  desktopStartup?: PluginContext["desktopStartup"];
  desktopLayouts?: DesktopLayoutsContext;
};

export class DshPlugin {
  readonly manifest: typeof dshManifest;
  protected readonly taskAbilities = new DshTaskAbilities((signal, work, running, requestId) => this.enqueue(async () => {
    signal.throwIfAborted();
    await this.ensureTaskConnection(requestId, signal);
    signal.throwIfAborted();
    if (running) this.activeRequests++;
    try { return await work(this.client!, this.sessionHistory, this.desktopSelection); }
    finally { if (running) this.activeRequests--; }
  }));
  readonly abilities = [...createDshAbilities(() => this.health()), ...this.taskAbilities.abilities];
  get modelProvider() { return this.options.modelProvider === false ? undefined : { complete: (request: ModelProviderRequest) => this.completeModelProvider(request) }; }
  readonly attachmentInput = true;
  readonly sessionOperations = ["new"] as const;
  sessionHistory?: SessionHistoryProvider;
  protected client?: DshDesktopClient;
  private agent?: DshAgent;
  private modelConfig: Readonly<Record<string, unknown>> = {};
  private readonly modelSessions = new Map<string, string>();
  private modelSessionsPath?: string;
  private status: Status = "failed";
  private message = "插件尚未启动";
  private adapter?: OpenAIAdapter;
  private activeRequests = 0;
  private preferredPort = 9226;
  protected port = 9226;
  private queue: Promise<unknown> = Promise.resolve();
  private recovery?: Promise<void>;
  private recoveryWatch?: ReturnType<typeof startDesktopRecoveryWatch>;
  private recoveryFailureLogged = false;
  protected context?: DshPluginContext;
  private readonly recoveryIntervalMs: number;
  private readonly pendingSessions = new Set<string>();
  private unregister: Array<() => void> = [];
  protected ownedProcess?: ManagedDesktopProcess;
  private autoStartAttempted = false;
  private desktopSelection?: DshDesktopSelection;
  private layouts?: DesktopLayoutsContext;
  private runningLayoutIdentity?: LayoutIdentity;
  readonly desktopLayoutAdapter: DesktopLayoutAdapter = {
    operations: ["chat", "attachment"],
    versions: async signal => {
      signal?.throwIfAborted();
      const config = this.context?.config;
      const executable = this.manifest.id === "dsh" && process.platform === "win32" && config ? await findWindowsExecutable("DeepSeek Harness.exe", typeof config.executablePath === "string" ? config.executablePath : undefined) : undefined;
      const version = executable ? await readWindowsExecutableVersion(executable) : undefined;
      return { running: this.runningLayoutIdentity, ...(version ? { installed: { pluginId: "dsh", desktopVersion: version, platform: "win32" as const, channel: "stable", language: "zh-CN" } } : {}) };
    },
    inspect: async signal => {
      if (!this.client?.connected()) return { state: "disconnected" };
      if (this.activeRequests || this.recovery) return { state: "busy" };
      return this.enqueue(async () => {
        const identity = await this.client?.desktopIdentity?.(); this.runningLayoutIdentity = identity;
        const controls = await this.client?.captureLayout?.(signal);
        return identity && controls ? { state: "idle", identity, controls } : { state: "disconnected" };
      });
    },
    probe: async (profile, operation, signal) => {
      if (this.activeRequests || this.recovery || !this.client?.probeLayout) return { ok: false, reason: "DSH 当前忙或不支持布局探测", controls: {} };
      return this.enqueue(() => this.client!.probeLayout!(profile, operation, signal));
    },
  };

  constructor(private readonly options: DshPluginOptions = {}) {
    this.manifest = options.manifest ?? dshManifest;
    this.recoveryIntervalMs = options.recoveryIntervalMs ?? 60_000;
  }

  async activate(context: DshPluginContext): Promise<void> {
    this.taskAbilities.reset();
    this.context = context;
    this.layouts = context.desktopLayouts;
    this.runningLayoutIdentity = undefined;
    this.autoStartAttempted = false;
    this.modelConfig = context.config;
    if (this.options.sessionHistory !== false) {
      this.desktopSelection = new DshDesktopSelection(context.dataDir);
      await this.desktopSelection.load();
    }
    this.modelSessions.clear();
    this.modelSessionsPath = context.dataDir ? join(context.dataDir, "model-provider-sessions.json") : undefined;
    if (this.modelSessionsPath) {
      try {
        const saved = JSON.parse(await readFile(this.modelSessionsPath, "utf8"));
        const valid = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
        if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.entries(saved).some(([key, value]) => !valid(key) || !valid(value))) throw new Error("DSH 个人助理模型会话记录无效");
        for (const [key, value] of Object.entries(saved)) this.modelSessions.set(key, value as string);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    this.port = this.preferredPort = resolveRuntimePort(context.config, context.runtime, this.options.pluginId ?? "dsh", (this.options.pluginId ?? "dsh").replaceAll("-", "_").toUpperCase() + "_CDP_PORT", this.options.defaultPort ?? 9226);
    if (context.dataDir && !this.options.client) {
      try {
        const saved = JSON.parse(await readFile(join(context.dataDir, "desktop-cdp.json"), "utf8"));
        if (saved?.preferredPort === this.preferredPort && Number.isInteger(saved.port) && saved.port > 0 && saved.port <= 65535) this.port = saved.port;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") context.logger?.error?.(`DSH 已保存端口读取失败，使用默认配置：${errorDetails(error)}`);
      }
    }
    const sessionsRoot = typeof context.config.sessionsRoot === "string" ? context.config.sessionsRoot : undefined;
    if (this.options.sessionHistory !== false) this.sessionHistory = new DshSessionHistoryProvider({
      ...(sessionsRoot ? { sessionsRoot } : {}),
      unavailableReason: () => this.status !== "ready" ? "DSH 插件尚未就绪" : this.activeRequests ? "DSH 正在处理任务，暂不读取持久化历史" : "",
    });
    this.client = this.options.client ?? new DshCdpClient({
      port: this.port,
      createCdp: context.desktop?.createCdp,
      ...(this.manifest.id === "dsh" ? { windowsExecutable: () => findWindowsExecutable("DeepSeek Harness.exe", typeof context.config.executablePath === "string" ? context.config.executablePath : undefined) } : {}),
      pageUrlPrefix: typeof context.config.pageUrlPrefix === "string" ? context.config.pageUrlPrefix : this.options.pageUrlPrefix,
      timeoutMs: typeof context.config.timeoutMs === "number" && context.config.timeoutMs > 0 ? context.config.timeoutMs : undefined,
      connectionTimeoutMs: typeof context.config.startupTimeoutMs === "number" && context.config.startupTimeoutMs > 0 ? context.config.startupTimeoutMs : undefined,
      onTaskFailure: diagnostic => context.logger?.warn?.("DSH 模型调用失败诊断", diagnostic),
      onTaskCompleted: result => context.logger?.info?.("DSH 原生轮次已完成，开始回传结果", result),
      ...(this.sessionHistory instanceof DshSessionHistoryProvider ? {
        readDeliveryState: (sessionId: string) => (this.sessionHistory as DshSessionHistoryProvider).readDeliveryState(sessionId),
        readTaskState: (sessionId: string, after: number, task: string, inputPaths?: readonly string[]) => (this.sessionHistory as DshSessionHistoryProvider).readTaskState(sessionId, after, task, inputPaths),
      } : {}),
    });
    this.client.setDesktopLayouts?.(this.layouts);
    this.adapter = this.options.modelProvider === false ? undefined : new OpenAIAdapter((prompt) => this.handle({ task: prompt, timeoutMs: 240_000 }).then(result => result.text), {
      model: "dsh", prefix: "/dsh/v1",
      onExchange: (direction, text, peer, agentAid) => context.logger?.info?.("DSH 通信", { direction, text, peer, agentAid }),
    });
    try {
      if (context.desktopStartup === "connect-only") await this.client.connect(context.signal);
      else await this.connectOrStart(context.signal);
      this.status = "ready";
      this.message = "";
    } catch (error) {
      this.status = "degraded";
      this.message = error instanceof Error ? error.message : String(error);
      context.logger?.error?.(`DSH CDP 初始连接失败，收到消息后重试：${this.message}`);
      this.recoveryFailureLogged = true;
      this.client.close();
    }
    if (context.http && this.adapter) {
      for (const [method, path] of [["GET", "/dsh/v1/models"], ["POST", "/dsh/v1/chat/completions"], ["OPTIONS", "/dsh/v1/chat/completions"]] as const) {
        const dispose = context.http.register({ method, path, handler: (req, res) => this.adapter!.handle(req as never, res as never) });
        if (typeof dispose === "function") this.unregister.push(dispose);
      }
    }
    this.startRecoveryWatch();
    if (this.status === "ready") context.logger?.info?.("DSH 桌面 CDP 已连接", { port: this.port });
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall" = "stop", options?: PluginDeactivateOptions): Promise<void> {
    this.status = "failed";
    this.message = "插件正在停止";
    await this.recoveryWatch?.stop();
    this.recoveryWatch = undefined;
    if (_reason !== "reload" && !options?.preserveDesktop) await terminateOwnedProcess(this.ownedProcess);
    await this.queue;
    if (this.recovery) await this.recovery.catch(() => undefined);
    for (const dispose of this.unregister.splice(0)) dispose();
    await this.adapter?.close();
    this.adapter = undefined;
    this.client?.close();
    this.client?.setDesktopLayouts?.(undefined);
    if (_reason === "reload" && !options?.preserveDesktop) await terminateOwnedProcess(this.ownedProcess);
    this.ownedProcess = undefined;
    this.client = undefined;
    this.agent = undefined;
    this.sessionHistory = undefined;
    this.pendingSessions.clear();
    this.taskAbilities.reset();
    this.status = "failed";
    this.message = "插件已停止";
    this.context = undefined;
    this.layouts = undefined;
    this.runningLayoutIdentity = undefined;
  }

  async health(): Promise<PluginHealth> {
    const connected = this.client?.connected() === true;
    return {
      status: connected ? "ready" : this.status === "failed" ? "failed" : "degraded",
      ...(!connected ? { message: this.message || "DSH CDP 已断开" } : {}),
      details: { transport: "cdp", port: this.port, connected, ...(this.recoveryWatch && this.recoveryWatch.health.status !== "unknown" ? { cdpHealth: { ...this.recoveryWatch.health } } : {}) },
    };
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error(`DSH 不支持会话操作：${String(request.operation)}`);
    if (!request.sessionId?.trim()) throw new Error("DSH 新会话缺少 sessionId");
    return this.enqueue(async () => {
      await this.ensureConnected(request.signal);
      request.signal?.throwIfAborted();
      const current = await this.client!.activeSession();
      const sessionId = await this.client!.createSession(this.desktopSelection?.has(current) || this.taskAbilities.has(current));
      this.pendingSessions.add(sessionId);
      await this.desktopSelection?.start(sessionId, sessionId);
      return { text: "DSH 已创建新会话", sessionId };
    });
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    return this.enqueue(async () => {
      request.signal?.throwIfAborted();
      await this.ensureTaskConnection(request.aunExecution?.requestId, request.signal);
      request.signal?.throwIfAborted();
      this.activeRequests++;
      try {
        const current = await this.client!.activeSession();
        await this.desktopSelection?.observe(current);
        let sessionId = request.sessionId?.trim();
        if (request.newSession) {
          if (sessionId && (this.pendingSessions.has(sessionId) || current === sessionId || this.desktopSelection?.has(sessionId))) {
            this.pendingSessions.delete(sessionId);
            sessionId = this.desktopSelection?.target(sessionId) ?? sessionId;
            if (current !== sessionId) sessionId = await this.activateOrCreateSession(sessionId, request.signal);
          } else {
            sessionId = await this.client!.createSession(this.desktopSelection?.has(current) || this.taskAbilities.has(current));
          }
        } else if (sessionId) {
          sessionId = this.desktopSelection?.target(sessionId) ?? sessionId;
          if (current !== sessionId) sessionId = await this.activateOrCreateSession(sessionId, request.signal);
        } else {
          sessionId = await this.client!.createSession(this.desktopSelection?.has(current) || this.taskAbilities.has(current));
        }
        await this.desktopSelection?.start(request.sessionId?.trim() || sessionId, sessionId);
        request.signal?.throwIfAborted();
        try {
          // 网页插件没有持久化会话日志，不能探测本地附件交付状态。
          const clientRequest = { ...request, sessionId, ...(this.options.sessionHistory === false ? { attachmentOutput: false } : {}) };
          const response = await this.client!.complete(clientRequest);
          await this.desktopSelection?.observe(await this.client!.activeSession());
          return { ...response, sessionId: this.desktopSelection?.selected(sessionId) ?? sessionId };
        } catch (error) {
          if (this.client!.connected()) {
            try { await this.desktopSelection?.observe(await this.client!.activeSession()); }
            catch (selectionError) { this.context?.logger?.error?.(`DSH 桌面选择保存失败：${errorDetails(selectionError)}`); }
          }
          if (error instanceof Error && /DSH CDP/i.test(error.message)) {
            this.client!.close();
            this.status = "degraded";
            this.message = error.message;
          }
          throw error;
        }
      } finally { this.activeRequests--; }
    });
  }

  private async activateOrCreateSession(requestedSessionId: string, signal?: AbortSignal): Promise<string> {
    try {
      await this.client!.activateSession(requestedSessionId);
      return requestedSessionId;
    } catch (error) {
      // 仅在切换阶段明确找不到目标时新建，发送或等待结果阶段的错误不重放任务。
      if (!isMissingDshSessionError(error)) throw error;
      signal?.throwIfAborted();
      const sessionId = await this.client!.createSession(true);
      this.context?.logger?.info?.("DSH 未找到可切换的目标会话，已创建新会话继续任务", { requestedSessionId, sessionId });
      return sessionId;
    }
  }

  private async completeModelProvider(request: ModelProviderRequest): Promise<{ text: string }> {
    let stage = "DSH 模型排队（queue）";
    try {
      request.signal.throwIfAborted();
      const run = this.queue.then(async () => {
        request.signal.throwIfAborted();
        stage = "连接 DSH 模型（connect）";
        if (this.status !== "ready") throw new Error("DSH 插件未就绪");
        if (!this.agent) {
          const configured = this.modelConfig.patchPath;
          const patchPath = typeof configured === "string" && configured.trim() ? configured : resolve(__dirname, "..", "..", "headless-account.patch.yml");
          const paths = await resolveDshPaths(patchPath, typeof this.modelConfig.executablePath === "string" ? this.modelConfig.executablePath : undefined);
          this.agent = new DshAgent({ patchPath, paths });
        }
        this.activeRequests++;
        try {
          const sessionId = this.modelSessions.get(request.sessionId);
          stage = "等待 DSH 模型生成（generate）";
          const response = await this.agent.send({
            task: request.prompt,
            timeoutMs: request.timeoutMs,
            signal: request.signal,
            ...(sessionId ? { sessionId } : { newSession: true }),
          }, true);
          if (!sessionId) {
            if (!response.sessionId) throw new Error("DSH 未返回个人助理模型会话标识");
            const next = new Map(this.modelSessions).set(request.sessionId, response.sessionId);
            if (this.modelSessionsPath) {
              await mkdir(resolve(this.modelSessionsPath, ".."), { recursive: true });
              await writeFile(`${this.modelSessionsPath}.tmp`, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
              await rename(`${this.modelSessionsPath}.tmp`, this.modelSessionsPath);
            }
            this.modelSessions.set(request.sessionId, response.sessionId);
          }
          return { text: response.text };
        } finally { this.activeRequests--; }
      });
      this.queue = run.then(() => undefined, () => undefined);
      return await abortable(run, request.signal);
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError("DSH_MODEL_FAILED", stage, error);
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private startRecoveryWatch(): void {
    if (this.recoveryWatch) return;
    this.recoveryWatch = startDesktopRecoveryWatch({
      eligible: () => !this.options.client && this.status !== "failed" && !!this.client && !this.recovery && !this.activeRequests && !this.pendingSessions.size,
      probe: async () => {
        if (!this.client?.connected()) throw new Error("DSH CDP 未连接");
        try { await this.client.healthCheck?.(); }
        catch (error) { this.client.close(); throw error; }
      },
      enqueue: work => this.enqueue(work),
      onError: error => { this.context?.logger?.warn?.("DSH 桌面只读健康检查失败，等待下一次用户请求恢复", { error: errorDetails(error) }); },
      onCheck: health => this.context?.logger?.info?.("桌面 CDP 探活", { ...health, port: this.port }),
      intervalMs: this.recoveryIntervalMs,
    });
  }

  private async ensureTaskConnection(requestId?: string, signal?: AbortSignal): Promise<void> {
    if (!requestId) return this.ensureConnected(signal);
    const startedAt = Date.now(), trace = { traceId: requestId, requestId, agentPlugin: this.manifest.id, port: this.port, stage: "检查 CDP" };
    this.context?.logger?.info?.("DSH 开始检查任务 CDP", trace);
    try { await this.ensureConnected(signal); }
    catch (error) {
      this.context?.logger?.warn?.("DSH 任务 CDP 检查失败", { ...trace, durationMs: Date.now() - startedAt });
      throw error;
    }
    this.context?.logger?.info?.("DSH 任务 CDP 可用", { ...trace, port: this.port, durationMs: Date.now() - startedAt });
  }

  private async ensureConnected(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.client || this.status === "failed") throw new Error(this.message || "DSH 插件未就绪");
    if (this.client.connected()) {
      try {
        // 在任何输入、切换和发送之前验证页面仍可读取；这里只重连，不重放任务。
        await this.client.activeSession();
        this.status = "ready";
        this.message = "";
        return;
      } catch (error) {
        if (!(error instanceof Error) || !/DSH CDP/i.test(error.message)) throw error;
        this.client.close();
        this.context?.logger?.error?.(`DSH CDP 连接失效，提交任务前重新连接：${errorDetails(error)}`);
      }
    }
    if (!this.recovery) {
      const client = this.client;
      this.status = "degraded";
      this.recovery = (async () => {
        try {
          client.close();
          await this.connectOrStart(signal);
          if (this.status === "failed") { client.close(); return; }
          this.status = "ready";
          this.message = "";
          this.recoveryFailureLogged = false;
          this.context?.logger?.info?.("DSH 桌面 CDP 自动恢复成功", { port: this.port });
        } catch (error) {
          if (this.status !== "failed") {
            this.status = "degraded";
            this.message = error instanceof Error ? error.message : String(error);
            if (!this.recoveryFailureLogged) this.context?.logger?.error?.(`DSH CDP 恢复失败，下次收到消息时重试：${this.message}`);
            this.recoveryFailureLogged = true;
          }
          throw error;
        }
      })().finally(() => { this.recovery = undefined; });
    }
    await this.recovery;
    if (this.status !== "ready" || !this.client.connected()) throw new Error(this.message || "DSH CDP 连接恢复失败");
  }

  private async connectOrStart(requestSignal?: AbortSignal): Promise<void> {
    const lifecycle = this.context?.signal;
    const signal = requestSignal && lifecycle ? AbortSignal.any([requestSignal, lifecycle]) : requestSignal ?? lifecycle;
    try { await this.client!.connect(signal); }
    catch (error) {
      signal?.throwIfAborted();
      const details = errorDetails(error);
      const occupied = /DSH CDP \/json HTTP [45]\d{2}|未找到 DSH 桌面会话页/.test(details);
      const recoverable = this.context?.desktop?.createCdp ? isDesktopCdpUnavailable(error) : /ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET/.test(details) || occupied;
      if (this.autoStartAttempted || this.options.autoStart === false || this.context?.config.autoStart === false || this.options.client || !recoverable) throw error;
      this.autoStartAttempted = true;
      try { await this.startDesktop(error, signal); }
      finally { this.autoStartAttempted = false; }
    }
    if (!this.context?.desktop?.createCdp && this.manifest.id === "dsh" && process.platform === "win32" && this.options.autoStart !== false && this.context?.config.autoStart !== false && !this.options.client) {
      const executable = await findWindowsExecutable("DeepSeek Harness.exe", typeof this.context?.config.executablePath === "string" ? this.context.config.executablePath : undefined);
      if (executable) await (this.context?.desktop ?? { retain: retainDesktop }).retain(executable, this.port);
    }
  }

  protected async startDesktop(error: unknown, signal?: AbortSignal): Promise<void> {
    if (process.platform !== "win32") throw error;
    const executablePath = typeof this.context?.config.executablePath === "string" ? this.context.config.executablePath : undefined;
    const executable = await findWindowsExecutable("DeepSeek Harness.exe", executablePath);
    if (!executable) throw new AgentOperationError("DESKTOP_EXECUTABLE_NOT_FOUND", "启动桌面程序", new Error("未找到 DeepSeek Harness.exe，无法启动 DSH CDP 桌面"));
    const timeoutMs = typeof this.context?.config.startupTimeoutMs === "number" ? this.context.config.startupTimeoutMs : 60_000;
    const preferredPort = this.preferredPort;
    const startedAt = Date.now();
    await recoverDesktopForPlugin(this.context?.desktop, {
      executable, preferredPort, ownedProcess: this.ownedProcess,
      ...(this.context?.desktop?.createCdp ? { preserveOtherInstances: true } : {}),
      args: port => ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`],
      beforeLaunch: async port => {
        this.port = port;
        this.client!.setPort?.(port);
        if (this.context?.dataDir) {
          const path = join(this.context.dataDir, "desktop-cdp.json");
          await mkdir(this.context.dataDir, { recursive: true });
          await writeFile(`${path}.tmp`, JSON.stringify({ preferredPort, port }), { mode: 0o600 });
          await rename(`${path}.tmp`, path);
        }
        this.context?.logger?.info?.("DSH CDP 端口不可用，正在启动带调试参数的桌面", { executable, port });
      },
      connect: () => this.client!.connect(signal), timeoutMs,
      onProcess: child => { this.ownedProcess = child; if (child) this.context?.registerDesktopProcess?.(child); },
      signal,
    });
    this.context?.logger?.info?.("DSH 桌面 CDP 会话已就绪", { port: this.port, elapsedMs: Date.now() - startedAt });
  }

}

export default DshPlugin;

function isMissingDshSessionError(error: unknown): boolean {
  return error instanceof Error && /DSH 桌面未找到可切换的会话/.test(error.message);
}

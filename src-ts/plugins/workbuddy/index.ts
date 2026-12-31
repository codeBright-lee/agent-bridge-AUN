import { createTaskAbility } from "../agent-task-ability";
import { interactionResponseSchema, interactionSchema, isInteractionResponse } from "../../agent-interaction";
import { AgentTaskAbilities } from "../agent-task-abilities";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "./executable";
export { findExecutable } from "./executable";
import { abortable, AgentOperationError, errorDetails, type AgentRequest, type AgentResponse, type SessionControlRequest } from "../../agent";
import { validateAttachments } from "../../attachments";
import { resolveRuntimePort, type PluginAbility, type PluginAbilityInvocation, type PluginContext, type PluginHealth } from "../../plugin";
import { WorkbuddyCdpClient, WorkbuddySubmissionNotStartedError, WORKBUDDY_MAX_WAIT_MS, type WorkbuddyClient } from "./cdp-client";
import { isDesktopCdpTransportError, retryDesktopCdp } from "../../desktop-cdp";
import { callCli, findCli } from "./cli-client";
import { WorkbuddySessionHistoryProvider } from "./session-history";
import type { SessionHistoryProvider, SessionHistoryUnsupported } from "../../session-history";
import { errorHasCode, terminateOwnedProcess, readWindowsExecutableVersion, type ManagedDesktopProcess } from "../desktop-launch";
import type { DesktopLayoutAdapter, DesktopLayoutsContext } from "../../desktop-layouts/service";
import type { LayoutIdentity, LayoutOperation, LayoutProfile, LayoutProbe } from "../../desktop-layouts/profile";
import { isDesktopCdpUnavailable, recoverDesktopForPlugin, retainDesktop, startDesktopRecoveryWatch } from "../desktop-runtime";
import { launchWorkbuddyDesktop } from "./desktop-launch";
import { createWorkbuddyAbilities } from "./ability";

export const workbuddyManifest = {
  id: "workbuddy", version: "1.1.66", displayName: "WorkBuddy", type: "agent" as const,
  entry: "dist/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health", "model-provider", "desktop-layouts"], configSchema: "config.schema.json",
};

export interface WorkbuddyPluginOptions { client?: WorkbuddyClient; executablePath?: string; cdpPort?: number; expertSelection?: boolean; replyTimeoutLimitMs?: number; nativeInput?: boolean; desktopRecoveryWatch?: boolean }
type Transport = "auto" | "cli" | "cdp";
type WorkbuddyActivationContext = Pick<PluginContext, "config" | "logger" | "runtime" | "signal" | "registerDesktopProcess" | "desktop" | "desktopStartup"> & Partial<Pick<PluginContext, "dataDir" | "desktopLayouts" | "desktopCollaboration">>;

export function extractExpertQuery(task: string): string | undefined {
  const text = task.normalize("NFKC");
  const match = text.match(/^(?:请)?(?:只要|调用|使用|帮我找|找|用|选择|切换到)\s*[“「"]?([^，。！？,!?\n“「"]{2,30}?专家(?:团)?)(?!技能)/)
    ?? text.match(/^([A-Za-z\u4e00-\u9fff]{2,24}?专家(?:团)?)(?=[，。！,!:：\s]|$)/);
  return match?.[1]?.trim() || undefined;
}

export class WorkbuddyPlugin {
  readonly manifest = workbuddyManifest;
  private layouts?: DesktopLayoutsContext;
  private runningLayoutIdentity?: LayoutIdentity;
  private layoutExecutable?: string;
  readonly desktopLayoutAdapter: DesktopLayoutAdapter = {
    operations: ["chat", "attachment"],
    versions: async signal => {
      signal?.throwIfAborted();
      const executable = findExecutable(this.layoutExecutable);
      const version = executable && process.platform === "win32" ? await readWindowsExecutableVersion(executable) : undefined;
      return { running: this.runningLayoutIdentity, ...(version ? { installed: { pluginId: "workbuddy", desktopVersion: version, platform: "win32" as const, channel: "stable", language: "zh-CN" } } : {}) };
    },
    inspect: async signal => {
      if (!this.client?.connected() || this.transport === "cli") return { state: "disconnected" };
      if (this.pending || this.client.pendingInteractionSessionId?.()) return { state: "busy" };
      return this.enqueue(async () => {
        const identity = await this.client?.desktopIdentity?.(); this.runningLayoutIdentity = identity;
        const controls = await this.client?.captureLayout?.(signal);
        return identity && controls ? { state: "idle", identity, controls } : { state: "disconnected" };
      });
    },
    probe: async (profile, operation, signal) => {
      if (this.pending || !this.client?.probeLayout) return { ok: false, reason: "WorkBuddy 当前忙或不支持布局探测", controls: {} };
      return this.enqueue(() => this.client!.probeLayout!(profile, operation, signal));
    },
  };
  private readonly taskAbilities = new AgentTaskAbilities({
    scope: action => action === "recent" ? "sidebar" : "current",
    execute: async (context, action, work) => {
      context.signal.throwIfAborted();
      if (action === "recent" || action === "read") return work();
      return this.enqueue(async () => {
        context.signal.throwIfAborted();
        if (!this.client?.connected()) await this.reconnect?.(context.signal);
        context.signal.throwIfAborted();
        const previous = this.pendingAbilityTask;
        try { return await work(); }
        catch (error) {
          if ((action === "new" || action === "run") && this.pendingAbilityTask !== previous) this.pendingAbilityTask = undefined;
          throw error;
        }
      });
    },
    recent: limit => this.sessionHistory!.listSessions({ limit }),
    read: async query => {
      if (!query.cursor) {
        const listed = await this.sessionHistory!.listSessions({ limit: 50 });
        if (!listed.supported) return listed;
      }
      return this.sessionHistory!.readSession(query);
    },
    select: (sessionId, context) => this.selectAbilityTask(sessionId, context),
    run: (request, selectedId, context) => this.runAbilityTask(request, selectedId, context),
  }, ["image", "document"], false, true);
  readonly abilities: PluginAbility[] = [...createWorkbuddyAbilities(() => this.health()), ...this.taskAbilities.abilities, {
    definition: { path: "agent/session/interaction/respond", name: "回答原任务待确认操作", summary: "只回答已展示且仍有效的原生任务选项；过期、未知或重复凭证不发送新任务，也不重复点击。", contract_revision: "1",
      params_schema: interactionResponseSchema,
      result_schema: { ...this.taskAbilities.abilities[0]!.definition.result_schema, properties: { ...(this.taskAbilities.abilities[0]!.definition.result_schema.properties as object), interaction: interactionSchema } },
      effects: ["state.read", "state.write", "system.interact"], auth_required: true, require_confirm: true, idempotency: "keyed" as const, allowed_modes: ["explicit"], aggregation: "none" as const, dedupe_retention_seconds: 3600 },
    handler: async (value: unknown, context: PluginAbilityInvocation) => {
      if (!isInteractionResponse(value)) throw new Error("待确认响应参数无效");
      return this.enqueue(async () => {
        context.signal.throwIfAborted();
        const bindingId = this.abilityBindings.get(value.sessionId);
        if (!bindingId || !this.client?.respondInteraction || this.client.pendingInteractionSessionId?.() !== bindingId) throw new Error("原任务待确认状态未知或已失效，未发送消息");
        const owner = this.interactionOwners.get(value.sessionId);
        if (!owner?.taskBound || owner.providerAid !== context.providerAid || owner.callerAid !== context.callerAid || owner.interactionId !== value.interactionId) throw new Error("确认不属于原任务的认证调用者");
        if (!this.client.connected()) await this.client.connect(context.signal, true);
        context.signal.throwIfAborted();
        this.interactionOwners.delete(value.sessionId);
        const response = await this.client.respondInteraction(value, bindingId, context.onMessage, context.signal);
        if (response.interaction) this.interactionOwners.set(value.sessionId, { ...owner, interactionId: response.interaction.interactionId });
        const task = createTaskAbility(async () => response, false, true);
        return { ...await task.handler({ task: "原任务确认" }, context) as object, sessionId: value.sessionId };
      });
    },
  }];
  get modelProvider() {
    if (this.transport === "cli" || (this.transport !== "cdp" && this.cliPath) || !this.client?.createTask || !this.client.complete) return undefined;
    return { complete: (request: import("../../plugin").ModelProviderRequest) => this.completeModelProvider(request) };
  }

  private client?: WorkbuddyClient;
  private collaboration?: PluginContext["desktopCollaboration"];
  private collaborationCallbacks?: import("./collaboration-tools").WorkbuddyCollaborationCallbacks;
  private collaborationSuppression = 0;
  private process?: ManagedDesktopProcess;
  private reconnect?: (signal?: AbortSignal) => Promise<void>;
  private recoveryWatch?: ReturnType<typeof startDesktopRecoveryWatch>;
  private cliPath?: string;
  private model?: string;
  private transport: Transport = "auto";
  private readonly replyTimeoutLimitMs: number;
  private timeoutMs = WORKBUDDY_MAX_WAIT_MS;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private activeSessionId?: string;
  /** 重载后待恢复的会话身份。 */
  private recoverableSessionId?: string;
  private recoverableConversationId?: string;
  private readonly sessionBindings = new Map<string, { conversationId: string; expert?: string | null }>();
  private activeDesktopConversationId?: string;
  private desktopSessionValid = true;
  private readonly knownSessions = new Set<string>();
  private readonly abilityBindings = new Map<string, string>();
  private readonly interactionOwners = new Map<string, { providerAid: string; callerAid?: string; interactionId: string; taskBound: boolean }>();
  private pendingAbilityTask?: { sessionId: string; bindingId: string; token: string };
  private sessionDataDir?: string;
  private sessionWrites: Promise<void> = Promise.resolve();
  private dailyPointsTimer?: NodeJS.Timeout;
  private dailyPointsActive = false;
  private dailyPointsDataDir?: string;
  private dailyPointsLogger?: PluginContext["logger"];
  private failure?: string;
  private activeCdpPort?: number;
  private expertSession = false;
  private activeExpert?: string | null;
  private startupSignal?: AbortSignal;
  private registerDesktopProcess?: PluginContext["registerDesktopProcess"];
  private desktop?: PluginContext["desktop"];
  sessionOperations: readonly string[] = [];
  sessionHistory?: SessionHistoryProvider;

  constructor(private readonly options: WorkbuddyPluginOptions = {}) { this.replyTimeoutLimitMs = options.replyTimeoutLimitMs ?? WORKBUDDY_MAX_WAIT_MS; }

  get attachmentInput(): boolean { return Boolean(this.client?.attachmentInput && this.client.complete && this.transport !== "cli" && (!this.cliPath || this.transport === "cdp")); }

  async activate(context: WorkbuddyActivationContext): Promise<void> {
    this.collaboration = context.desktopCollaboration;
    this.layouts = context.desktopLayouts;
    const config = context.config;
    this.runningLayoutIdentity = undefined;
    this.layoutExecutable = typeof config.executablePath === "string" ? config.executablePath : this.options.executablePath;
    if (config.transport !== undefined && !["auto", "cli", "cdp"].includes(String(config.transport))) throw new Error("transport 只能是 auto、cli 或 cdp");
    this.transport = (config.transport as Transport | undefined) ?? "auto";
    this.timeoutMs = Math.min(typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : 3_600_000, this.replyTimeoutLimitMs);
    this.model = typeof config.model === "string" && config.model.trim() ? config.model : undefined;
    this.cliPath = findCli(typeof config.cliPath === "string" ? config.cliPath : undefined);
    this.failure = undefined;
    this.taskAbilities.reset();
    this.abilityBindings.clear();
    this.pendingAbilityTask = undefined;
    this.interactionOwners.clear();
    this.activeSessionId = undefined;
    this.recoverableSessionId = undefined;
    this.recoverableConversationId = undefined;
    this.sessionBindings.clear();
    this.activeDesktopConversationId = undefined;
    this.activeExpert = undefined;
    this.expertSession = false;
    this.desktopSessionValid = true;
    this.knownSessions.clear();
    this.sessionDataDir = context.dataDir;
    this.startupSignal = context.signal;
    this.registerDesktopProcess = context.registerDesktopProcess;
    this.desktop = context.desktop;
    this.dailyPointsDataDir = context.dataDir;
    this.dailyPointsLogger = context.logger;
    let savedBinding: { sessionId: string; conversationId: string; expert?: string | null } | undefined;
    if (this.sessionDataDir) {
      const saved = await this.loadKnownSessions(this.sessionDataDir);
      for (const sessionId of saved.sessionIds) this.knownSessions.add(sessionId);
      for (const [sessionId, binding] of Object.entries(saved.bindings ?? {})) this.sessionBindings.set(sessionId, binding);
      savedBinding = saved.active;
    }
    this.sessionOperations = [];
    this.sessionHistory = new WorkbuddySessionHistoryProvider({
      scope: `workbuddy:cdp:${resolveRuntimePort(config, context.runtime, "workbuddy", "WORKBUDDY_CDP_PORT", this.options.cdpPort ?? 9229)}`,
      supported: () => this.transport !== "cli" && !(this.transport !== "cdp" && this.cliPath) && Boolean(this.client?.connected() && this.client.conversationId && this.client.readHistorySnapshot && this.client.historyAvailability),
      canActivate: () => this.transport !== "cli" && !(this.transport !== "cdp" && this.cliPath) && Boolean(this.client?.connected() && this.client.listConversations && this.client.activateConversation && this.client.readHistorySnapshot && this.client.historyAvailability),
      client: () => this.client,
      bind: (bindingId, conversationId) => this.bindHistorySession(bindingId, conversationId),
      run: async <T>(work: () => Promise<T>): Promise<T | SessionHistoryUnsupported> => {
        if (this.transport === "cli" || (this.transport !== "cdp" && this.cliPath)) return { supported: false, reason: "WorkBuddy CLI 模式不支持原生历史读取" };
        if (!this.client?.connected() || !this.client.conversationId || !this.client.readHistorySnapshot || !this.client.historyAvailability) return { supported: false, reason: "WorkBuddy 当前客户端未连接或不提供只读历史接口" };
        if (this.pending || this.client?.pendingInteractionSessionId?.()) return { supported: false, reason: "WorkBuddy 当前忙或正在等待交互，暂不读取历史" };
        return this.enqueue(async () => {
          if (this.client?.pendingInteractionSessionId?.()) return { supported: false, reason: "WorkBuddy 正在等待交互，暂不读取历史" };
          return work();
        });
      },
    });
    if (this.transport === "cli") {
      if (!this.cliPath) throw new Error("未找到 CodeBuddy CLI，请配置 cliPath");
      return;
    }
    const preferredPort = resolveRuntimePort(config, context.runtime, "workbuddy", "WORKBUDDY_CDP_PORT", this.options.cdpPort ?? 9229);
    let port = preferredPort;
    if (context.dataDir && !this.options.client) {
      try {
        const saved = JSON.parse(await readFile(join(context.dataDir, "desktop-cdp.json"), "utf8"));
        if (saved?.preferredPort === preferredPort && Number.isInteger(saved.port) && saved.port > 0 && saved.port <= 65535) port = saved.port;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") context.logger.warn("WorkBuddy 已保存端口读取失败，使用配置端口");
      }
    }
    this.activeCdpPort = port;
    this.client = this.options.client ?? new WorkbuddyCdpClient({ port, createCdp: context.desktop?.createCdp,
      autoApproveAudioTranscription: config.autoApproveAudioTranscription !== false,
      windowsExecutable: () => findExecutable(typeof config.executablePath === "string" ? config.executablePath : this.options.executablePath),
    });
    try { await this.connectOrStart(config, context.logger, port, context.dataDir, preferredPort, context.desktopStartup === "connect-only"); }
    catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      if (context.desktopStartup !== "connect-only") {
        this.client.close(); this.client = undefined;
        if (this.transport === "cdp" || !this.cliPath) throw error;
      } else context.logger.warn("WorkBuddy 当前离线，收到任务后按需连接或启动桌面");
    }
    if (this.collaboration && this.client?.setCollaborationTools && (this.transport === "cdp" || !this.cliPath)) {
      this.collaborationCallbacks = {
        onSession: evidence => this.collaboration!.bind(evidence.nativeSessionId),
        onTool: (evidence, input, signal) => this.collaboration!.execute({ nativeSessionId: evidence.nativeSessionId, toolCallId: evidence.toolCallId }, input, signal),
        onInvalidate: id => this.collaboration?.invalidate(id),
      };
      await this.client.setCollaborationTools(this.collaborationCallbacks);
    }
    this.sessionOperations = (this.transport === "cdp" || !this.cliPath) && this.client?.createTask ? ["new"] : [];
    if (savedBinding && this.sessionOperations.length && this.client?.connected() && await this.client?.conversationId?.() === savedBinding.conversationId) {
      this.activeSessionId = savedBinding.sessionId;
      this.activeDesktopConversationId = savedBinding.conversationId;
      this.activeExpert = savedBinding.expert;
    } else if (savedBinding && this.sessionOperations.length) {
      this.recoverableSessionId = savedBinding.sessionId;
      this.recoverableConversationId = savedBinding.conversationId;
    }
    if (this.dailyPointsDataDir && config.dailyPoints !== false && this.client?.claimDailyPoints) {
      const hour = typeof config.dailyPointsHour === "number" ? config.dailyPointsHour : 9;
      const minute = typeof config.dailyPointsMinute === "number" ? config.dailyPointsMinute : 0;
      if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error("积分领取时间无效");
      this.scheduleDailyPoints(hour, minute);
    }
    this.recoveryWatch = startDesktopRecoveryWatch({
      eligible: () => (process.platform === "win32" && !this.options.client || this.options.desktopRecoveryWatch === true) && this.transport !== "cli" && !(this.transport !== "cdp" && this.cliPath) && !this.pending && !this.pendingAbilityTask && !!this.client && !this.client.pendingInteractionSessionId?.(),
      probe: async () => {
        const client = this.client;
        if (!client?.connected()) throw new Error("WorkBuddy CDP 未连接");
        try { await client.healthCheck?.(); }
        catch (error) { client.close(); throw error; }
      },
      enqueue: work => { const run = this.queue.then(work); this.queue = run.then(() => undefined, () => undefined); return run; },
      onError: error => context.logger.warn(`WorkBuddy 桌面只读健康检查失败（CDP 端口 ${this.activeCdpPort}）：${errorDetails(error)}；等待下一次用户请求恢复`),
      onCheck: health => context.logger.info("桌面 CDP 探活", { ...health, port: this.activeCdpPort }),
    });
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.dailyPointsActive = false;
    await this.recoveryWatch?.stop();
    this.recoveryWatch = undefined;
    if (this.dailyPointsTimer) clearTimeout(this.dailyPointsTimer);
    this.dailyPointsTimer = undefined;
    await this.queue;
    this.taskAbilities.reset();
    this.pendingAbilityTask = undefined;
    this.interactionOwners.clear();
    await this.sessionWrites.catch(() => {});
    await this.client?.setCollaborationTools?.(undefined);
    if (_reason !== "reload") await terminateOwnedProcess(this.process);
    this.collaborationCallbacks = undefined;
    this.collaboration?.invalidate(); this.collaboration = undefined;
    this.client?.close(); this.client = undefined;
    this.layouts = undefined;
    this.runningLayoutIdentity = undefined;
    this.layoutExecutable = undefined;
    this.process = undefined;
    this.reconnect = undefined;
    this.startupSignal = undefined;
    this.registerDesktopProcess = undefined;
  }

  private scheduleDailyPoints(hour: number, minute: number): void {
    this.dailyPointsActive = true;
    const now = new Date();
    const scheduled = new Date(now);
    scheduled.setHours(hour, minute, 0, 0);
    const due = scheduled <= now;
    const arm = () => {
      if (!this.dailyPointsActive) return;
      const next = new Date();
      next.setHours(hour, minute, 0, 0);
      if (next <= new Date()) next.setDate(next.getDate() + 1);
      this.dailyPointsTimer = setTimeout(() => { void run(); }, Math.max(1, next.getTime() - Date.now()));
    };
    const run = async () => {
      if (!this.dailyPointsDataDir || !this.client?.claimDailyPoints) return;
      const date = new Date().toLocaleDateString("sv-SE");
      const file = join(this.dailyPointsDataDir, "daily-points.json");
      try {
        const state = JSON.parse(await readFile(file, "utf8")) as { date?: string };
        if (state.date === date) { arm(); return; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.dailyPointsLogger?.error("WorkBuddy 每日积分状态读取失败", { error: error instanceof Error ? error.message : String(error) });
          arm();
          return;
        }
      }
      try {
        await mkdir(this.dailyPointsDataDir, { recursive: true });
        const result = await this.enqueue(() => this.client!.claimDailyPoints!());
        if (result.clicked.some(label => /(签到|领取(?:积分|奖励)?|收下奖励)/.test(label))) {
          await writeFile(file, JSON.stringify({ date }), { mode: 0o600 });
        }
        this.dailyPointsLogger?.info("WorkBuddy 每日免费积分领取检查完成", result);
      } catch (error) {
        this.dailyPointsLogger?.error("WorkBuddy 每日积分领取失败", { error: error instanceof Error ? error.message : String(error) });
      } finally { arm(); }
    };
    if (due) {
      this.dailyPointsTimer = setTimeout(() => { void run(); }, 1);
    } else {
      this.dailyPointsTimer = setTimeout(() => { void run(); }, Math.max(1, scheduled.getTime() - Date.now()));
    }
  }

  async health(): Promise<PluginHealth> {
    const details = { transport: this.transport, ...(this.activeCdpPort ? { port: this.activeCdpPort } : {}), ...(this.recoveryWatch ? { cdpHealth: { ...this.recoveryWatch.health } } : {}) };
    if (this.client?.connected()) return { status: "ready", details: { ...details, transport: "cdp" } };
    if (this.transport !== "cdp" && this.cliPath && existsSync(this.cliPath)) return { status: "ready", details: { transport: "cli" } };
    return { status: "failed", message: this.failure ?? "WorkBuddy CDP 未连接；桌面升级后请在后台使用“重启桌面”恢复连接", details };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (request.aunMessage) {
      if (!this.client?.aunMessage) throw new Error("WorkBuddy 原生会话回执入口不可用，请升级插件并检查 CDP 连接");
      request.aunMessage.guard?.();
      if (!this.client.connected()) {
        try { await this.client.connect(); }
        catch (error) {
          if (request.aunMessage.action === "reply") return { text: "CDP 暂不可用，保留原回执等待恢复", sessionId: request.aunMessage.nativeSessionId,
            aunMessage: { state: "waiting", error: error instanceof Error ? error.message : String(error) } };
          throw error;
        }
      }
      request.aunMessage.guard?.();
      return this.client.aunMessage(request);
    }
    if (!request.task.trim()) throw new Error("消息内容不能为空");
    validateAttachments(request.attachments);
    const run = this.enqueue(async () => {
      request.signal?.throwIfAborted();
      const work = async () => {
        if (request.aunExecution && this.client && (this.transport === "cdp" || !this.cliPath) && !this.client.connected()) {
          try { await this.reconnect?.(request.signal); }
          catch (error) {
            if (isDesktopCdpTransportError(error) || isDesktopCdpUnavailable(error)) throw new WorkbuddySubmissionNotStartedError("连接 WorkBuddy 桌面", error);
            throw error;
          }
        }
        this.requireNativeCollaborationSupport(request);
        try {
          const execute = () => this.complete(request);
          const response = await (this.requiresLegacyCollaborationSuppression(request) ? this.withCollaborationSuppressed(execute) : execute());
          await this.synchronizeSession();
          return response;
        } catch (error) {
          // 失败时桌面可能已切换，保留原绑定并要求重新校验或恢复。
          this.desktopSessionValid = false;
          if (error instanceof WorkbuddySubmissionNotStartedError) this.client?.close();
          throw error;
        }
      };
      if (!request.aunExecution) return work();
      const signal = this.startupSignal && request.signal ? AbortSignal.any([this.startupSignal, request.signal]) : this.startupSignal ?? request.signal;
      let waiting = false;
      return retryDesktopCdp(work, { signal, attempts: signal ? Infinity : 3, delayMs: 1_000, maxDelayMs: 15_000, retry: error => {
        if (!(error instanceof WorkbuddySubmissionNotStartedError)) return false;
        if (!waiting) this.dailyPointsLogger?.warn("WorkBuddy 消息尚未提交，保留原请求等待桌面连接恢复", { requestId: request.aunExecution!.requestId, stage: error.stage });
        waiting = true;
        return true;
      } });
    });
    const response = await run;
    return { ...response, sessionId: request.sessionId ?? response.sessionId };
  }

  private async synchronizeSession(): Promise<void> {
    if (this.activeSessionId && this.desktopSessionValid && this.client?.conversationId) {
      try {
        const conversationId = await this.client.conversationId();
        if (this.activeDesktopConversationId && conversationId !== this.activeDesktopConversationId) {
          this.desktopSessionValid = false;
          throw new Error("WorkBuddy 桌面任务已切换，已保留原会话绑定");
        }
        this.activeDesktopConversationId = conversationId;
        if (this.activeDesktopConversationId) this.sessionBindings.set(this.activeSessionId, { conversationId: this.activeDesktopConversationId, expert: this.activeExpert });
        await this.persistKnownSessions();
      } catch (error) {
        this.dailyPointsLogger?.warn("WorkBuddy 会话状态同步失败，已保留本轮回复", { stage: "完成后读取会话标识或保存映射", error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private async bindHistorySession(bindingId: string, conversationId: string, expert: string | null = null): Promise<void> {
    const previous = { activeSessionId: this.activeSessionId, activeDesktopConversationId: this.activeDesktopConversationId, activeExpert: this.activeExpert, expertSession: this.expertSession, valid: this.desktopSessionValid, known: this.knownSessions.has(bindingId), binding: this.sessionBindings.get(bindingId) };
    this.knownSessions.add(bindingId);
    this.sessionBindings.set(bindingId, { conversationId, expert });
    this.activeSessionId = bindingId;
    this.activeDesktopConversationId = conversationId;
    this.activeExpert = expert;
    this.expertSession = Boolean(expert);
    this.desktopSessionValid = true;
    try { await this.persistKnownSessions(); }
    catch (error) {
      this.activeSessionId = previous.activeSessionId;
      this.activeDesktopConversationId = previous.activeDesktopConversationId;
      this.activeExpert = previous.activeExpert;
      this.expertSession = previous.expertSession;
      this.desktopSessionValid = previous.valid;
      if (!previous.known) this.knownSessions.delete(bindingId);
      if (previous.binding) this.sessionBindings.set(bindingId, previous.binding);
      else this.sessionBindings.delete(bindingId);
      throw error;
    }
  }

  private async abilityTaskState(context: PluginAbilityInvocation, bindingId?: string): Promise<WorkbuddyClient> {
    if (this.transport === "cli" || (this.transport !== "cdp" && this.cliPath)) throw new Error("WorkBuddy CLI 不支持原生任务管理");
    const client = this.client;
    if (!client?.connected() || !client.conversationId || !client.listConversations || !client.activateConversation || !client.createTask || !client.complete || !client.historyAvailability) throw new Error("WorkBuddy 当前客户端不支持安全任务管理");
    const preparation = { signal: context.signal };
    const state = await client.historyAvailability(preparation);
    const ownInteraction = bindingId && client.pendingInteractionSessionId?.() === bindingId;
    if (state.generating && !state.waiting || (state.waiting || client.pendingInteractionSessionId?.()) && !ownInteraction) throw new Error("WorkBuddy 当前有待确认操作或正在生成回复，未切换或发送任务");
    if (state.conversationId !== await client.conversationId(preparation)) throw new Error("WorkBuddy 当前任务身份变化，未切换或发送任务");
    return client;
  }

  private async releaseStaleAbilityTask(): Promise<void> {
    const pending = this.pendingAbilityTask;
    const client = this.client;
    if (!pending || !client?.connected() || !client.conversationId || !client.blankTaskToken) return;
    if (this.activeSessionId === pending.bindingId && await client.conversationId() === undefined && await client.blankTaskToken() === pending.token) return;
    this.pendingAbilityTask = undefined;
    if (this.activeSessionId === pending.bindingId) {
      this.activeSessionId = undefined;
      this.activeDesktopConversationId = undefined;
      this.desktopSessionValid = false;
    }
  }

  private async selectAbilityTask(sessionId: string | undefined, context: PluginAbilityInvocation): Promise<{ sessionId: string; title: string }> {
    await this.releaseStaleAbilityTask();
    const pendingBinding = sessionId && this.abilityBindings.get(sessionId);
    if (sessionId && pendingBinding && this.client?.pendingInteractionSessionId?.() === pendingBinding) {
      this.requireTextInteractionOwner(sessionId, context);
      const client = await this.abilityTaskState(context, pendingBinding);
      if (await client.conversationId!({ signal: context.signal }) !== sessionId) throw new Error("WorkBuddy 原会话已切换，未确认选项");
      return { sessionId, title: "WorkBuddy 待确认任务" };
    }
    const client = await this.abilityTaskState(context);
    context.signal.throwIfAborted();
    if (this.pendingAbilityTask) throw new Error("WorkBuddy 当前空白任务已绑定，请先完成该任务首条消息");
    if (sessionId !== undefined) {
      const target = (await client.listConversations!()).find(item => item.id === sessionId);
      if (!target) throw new Error("WorkBuddy 目标任务不存在于当前可见目录，未新建任务");
      context.signal.throwIfAborted();
      await client.activateConversation!(sessionId, true, { signal: context.signal });
      context.signal.throwIfAborted();
      if (await client.conversationId!({ signal: context.signal }) !== sessionId) throw new Error("WorkBuddy 切换后任务身份校验失败");
      await this.abilityTaskState(context);
      const bindingId = this.abilityBindings.get(sessionId) ?? `ability:${randomUUID()}`;
      const expert = [...this.sessionBindings.values()].find(binding => binding.conversationId === sessionId)?.expert ?? null;
      await this.bindHistorySession(bindingId, sessionId, expert);
      this.abilityBindings.set(sessionId, bindingId);
      return { sessionId, title: target.title };
    }
    const before = await client.conversationId!({ signal: context.signal });
    const bindingId = `ability:${randomUUID()}`;
    await this.createSession(bindingId, undefined, { signal: context.signal, aunExecution: context.aunExecution });
    context.signal.throwIfAborted();
    const nativeId = await client.conversationId!({ signal: context.signal });
    if (nativeId) {
      if (nativeId === before) throw new Error("WorkBuddy 新任务身份未变化，拒绝复用旧任务");
      await this.bindHistorySession(bindingId, nativeId);
      this.abilityBindings.set(nativeId, bindingId);
      return { sessionId: nativeId, title: "WorkBuddy 新任务" };
    }
    const token = await client.blankTaskToken?.();
    if (!token) throw new Error("WorkBuddy 无法校验新建空白页绑定，未发送消息");
    context.signal.throwIfAborted();
    const handle = `workbuddy-pending:${randomUUID()}`;
    this.pendingAbilityTask = { sessionId: handle, bindingId, token };
    return { sessionId: handle, title: "WorkBuddy 临时空白任务（尚未分配原生 ID）" };
  }

  private requireTextInteractionOwner(sessionId: string, context: PluginAbilityInvocation): void {
    const owner = this.interactionOwners.get(sessionId);
    if (owner?.taskBound || owner && (owner.providerAid !== context.providerAid || owner.callerAid !== context.callerAid)) throw new Error("WorkBuddy 待确认操作须由原任务调用者按原方式选择");
  }

  private async runAbilityTask(request: AgentRequest, selectedId: string | undefined, context: PluginAbilityInvocation): Promise<AgentResponse & { sessionId: string }> {
    const execution = context.aunExecution ?? request.aunExecution;
    this.requireNativeCollaborationSupport({ ...request, aunExecution: execution });
    const run = () => this.runAbilityTaskCore(request, selectedId, context);
    return await (this.requiresLegacyCollaborationSuppression({ ...request, aunExecution: execution }) ? this.withCollaborationSuppressed(run) : run());
  }

  private async runAbilityTaskCore(request: AgentRequest, selectedId: string | undefined, context: PluginAbilityInvocation): Promise<AgentResponse & { sessionId: string }> {
    if (this.transport === "cli" || (this.transport !== "cdp" && this.cliPath)) return { ...await this.complete(request), sessionId: request.sessionId! };
    await this.releaseStaleAbilityTask();
    if (!selectedId) selectedId = (await this.selectAbilityTask(undefined, context)).sessionId;
    const pending = this.pendingAbilityTask;
    const bindingId = pending?.sessionId === selectedId ? pending.bindingId : this.abilityBindings.get(selectedId);
    if (!bindingId) throw new Error("WorkBuddy 任务绑定已失效，未发送消息");
    if (this.client?.pendingInteractionSessionId?.() === bindingId) this.requireTextInteractionOwner(selectedId, context);
    const client = await this.abilityTaskState(context, bindingId);
    let expectedNativeId: string | undefined;
    if (pending?.sessionId === selectedId) {
      if (this.activeSessionId !== bindingId || await client.conversationId!(request) !== undefined || await client.blankTaskToken?.() !== pending.token) throw new Error("WorkBuddy 空白任务绑定已失效，未发送消息");
      this.desktopSessionValid = true;
    } else {
      if (pending) throw new Error("WorkBuddy 当前空白任务已绑定其他任务，未发送消息");
      if (!(this.nativeCollaborationAvailable() && await client.conversationId!(request) === selectedId) && !(await client.listConversations!()).some(item => item.id === selectedId)) throw new Error("WorkBuddy 目标任务不存在于当前可见目录，未新建任务");
      expectedNativeId = selectedId;
      if (await client.conversationId!(request) !== selectedId) this.desktopSessionValid = false;
      context.signal.throwIfAborted();
      await this.ensureSession(bindingId, request);
      if (await client.conversationId!(request) !== selectedId) throw new Error("WorkBuddy 发送前目标任务身份校验失败");
    }
    context.signal.throwIfAborted();
    try {
      const response = await this.complete({ ...request, aunExecution: context.aunExecution ?? request.aunExecution, sessionId: bindingId }, false, pending?.sessionId === selectedId ? pending.token : undefined, true);
      const nativeId = await client.conversationId!(request);
      if (!nativeId || expectedNativeId && nativeId !== expectedNativeId || response.sessionId && response.sessionId !== nativeId) throw new Error("WorkBuddy 回复后任务身份变化，未接受其他任务结果");
      await this.synchronizeSession();
      this.abilityBindings.set(nativeId, bindingId);
      if (response.interaction) this.interactionOwners.set(nativeId, { providerAid: context.providerAid, callerAid: context.callerAid, interactionId: response.interaction.interactionId, taskBound: request.interactionMode === "task-bound" });
      else if (this.client?.pendingInteractionSessionId?.() !== bindingId) this.interactionOwners.delete(nativeId);
      if (pending?.sessionId === selectedId) this.pendingAbilityTask = undefined;
      return { ...response, sessionId: nativeId };
    } catch (error) { this.desktopSessionValid = false; throw error; }
  }

  private async completeModelProvider(request: import("../../plugin").ModelProviderRequest): Promise<{ text: string }> {
    let stage = "WorkBuddy 模型排队（queue）";
    try {
      request.signal.throwIfAborted();
      const run = this.enqueue(async () => {
        request.signal.throwIfAborted();
        const client = this.client;
        if (!client?.connected() || !client.complete) throw new Error("WorkBuddy CDP 未连接，模型请求不会启动或重启桌面");
        await this.releaseStaleAbilityTask();
        if (this.pendingAbilityTask) throw new Error("WorkBuddy 当前空白任务已绑定远程任务，模型请求未接管该首页");
        const availability = await client.historyAvailability?.();
        if (availability?.waiting || availability?.generating) throw new Error("WorkBuddy 当前有待确认操作或正在生成回复，模型请求未切换会话");
        stage = "连接 WorkBuddy 模型（connect）";
        const previous = { sessionId: this.activeSessionId, conversationId: await client.conversationId?.(), expert: this.activeExpert, expertSession: this.expertSession, valid: this.desktopSessionValid };
        try {
          stage = "等待 WorkBuddy 模型生成（generate）";
          const response = await this.complete({ task: request.prompt, sessionId: request.sessionId, timeoutMs: request.timeoutMs, signal: request.signal }, true);
          return { text: response.text };
        } finally {
          await this.synchronizeSession();
          if (client.connected()) {
            if (previous.conversationId) {
              if (!client.activateConversation) throw new Error("WorkBuddy 无法恢复用户原会话");
              await client.activateConversation(previous.conversationId, true);
            } else if (client.conversationId) await client.createTask!();
          }
          this.activeSessionId = previous.sessionId;
          this.activeDesktopConversationId = previous.conversationId;
          this.activeExpert = previous.expert;
          this.expertSession = previous.expertSession;
          this.desktopSessionValid = previous.valid;
          await this.persistKnownSessions();
        }
      });
      return await abortable(run, request.signal);
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError("WORKBUDDY_MODEL_FAILED", stage, error);
    }
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (this.pending) throw new Error("WorkBuddy 当前忙，无法创建新会话");
    if (request.operation !== "new") throw new Error(`WorkBuddy 不支持会话操作：${String(request.operation)}`);
    const sessionId = request.sessionId?.trim();
    if (!sessionId) throw new Error("WorkBuddy 新会话缺少 sessionId");
    if (this.transport === "cli" || (this.transport !== "cdp" && this.cliPath) || !this.client?.createTask) throw new Error("WorkBuddy 当前传输不支持新建会话");
    if (!this.client.connected()) await this.reconnect?.(request.signal);
    if (!this.client.connected()) throw new Error("WorkBuddy CDP 未连接");
    return this.enqueue(async () => {
      if (this.knownSessions.has(sessionId)) throw new Error("WorkBuddy 不支持恢复旧 WorkBuddy 会话");
      await this.createSession(sessionId, request.name, request);
      return { text: "WorkBuddy 已创建新会话", sessionId };
    });
  }

  private async complete(request: AgentRequest, modelRequest = false, expectedBlankTaskToken?: string, nativeInput = modelRequest || this.options.nativeInput !== false): Promise<AgentResponse> {
    let stage = "连接 WorkBuddy 桌面";
    const requestId = request.aunExecution?.requestId;
    const trace = { traceId: requestId, requestId, agentPlugin: "workbuddy" };
    const startedAt = Date.now();
    try {
      await this.releaseStaleAbilityTask();
      const timeout = Math.min(request.timeoutMs ?? this.timeoutMs, this.replyTimeoutLimitMs);
      const expert = modelRequest || this.options.expertSelection === false ? undefined : extractExpertQuery(request.task);
      const usesCli = Boolean(this.cliPath && this.transport !== "cdp" && !expert);
      const hasAttachments = Array.isArray(request.attachments) && request.attachments.length > 0;
      if (hasAttachments && !this.attachmentInput) throw new Error("WorkBuddy 当前传输不支持附件输入");
      if (requestId && !usesCli) this.dailyPointsLogger?.info("WorkBuddy 开始检查任务 CDP", { ...trace, stage: "检查 CDP", connected: this.client?.connected() === true });
      if (!usesCli && !this.client?.connected()) {
        if (modelRequest) throw new Error("WorkBuddy CDP 已断开，模型请求不会启动或重启桌面");
        await this.reconnect?.(request.signal);
      }
      if (requestId && !usesCli) this.dailyPointsLogger?.info("WorkBuddy 任务 CDP 状态已确认", { ...trace, stage: "CDP 检查返回", connected: this.client?.connected() === true, durationMs: Date.now() - startedAt });
      stage = "核对 WorkBuddy 桌面布局";
      const operation: LayoutOperation = request.attachments?.length ? "attachment" : "chat";
      let selected: { identity: LayoutIdentity; hash: string; profile: LayoutProfile } | undefined;
      // 待选择交互继续使用原任务的布局快照，不能在中途重新选取布局。
      if (!usesCli && !this.client?.pendingInteractionSessionId?.() && this.layouts && await this.layouts.enabled?.() !== false && this.client?.desktopIdentity) {
        const identity = await this.client.desktopIdentity(); this.runningLayoutIdentity = identity;
        if (!identity) throw new Error("无法确认 WorkBuddy 运行版本，未输入或发送消息");
        const result = await this.layouts.resolve(identity, request.signal);
        if (result.status === "disabled") this.client.setLayoutProfile?.(undefined);
        else {
          const probes: Array<{ sha256: string; source: string; reason: string; controls: LayoutProbe["controls"] }> = [];
          for (const candidate of result.candidates) {
            const probe = await this.client.probeLayout?.(candidate.profile, operation, request.signal);
            if (probe?.ok) {
              this.client.setLayoutProfile?.(candidate.profile); selected = { identity, hash: candidate.sha256, profile: candidate.profile }; break;
            }
            probes.push({ sha256: candidate.sha256, source: candidate.source, reason: probe?.reason ?? "客户端未提供布局检查结果", controls: probe?.controls ?? {} });
          }
          if (!selected) {
            this.client.setLayoutProfile?.(undefined);
            this.dailyPointsLogger?.warn("WorkBuddy 布局只读检查失败", { identity, operation, resolutionStatus: result.status, resolutionError: result.errorCode, probes });
            await this.layouts.report({ identity, kind: result.newVersion ? "adaptation-needed" : result.candidates.some(item => item.source !== "builtin" && item.profile.identity.desktopVersion === identity.desktopVersion) ? "known-version-regression" : "version-unknown", profileHashes: result.candidates.map(item => item.sha256), missingControls: [], errorCode: result.errorCode ?? "LAYOUT_PROBE_FAILED" }, request.signal);
            throw new Error(result.guidance === "upgrade-required" ? "请升级 WorkBuddy 桌面程序后重试" : `WorkBuddy 布局未通过只读兼容检查，未输入或发送消息；${[...new Set(probes.map(probe => probe.reason))].join("；") || result.errorCode || "没有可用布局候选"}`);
          }
          if (result.newVersion) await this.layouts.report({ identity, kind: "compatible-new-version", profileHashes: [selected.hash], missingControls: [], errorCode: "LAYOUT_COMPATIBLE_NEW_VERSION" }, request.signal);
        }
      }
      const finish = async (response: AgentResponse): Promise<AgentResponse> => {
        if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, operation);
        if (requestId) this.dailyPointsLogger?.info("WorkBuddy 桌面任务返回", { ...trace, stage: "桌面任务返回", waitingForUser: Boolean(response.interaction), durationMs: Date.now() - startedAt });
        return response;
      };
      const pendingInteractionSessionId = this.client?.pendingInteractionSessionId?.();
      if (!usesCli && pendingInteractionSessionId && pendingInteractionSessionId !== request.sessionId) throw new Error("WorkBuddy 正在等待另一个会话的选择");
      if (usesCli && request.sessionId) throw new Error("CodeBuddy CLI 会话隔离未验证，不能处理带 sessionId 的请求");
      if (!usesCli && !request.sessionId && this.activeSessionId) throw new Error("WorkBuddy 已绑定逻辑会话，请使用相同 sessionId 或先执行 /new");
      if (!usesCli && !request.sessionId && !this.desktopSessionValid) throw new Error("WorkBuddy 桌面任务状态未知，请先创建新会话");
      stage = "准备或恢复 WorkBuddy 会话";
      if (!usesCli) await this.ensureSession(request.sessionId, request.aunExecution ? { signal: request.signal, aunExecution: request.aunExecution } : request);
      let rebind: ((conversationId: string) => Promise<void>) | undefined;
      if (!usesCli && request.aunExecution && this.nativeCollaborationAvailable()) {
        const nativeId = await this.client?.conversationId?.({ signal: request.signal });
        if (!nativeId || request.sessionId && this.activeDesktopConversationId && nativeId !== this.activeDesktopConversationId) throw new Error("WorkBuddy 入站协作尚未取得经核验的原生会话，未发送消息");
        const execution = request.aunExecution;
        rebind = id => this.collaboration!.bind(id, execution);
        await rebind(nativeId);
      }
      if (selected) {
        const probe = await this.client?.probeLayout?.(selected.profile, operation, request.signal);
        if (!probe?.ok) {
          this.dailyPointsLogger?.warn("WorkBuddy 切换会话后布局只读检查失败", { identity: selected.identity, operation, sha256: selected.hash, probe });
          throw new Error(`WorkBuddy 切换会话后布局或原生身份发生变化，未提交任务；${probe?.reason ?? "客户端未提供布局检查结果"}`);
        }
      }
      stage = "执行 WorkBuddy 桌面任务";
      if (requestId && !usesCli) this.dailyPointsLogger?.info("WorkBuddy 会话准备已通过，开始执行桌面任务", { ...trace, stage, timeoutMs: timeout, connected: this.client?.connected() === true });
      if (expert) {
        if (!this.client?.connected()) throw new Error(`专家请求需要已连接的 WorkBuddy 桌面端：${expert}`);
        if (request.sessionId && this.activeExpert !== undefined && this.activeExpert !== expert) throw new Error("WorkBuddy 切换专家需要先执行 /new，避免丢失当前会话历史");
        const select = request.sessionId && this.activeExpert === expert ? undefined : expert;
        if (request.sessionId) this.activeExpert = expert;
        this.expertSession = true;
        try {
          if (this.client.complete) return finish(await this.client.complete({ ...request, timeoutMs: timeout }, select, false, request.sessionId ? this.activeDesktopConversationId ?? null : undefined, expectedBlankTaskToken, nativeInput, rebind));
          return finish({ text: await this.client.direct(request.task, timeout, select) });
        }
        catch (error) { if (select) this.desktopSessionValid = false; throw error; }
      }
      if (usesCli) return { text: await callCli(this.cliPath!, request.task, "local-test", timeout, this.model) };
      if (!this.client?.connected()) throw new Error("WorkBuddy CDP 未连接");
      const reset = !request.sessionId && this.expertSession;
      if (!request.sessionId) this.expertSession = false;
      if (request.sessionId && this.activeExpert === undefined) this.activeExpert = null;
      try {
        if (this.client.complete) return finish(await this.client.complete({ ...request, timeoutMs: timeout }, undefined, reset, request.sessionId ? this.activeDesktopConversationId ?? null : undefined, expectedBlankTaskToken, nativeInput, rebind));
        return finish({ text: await this.client.direct(request.task, timeout, undefined, reset) });
      }
      catch (error) { if (reset) this.desktopSessionValid = false; throw error; }
    } catch (error) {
      if (requestId) this.dailyPointsLogger?.warn("WorkBuddy AUN 任务阶段失败", { ...trace, stage: error instanceof AgentOperationError ? error.stage : stage,
        errorCode: error instanceof AgentOperationError ? error.code : "WORKBUDDY_TASK_FAILED", durationMs: Date.now() - startedAt, aborted: request.signal?.aborted === true });
      if (error instanceof AgentOperationError || (error as { stage?: unknown })?.stage) throw error;
      throw new AgentOperationError("WORKBUDDY_TASK_FAILED", stage, error);
    }
  }

  private requireNativeCollaborationSupport(request: AgentRequest): void {
    if (request.aunExecution?.chain && !this.nativeCollaborationAvailable()) {
      throw new Error("WorkBuddy 当前客户端不支持安全的原生协作会话");
    }
  }
  private nativeCollaborationAvailable(): boolean {
    return Boolean(this.collaboration && this.collaborationCallbacks && this.client?.createCollaborationTask
      && this.client.setCollaborationTools && this.client.collaborationAvailable?.() !== false && this.collaborationSuppression === 0);
  }
  private requiresLegacyCollaborationSuppression(request: AgentRequest): boolean {
    return Boolean(request.aunExecution && !request.aunExecution.chain && this.collaboration && this.collaborationCallbacks
      && !this.nativeCollaborationAvailable());
  }
  private async withCollaborationSuppressed<T>(work: () => Promise<T> | T): Promise<T> {
    const outer = this.collaborationSuppression++ === 0;
    try { if (outer) await this.client?.setCollaborationTools?.(undefined); return await work(); }
    finally {
      if (--this.collaborationSuppression === 0 && this.collaborationCallbacks && this.collaboration) await this.client?.setCollaborationTools?.(this.collaborationCallbacks);
    }
  }

  private async ensureSession(sessionId?: string, request?: Pick<AgentRequest, "signal" | "onMessage" | "aunExecution">): Promise<void> {
    if (this.pendingAbilityTask && this.pendingAbilityTask.bindingId !== sessionId) throw new Error("WorkBuddy 当前空白任务已绑定远程任务，未接管该首页");
    if (!sessionId) return;
    if (!this.client?.connected()) throw new Error("WorkBuddy CDP 未连接");
    if (!this.client.createTask) throw new Error("WorkBuddy 客户端不支持新建会话");
    if (this.activeSessionId === sessionId && this.desktopSessionValid) {
      if (this.activeDesktopConversationId && await this.client.conversationId?.(request) !== this.activeDesktopConversationId) {
        this.desktopSessionValid = false;
        if (!this.client.activateConversation) throw new Error("WorkBuddy 桌面任务已切换，当前客户端不支持恢复原会话，本次未发送消息");
      } else return;
    }
    if (this.knownSessions.has(sessionId)) {
      const binding = this.sessionBindings.get(sessionId);
      const conversationId = binding?.conversationId ?? (this.recoverableSessionId === sessionId ? this.recoverableConversationId : undefined);
      if (!conversationId) {
        const availability = await this.client.historyAvailability?.();
        if (availability?.generating || availability?.waiting) throw new Error("WorkBuddy 当前任务仍在生成或等待确认，暂不创建新会话，请等待原任务完成");
        this.dailyPointsLogger?.warn("WorkBuddy 旧会话缺少桌面绑定，已为本次新消息创建独立任务；旧任务未重发", { sessionId });
        await this.createSession(sessionId, undefined, request);
        await request?.onMessage?.("WorkBuddy 原会话未能确认任务标识，已重新打开新任务处理本次消息；旧任务保留。");
        return;
      }
      if (!this.client.activateConversation) throw new Error("WorkBuddy 不支持恢复旧 WorkBuddy 会话");
      // 普通聊天和模型请求都不能抢占桌面上正在生成或等待确认的任务。
      if (await this.client.conversationId?.(request) !== conversationId) await this.client.activateConversation(conversationId, true, request);
      const availability = await this.client.historyAvailability?.();
      if (availability?.generating && !availability.waiting) throw new Error("WorkBuddy 原会话任务仍在生成，未追加消息；请等待原任务完成，不要重复提交");
      this.activeSessionId = sessionId;
      this.activeDesktopConversationId = conversationId;
      this.activeExpert = binding?.expert;
      this.desktopSessionValid = true;
      this.recoverableSessionId = undefined;
      this.recoverableConversationId = undefined;
      return;
    }
    await this.createSession(sessionId, undefined, request);
  }

  private async createSession(sessionId: string, name?: string, request?: Pick<AgentRequest, "signal" | "onMessage" | "aunExecution">): Promise<void> {
    await this.releaseStaleAbilityTask();
    if (this.pendingAbilityTask && this.pendingAbilityTask.bindingId !== sessionId) throw new Error("WorkBuddy 当前空白任务已绑定远程任务，未接管该首页");
    // 点击失败时桌面可能已经切换，保留逻辑绑定但禁止向未知任务续发。
    this.desktopSessionValid = false;
    this.activeSessionId = undefined;
    this.activeDesktopConversationId = undefined;
    this.knownSessions.add(sessionId);
    await this.persistKnownSessions();
    try {
      request?.signal?.throwIfAborted();
      // 话题 new 早于首轮入站上下文，原生桥可用时仍须先取得真实会话。
      if (this.nativeCollaborationAvailable()) {
        const nativeId = await this.client!.createCollaborationTask!(name, request);
        if (!nativeId || await this.client!.conversationId?.(request) !== nativeId) throw new Error("WorkBuddy 新协作会话身份校验失败");
        if (request?.aunExecution) await this.collaboration!.bind(nativeId, request.aunExecution);
        this.activeDesktopConversationId = nativeId;
      } else await this.client!.createTask!(name, request);
    } catch (error) {
      this.knownSessions.delete(sessionId);
      try { await this.persistKnownSessions(); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], "WorkBuddy 新任务失败且会话记录回滚失败", { cause: error }); }
      throw error;
    }
    this.desktopSessionValid = true;
    this.expertSession = false;
    this.activeExpert = undefined;
    this.activeSessionId = sessionId;
    this.recoverableSessionId = undefined;
    this.recoverableConversationId = undefined;
    if (this.activeDesktopConversationId) {
      // 首轮提交也可能断线，重试前必须能找回已核验的原生会话。
      this.sessionBindings.set(sessionId, { conversationId: this.activeDesktopConversationId });
      await this.persistKnownSessions();
    }
  }

  private async loadKnownSessions(directory: string): Promise<{ sessionIds: Set<string>; active?: { sessionId: string; conversationId: string; expert?: string | null }; bindings?: Record<string, { conversationId: string; expert?: string | null }> }> {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(directory, "known-sessions.json"), "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("记录根节点无效");
      const sessionIds = (parsed as { sessionIds?: unknown }).sessionIds;
      if (!Array.isArray(sessionIds) || sessionIds.some((sessionId) => typeof sessionId !== "string" || !sessionId.trim())) throw new Error("sessionIds 无效");
      const active = (parsed as { active?: { sessionId?: unknown; conversationId?: unknown; expert?: unknown } }).active;
      if (active !== undefined && (!active || typeof active.sessionId !== "string" || !sessionIds.includes(active.sessionId) || typeof active.conversationId !== "string" || !active.conversationId.trim() || (active.expert !== undefined && active.expert !== null && typeof active.expert !== "string"))) throw new Error("活动会话绑定无效");
      const activeBinding = active as { sessionId: string; conversationId: string; expert?: string | null } | undefined;
      const bindingsValue = (parsed as { bindings?: unknown }).bindings;
      if (bindingsValue !== undefined && (!bindingsValue || typeof bindingsValue !== "object" || Array.isArray(bindingsValue) || Object.entries(bindingsValue).some(([sessionId, binding]) => !sessionIds.includes(sessionId) || !binding || typeof binding !== "object" || typeof (binding as { conversationId?: unknown }).conversationId !== "string" || !(binding as { conversationId: string }).conversationId.trim() || ((binding as { expert?: unknown }).expert !== undefined && (binding as { expert?: unknown }).expert !== null && typeof (binding as { expert?: unknown }).expert !== "string")))) throw new Error("会话绑定列表无效");
      const bindings = (bindingsValue ?? {}) as Record<string, { conversationId: string; expert?: string | null }>;
      if (activeBinding && !bindings[activeBinding.sessionId]) bindings[activeBinding.sessionId] = { conversationId: activeBinding.conversationId, expert: activeBinding.expert };
      return { sessionIds: new Set(sessionIds as string[]), ...(activeBinding ? { active: activeBinding } : {}), bindings };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sessionIds: new Set() };
      if (error instanceof SyntaxError || error instanceof Error) throw new Error(`WorkBuddy 已知会话记录无效：${error.message}`);
      throw new Error("WorkBuddy 已知会话记录无效");
    }
  }

  private async persistKnownSessions(): Promise<void> {
    if (!this.sessionDataDir) return;
    const write = this.sessionWrites.catch(() => {}).then(async () => {
      await mkdir(this.sessionDataDir!, { recursive: true });
      const file = join(this.sessionDataDir!, "known-sessions.json");
      const active = this.desktopSessionValid && this.activeSessionId && this.activeDesktopConversationId ? { sessionId: this.activeSessionId, conversationId: this.activeDesktopConversationId, expert: this.activeExpert } : undefined;
      if (active) this.sessionBindings.set(active.sessionId, { conversationId: active.conversationId, expert: active.expert });
      await writeFile(`${file}.tmp`, `${JSON.stringify({ sessionIds: [...this.knownSessions].sort(), active, bindings: Object.fromEntries(this.sessionBindings) })}\n`, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    this.sessionWrites = write;
    await write;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.queue.then(work, work);
    this.queue = run.then(() => { this.pending--; }, () => { this.pending--; });
    return run;
  }

  private async connectOrStart(config: Readonly<Record<string, unknown>>, logger: PluginContext["logger"], port: number, dataDir?: string, preferredPort = port, connectOnly = false): Promise<void> {
    const executable = findExecutable(typeof config.executablePath === "string" ? config.executablePath : this.options.executablePath);
    let activePort = port;
    const launch = (file: string, args: string[], signal?: AbortSignal) => {
      const observe = (child: ManagedDesktopProcess) => {
        const events = child as ChildProcess;
        if (typeof events.once === "function") {
          events.once("spawn", () => logger.info("WorkBuddy 客户端进程已启动，等待 CDP", { pid: child.pid, executable: file, port: activePort }));
          events.once("error", error => logger.error("WorkBuddy 客户端进程启动失败", { pid: child.pid, executable: file, port: activePort, error: errorDetails(error) }));
          events.once("exit", (code, signal) => logger.warn("WorkBuddy 客户端进程已退出", { pid: child.pid, executable: file, port: activePort, code, signal }));
        } else logger.info("WorkBuddy 客户端已在交互会话启动，等待 CDP", { pid: child.pid, executable: file, port: activePort });
        this.registerDesktopProcess?.(child);
        return child;
      };
      const child = launchWorkbuddyDesktop(file, args, activePort, signal);
      return typeof (child as PromiseLike<ManagedDesktopProcess>)?.then === "function" ? (child as Promise<ManagedDesktopProcess>).then(observe) : observe(child as ManagedDesktopProcess);
    };
    const timeoutMs = typeof config.startupTimeoutMs === "number" ? config.startupTimeoutMs : 30_000;
    const connectOrLaunch = async (forceNewPort = false, requestSignal?: AbortSignal) => {
      const signal = requestSignal && this.startupSignal ? AbortSignal.any([requestSignal, this.startupSignal]) : requestSignal ?? this.startupSignal;
      signal?.throwIfAborted();
      let connectionAttempts = 0;
      try { await this.client!.connect(signal); }
      catch (first) {
        signal?.throwIfAborted();
        logger.warn("WorkBuddy CDP 初始连接失败，准备恢复桌面", { port: activePort, error: errorDetails(first) });
        if (config.autoStart === false || this.options.client) throw first;
        if (this.pendingAbilityTask || this.client?.pendingInteractionSessionId?.()) throw first;
        if (this.desktop?.createCdp && !isDesktopCdpUnavailable(first)) throw first;
        if (!executable) throw new AgentOperationError("DESKTOP_EXECUTABLE_NOT_FOUND", "启动桌面程序", new Error("未找到 WorkBuddy.exe，请配置 executablePath"));
        try {
          await recoverDesktopForPlugin(this.desktop, {
            executable, preferredPort: activePort, forceNewPort, ownedProcess: this.process,
            ...(this.desktop?.createCdp ? { preserveOtherInstances: true } : {}),
            args: port => [`--remote-debugging-port=${port}`],
            beforeLaunch: async port => {
              activePort = port;
              this.activeCdpPort = port;
              if (process.platform === "win32") (this.client as WorkbuddyCdpClient).setPort(port);
              if (dataDir) {
                await mkdir(dataDir, { recursive: true });
                const path = join(dataDir, "desktop-cdp.json");
                await writeFile(`${path}.tmp`, JSON.stringify({ preferredPort, port }), { mode: 0o600 });
                await rename(`${path}.tmp`, path);
              }
              logger.info(`使用 WorkBuddy 原有用户目录启动客户端，等待 CDP ${port}`);
            },
            connect: async () => {
              try { return await this.client!.connect(signal); }
              catch (error) {
                connectionAttempts++;
                if (connectionAttempts === 1) logger.warn("WorkBuddy CDP 连接尝试失败", { port: activePort, error: errorDetails(error) });
                throw error;
              }
            }, timeoutMs, launch,
            onProcess: child => { this.process = child; }, signal,
          });
        } catch (error) {
          logger.error("WorkBuddy 桌面恢复失败", { executable, port: activePort, connectionAttempts, error: errorDetails(error) });
          throw error;
        }
      }
      if (!this.desktop?.createCdp && process.platform === "win32" && config.autoStart !== false && executable && !this.options.client) await (this.desktop ?? { retain: retainDesktop }).retain(executable, activePort);
    };
    this.reconnect = async signal => {
      try { await this.client!.connect(signal); }
      catch (error) {
        // 页面或协议错误不得触碰桌面进程。
        if (this.desktop?.createCdp ? !isDesktopCdpUnavailable(error) : !errorHasCode(error, "ECONNREFUSED")) throw error;
        await connectOrLaunch(process.platform === "win32", signal);
      }
    };
    if (connectOnly) await this.client!.connect(this.startupSignal);
    else await connectOrLaunch();
  }
}

export default WorkbuddyPlugin;

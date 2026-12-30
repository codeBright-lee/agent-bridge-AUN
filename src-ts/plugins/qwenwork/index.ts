import { createTaskAbility, createTaskAliases } from "../agent-task-ability";
import { AgentTaskAbilities } from "../agent-task-abilities";
import { interactionResponseSchema, interactionSchema, isInteractionResponse } from "../../agent-interaction";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import { abortable, AgentOperationError } from "../../agent";
import type { ModelProviderRequest, PluginAbility, PluginAbilityInvocation, PluginDeactivateOptions } from "../../plugin";
import { OpenAIAdapter } from "./openai-adapter";
import { isQwenApiUnavailableReply, QwenCdpClient, type QwenClient } from "./cdp-client";
import { resolveRuntimePort } from "../../plugin";
import { findWindowsExecutable, terminateOwnedProcess, terminateWindowsDesktop, type ManagedDesktopProcess } from "../desktop-launch";
import { readQwenInstalledVersion } from "./installed-version";
import { isDesktopCdpUnavailable, recoverDesktopForPlugin, retainDesktop, startDesktopRecoveryWatch, type DesktopRuntime } from "../desktop-runtime";
import { QwenworkSessionHistoryProvider } from "./session-history";
import type { SessionHistoryProvider } from "../../session-history";
import { createQwenworkAbilities } from "./ability";
import { createQwenSkillOpenAbility } from "./ability/skill";
import type { DesktopLayoutsContext, DesktopLayoutAdapter, DesktopLayoutInspection, DesktopLayoutVersions } from "../../desktop-layouts/service";
import type { LayoutDiagnostic, LayoutIdentity, LayoutOperation, LayoutProfile } from "../../desktop-layouts/profile";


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
  version: "1.0.54",
  displayName: "千问办公",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process",
  capabilities: ["chat", "openai-compatible", "health", "model-provider", "desktop-layouts"],
  configSchema: "config.schema.json",
  defaults: { cdpPort: 9228, httpPort: 17893 },
};

export interface PluginLogger { info(message: string, fields?: Record<string, unknown>): void; warn?(message: string, fields?: Record<string, unknown>): void; error(message: string): void }
export interface PluginHttpRoute {
  method: string;
  path: string;
  handler: (req: unknown, res: unknown) => Promise<void> | void;
}
export interface PluginHttpRegistry { register(route: PluginHttpRoute): (() => void) | void }
export interface PluginContext {
  dataDir: string;
  signal?: AbortSignal;
  registerDesktopProcess?: import("../../plugin").PluginContext["registerDesktopProcess"];
  desktop?: DesktopRuntime;
  desktopStartup?: import("../../plugin").PluginContext["desktopStartup"];
  config: Readonly<Record<string, unknown>>;
  logger?: PluginLogger;
  http?: PluginHttpRegistry;
  callPlugin?: (id: string, request: AgentRequest) => Promise<AgentResponse>;
  pluginStatus?: (id: string) => string | undefined;
  runtime?: { ports?: Readonly<Record<string, number>> };
  desktopLayouts?: DesktopLayoutsContext;
  desktopCollaboration?: import("../../plugin").DesktopCollaborationPort;
}
export interface PluginHealth { status: "starting" | "ready" | "degraded" | "stopped" | "failed"; message?: string; details?: Record<string, unknown> }
export interface QwenworkPluginContract {
  readonly manifest: QwenworkManifest;
  activate(context: PluginContext): Promise<void>;
  deactivate(reason: "stop" | "reload" | "uninstall", options?: PluginDeactivateOptions): Promise<void>;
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

function validModelSessionId(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
}

/** 千问插件由后台守护，所有通道共用请求队列和恢复流程。 */
export class QwenworkPlugin implements QwenworkPluginContract {
  readonly manifest = qwenworkManifest;
  readonly desktopLayoutAdapter: DesktopLayoutAdapter = {
    operations: ["chat", "new-session", "resume-session", "attachment"],
    versions: signal => this.layoutVersionSnapshot(signal),
    inspect: signal => this.inspectLayout(signal),
    probe: (profile, operation, signal) => this.probeLayoutWhenIdle(profile, operation, signal),
  };
  private readonly taskAbilities = new AgentTaskAbilities({
    execute: (_context, action, work) => action === "recent" || action === "read" ? this.enqueue(work) : this.enqueueTask(work),
    scope: () => "persisted",
    recent: async limit => {
      this.taskClient();
      return this.sessionHistory!.listSessions({ limit });
    },
    read: async query => {
      this.taskClient();
      if (query.sessionId.startsWith("qwenwork-pending:")) throw new Error("千问临时空白任务尚无原生历史，请先发送首条消息");
      return this.sessionHistory!.readSession(query);
    },
    select: (sessionId, context) => this.selectTask(sessionId, context),
    run: (request, selectedId, context) => this.runTask(request, selectedId, context),
  }, ["image", "document"], false, true);
  private readonly interactionOwners = new Map<string, { providerAid: string; callerAid?: string; interactionId: string }>();
  get abilities(): PluginAbility[] {
    const client = this.client ?? this.injectedClient;
    const legacy = Boolean(this.relayTarget || client && (!client.complete || !client.createSession || !client.activateSession || !client.currentSessionId || !client.queryHistory));
    const task = legacy ? createTaskAbility(request => this.handle(request)) : undefined;
    return [...createQwenworkAbilities(() => this.health()), ...(task ? [task, ...this.taskAbilities.abilities.filter(ability => ability.definition.path.startsWith("agent/task/") && ability.definition.path !== task.definition.path), ...createTaskAliases(task)] : this.taskAbilities.abilities),
      createQwenSkillOpenAbility((route, signal) => this.enqueueTask(async () => {
        signal.throwIfAborted();
        if (this.stopped || this.relayTarget || !this.client?.openSkillRoute) throw new Error("千问当前传输不支持已保存技能导航");
        await this.ensureConnected(signal);
        await this.releaseStaleTask();
        if (this.pendingAbilityTask) throw new Error("千问空白任务已绑定远程任务，未执行技能导航");
        return this.client.openSkillRoute(route, signal);
      })), {
        definition: { path: "agent/session/interaction/respond", name: "回答原任务待确认问题", summary: "只回答原任务仍有效的问题与选项，支持用户自定义文字；过期或重复凭证不发送新任务。", contract_revision: "1",
          params_schema: interactionResponseSchema,
          result_schema: { ...this.taskAbilities.abilities[0]!.definition.result_schema, properties: { ...(this.taskAbilities.abilities[0]!.definition.result_schema.properties as object), interaction: interactionSchema } },
          effects: ["state.read", "state.write", "system.interact"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
        handler: async (value, context) => {
          if (!isInteractionResponse(value)) throw new Error("千问待确认响应参数无效");
          return this.enqueueTask(async () => {
            context.signal.throwIfAborted();
            const client = this.taskClient(), owner = this.interactionOwners.get(value.sessionId);
            if (!client.respondInteraction || client.pendingInteractionSessionId?.() !== value.sessionId || !owner
              || owner.providerAid !== context.providerAid || owner.callerAid !== context.callerAid || owner.interactionId !== value.interactionId) throw new Error("千问确认不属于原任务的认证调用者或已失效");
            this.interactionOwners.delete(value.sessionId);
            const response = await client.respondInteraction(value, value.sessionId, context.onMessage, context.signal);
            if (response.interaction) this.interactionOwners.set(value.sessionId, { providerAid: context.providerAid, callerAid: context.callerAid, interactionId: response.interaction.interactionId });
            const task = createTaskAbility(async () => response, false, true);
            return { ...await task.handler({ task: "原任务问题回答" }, context) as object, sessionId: value.sessionId };
          }, true);
        },
      }];
  }
  get modelProvider() {
    if (this.relayTarget || !this.client?.complete || !this.client.createSession || !this.client.activateSession) return undefined;
    return { complete: (request: ModelProviderRequest) => this.completeModelProvider(request) };
  }
  sessionHistory?: SessionHistoryProvider;
  get attachmentInput(): boolean { return Boolean(this.relayTarget || this.client?.attachmentInput); }
  sessionOperations: readonly string[] = [];
  private readonly injectedClient?: QwenClient;
  private client?: QwenClient;
  private adapter?: OpenAIAdapter;
  private readonly configuredCdpPort?: number;
  private preferredCdpPort?: number;
  private activeCdpPort?: number;
  private configuredHttpPort?: number;
  private relayTarget?: "dsh";
  private callPlugin?: PluginContext["callPlugin"];
  private collaborationConfigured = false;
  private pluginStatus?: PluginContext["pluginStatus"];
  private disposers: Array<() => void> = [];
  private requestQueue: Promise<unknown> = Promise.resolve();
  private state: PluginHealth["status"] = "stopped";
  private message = "";
  private readonly healthIntervalMs: number;
  private readonly restartDesktopHook?: () => Promise<void>;
  private healthTimer?: NodeJS.Timeout;
  private recoveryWatch?: ReturnType<typeof startDesktopRecoveryWatch>;
  private recovery?: Promise<void>;
  private context?: PluginContext;
  private desktopLayouts?: DesktopLayoutsContext;
  private activeLayout?: LayoutProfile;
  private selectedLayout?: { identity: LayoutIdentity; hash: string; operation: LayoutOperation };
  private runningLayoutIdentity?: LayoutIdentity;
  private checking = false;
  private failures = 0;
  private lastHeartbeatAttempt?: string;
  private lastHeartbeat?: string;
  private restarts = 0;
  private busy = false;
  private taskCount = 0;
  private stopped = true;
  private readonly modelSessions = new Map<string, string>();
  private ownedProcess?: ManagedDesktopProcess;
  private modelSessionsPath?: string;
  private pendingAbilityTask?: { sessionId: string; token: string };

  constructor(options: QwenworkPluginOptions = {}) {
    this.injectedClient = options.client;
    this.configuredCdpPort = options.cdpPort;
    this.configuredHttpPort = options.httpPort;
    this.healthIntervalMs = options.healthIntervalMs ?? 30_000;
    this.restartDesktopHook = options.restartDesktop;
  }

  private layoutIdentity(version: unknown, config: Readonly<Record<string, unknown>>): LayoutIdentity | undefined {
    if (typeof version !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(version)) return undefined;
    const platform = config.desktopPlatform === "win32" || config.desktopPlatform === "linux" || config.desktopPlatform === "darwin"
      ? config.desktopPlatform : process.platform === "win32" || process.platform === "linux" || process.platform === "darwin" ? process.platform : "win32";
    const channel = typeof config.desktopChannel === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(config.desktopChannel) ? config.desktopChannel : "stable";
    const language = typeof config.language === "string" && /^[A-Za-z0-9-]{1,32}$/.test(config.language) ? config.language : "zh-CN";
    return { pluginId: "qwenwork", desktopVersion: version, platform, channel, language };
  }

  private async layoutVersions(signal?: AbortSignal): Promise<DesktopLayoutVersions> {
    signal?.throwIfAborted();
    const config = this.context?.config ?? {};
    const installed = this.layoutIdentity(config.desktopVersion, config);
    const running = this.client?.desktopIdentity ? await this.client.desktopIdentity(
      typeof config.desktopChannel === "string" ? config.desktopChannel : "stable",
      typeof config.language === "string" ? config.language : "zh-CN",
    ) : undefined;
    signal?.throwIfAborted();
    this.runningLayoutIdentity = running;
    return { ...(installed ? { installed } : {}), ...(running ? { running } : {}) };
  }

  /** 定时扫描只读安装配置和最近一次业务调用探测到的版本，不轮询 CDP 页面。 */
  private async layoutVersionSnapshot(signal?: AbortSignal): Promise<DesktopLayoutVersions> {
    signal?.throwIfAborted();
    const config = this.context?.config ?? {};
    let version = config.desktopVersion;
    if (process.platform === "win32" && !this.relayTarget) {
      const executable = await findWindowsExecutable("QwenWorkCN.exe", typeof config.executablePath === "string" ? config.executablePath : undefined);
      if (executable) version = await readQwenInstalledVersion(executable);
    }
    signal?.throwIfAborted();
    const installed = this.layoutIdentity(version, config);
    return { ...(installed ? { installed } : {}), ...(this.runningLayoutIdentity ? { running: this.runningLayoutIdentity } : {}) };
  }

  private async inspectLayout(signal?: AbortSignal): Promise<DesktopLayoutInspection> {
    signal?.throwIfAborted();
    if (this.relayTarget || !this.client || !this.client.connected()) return { state: "disconnected" };
    if (this.busy || this.recovery) return { state: "busy" };
    return this.enqueueTask(async () => {
      signal?.throwIfAborted();
      if (this.recovery) return { state: "busy" };
      if (this.relayTarget || !this.client || !this.client.connected()) return { state: "disconnected" };
      const versions = await this.layoutVersions(signal);
      const identity = versions.running;
      if (!identity) return { state: "disconnected" };
      const controls = await this.client.captureLayout?.(signal);
      signal?.throwIfAborted();
      return { state: "idle", identity, controls: controls ?? {} };
    });
  }

  private async probeLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal) {
    if (!this.client?.probeLayout) return { ok: false, reason: "当前千问客户端不支持布局探测", controls: {} };
    signal?.throwIfAborted();
    return this.client.probeLayout(profile, operation, signal);
  }

  /** 宿主探测只在千问业务队列空闲时取得同一把任务锁。 */
  private async probeLayoutWhenIdle(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.busy || this.recovery) return { ok: false, reason: "千问当前忙，暂不探测布局", controls: {} };
    if (!this.client?.connected()) return { ok: false, reason: "千问 CDP 未连接", controls: {} };
    return this.enqueueTask(async () => {
      signal?.throwIfAborted();
      if (this.recovery) return { ok: false, reason: "千问正在恢复，暂不探测布局", controls: {} };
      return this.probeLayout(profile, operation, signal);
    });
  }

  private async reportLayout(diagnostic: LayoutDiagnostic, signal?: AbortSignal): Promise<void> {
    if (!this.desktopLayouts) return;
    try { await this.desktopLayouts.report(diagnostic, signal); } catch (error) { this.context?.logger?.error(`千问布局诊断保存失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  private async prepareLayout(operation: LayoutOperation, signal?: AbortSignal): Promise<void> {
    this.selectedLayout = undefined;
    const client = this.client;
    if (!this.desktopLayouts || this.relayTarget || !client) return;
    if (await this.desktopLayouts.enabled?.() === false) { this.activeLayout = undefined; client.setLayoutProfile?.(undefined); return; }
    signal?.throwIfAborted();
    const versions = await this.layoutVersions(signal);
    const identity = versions.running;
    if (!identity) {
      client.setLayoutProfile?.(undefined);
      if (typeof this.context?.config.desktopVersion !== "string" && !client.desktopIdentity) return;
      await this.reportLayout({ identity: { pluginId: "qwenwork", desktopVersion: "unknown", platform: "win32", channel: "stable", language: "zh-CN" }, kind: "version-unknown", profileHashes: [], missingControls: [], errorCode: "LAYOUT_VERSION_UNKNOWN" }, signal);
      throw new AgentOperationError("QWEN_LAYOUT_VERSION_UNKNOWN", "读取千问桌面版本", new Error("无法确认千问桌面版本，未使用未知布局"));
    }
    const resolved = await this.desktopLayouts.resolve(identity, signal);
    if (resolved.status === "disabled") { this.activeLayout = undefined; client.setLayoutProfile?.(undefined); return; }
    if (!resolved.candidates.length) {
      client.setLayoutProfile?.(undefined);
      const errorCode = resolved.errorCode ?? (resolved.status === "retry-wait" || resolved.status === "sync-pending" ? "LAYOUT_SYNC_PENDING" : "LAYOUT_NOT_FOUND");
      await this.reportLayout({ identity, kind: resolved.guidance === "adaptation-pending" ? "adaptation-needed" : "version-unknown", profileHashes: [], missingControls: [], errorCode }, signal);
      const reason = errorCode === "LAYOUT_PLUGIN_UPGRADE_REQUIRED" ? "请升级千问 npm 插件，当前插件不满足布局最低运行版本"
        : resolved.guidance === "upgrade-required" ? `请升级千问桌面程序，建议版本：${resolved.latestVerifiedVersion ?? "最新已验证版本"}`
        : resolved.guidance === "adaptation-pending" ? "千问桌面为待适配新版，已登记布局适配诊断" : `千问布局同步尚未完成：${errorCode}`;
      throw new AgentOperationError(`QWEN_${errorCode}`, "同步千问桌面布局", new Error(reason));
    }
    const failures: Array<{ hash: string; missing: string[]; reason: string }> = [];
    for (const candidate of resolved.candidates) {
      signal?.throwIfAborted();
      // prepareLayout 只从已持有任务锁的业务调用进入；探测与提交共用该互斥范围。
      const probe = await this.probeLayout(candidate.profile, operation, signal);
      if (probe.ok) {
        this.activeLayout = candidate.profile;
        this.selectedLayout = { identity, hash: candidate.sha256, operation };
        client.setLayoutProfile?.(candidate.profile);
        if (resolved.newVersion) await this.reportLayout({ identity, kind: "compatible-new-version", latestVerifiedVersion: resolved.latestVerifiedVersion, profileHashes: [candidate.sha256], missingControls: [], errorCode: "LAYOUT_COMPATIBLE_NEW_VERSION" }, signal);
        return;
      }
      failures.push({ hash: candidate.sha256, missing: Object.entries(probe.controls).filter(([, value]) => value.matches !== 1 || !value.visible || value.blocked).map(([name]) => name), reason: probe.reason });
    }
    client.setLayoutProfile?.(undefined);
    const exact = resolved.candidates.some(candidate => candidate.source !== "builtin" && candidate.entry.identity.desktopVersion === identity.desktopVersion);
    const missingControls = [...new Set(failures.flatMap(item => item.missing))].slice(0, 32);
    await this.reportLayout({ identity, kind: exact ? "known-version-regression" : resolved.newVersion ? "adaptation-needed" : "version-unknown", latestVerifiedVersion: resolved.latestVerifiedVersion, profileHashes: failures.map(item => item.hash).slice(0, 3), missingControls, errorCode: "LAYOUT_PROBE_FAILED" }, signal);
    throw new AgentOperationError("QWEN_LAYOUT_PROBE_FAILED", "检查千问桌面布局兼容性", new Error(resolved.guidance === "upgrade-required" ? `当前千问桌面版本布局不兼容，请升级桌面程序至 ${resolved.latestVerifiedVersion ?? "最新已验证版本"}` : failures.map(item => item.reason).join("；") || "布局控件未通过只读检查"));
  }

  private async verifySelectedLayout(operation: LayoutOperation, signal?: AbortSignal): Promise<void> {
    if (!this.selectedLayout || !this.activeLayout) return;
    const probe = await this.probeLayout(this.activeLayout, operation, signal);
    if (!probe.ok) throw new AgentOperationError("QWEN_LAYOUT_PROBE_FAILED", "复核切换后的千问布局", new Error(probe.reason));
  }

  private async recordSelectedLayout(): Promise<void> {
    if (this.selectedLayout) await this.desktopLayouts?.applied?.(this.selectedLayout.identity, this.selectedLayout.hash, this.selectedLayout.operation);
  }

  async activate(context: PluginContext): Promise<void> {
    if (this.state === "ready") return;
    this.taskAbilities.reset();
    this.pendingAbilityTask = undefined;
    this.state = "starting";
    this.stopped = false;
    this.lastHeartbeatAttempt = undefined;
    this.lastHeartbeat = undefined;
    this.context = context;
    this.desktopLayouts = context.desktopLayouts;
    this.activeLayout = undefined;
    this.runningLayoutIdentity = undefined;
    try {
      this.modelSessions.clear();
      this.modelSessionsPath = typeof context.dataDir === "string" && context.dataDir ? join(context.dataDir, "model-provider-sessions.json") : undefined;
      try {
        if (!this.modelSessionsPath) throw Object.assign(new Error("无持久化目录"), { code: "ENOENT" });
        const saved = JSON.parse(await readFile(this.modelSessionsPath, "utf8"));
        if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.entries(saved).some(([key, value]) => !validModelSessionId(key) || !validModelSessionId(value))) throw new Error("千问个人助理模型会话记录无效");
        for (const [key, value] of Object.entries(saved)) this.modelSessions.set(key, value as string);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const config = context.config;
      const relayTarget = config.relayTarget;
      if (relayTarget !== undefined && relayTarget !== "dsh") throw new Error("无效的中继目标，仅支持 dsh");
      if (relayTarget === "dsh" && !context.callPlugin) throw new Error("中继目标 dsh 不可调用");
      this.relayTarget = relayTarget === "dsh" ? relayTarget : undefined;
      this.callPlugin = context.callPlugin;
      this.collaborationConfigured = Boolean(context.desktopCollaboration);
      this.pluginStatus = context.pluginStatus;
      let startupError = "";
      this.activeCdpPort = this.preferredCdpPort = resolveRuntimePort(config, context.runtime, "qwenwork", "QWEN_CDP_PORT", this.configuredCdpPort ?? qwenworkManifest.defaults.cdpPort);
      if (context.dataDir && !this.injectedClient) {
        try {
          const saved = JSON.parse(await readFile(join(context.dataDir, "desktop-cdp.json"), "utf8"));
          if (saved?.preferredPort === this.preferredCdpPort && Number.isInteger(saved.port) && saved.port > 0 && saved.port <= 65535) this.activeCdpPort = saved.port;
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") context.logger?.error("千问已保存端口读取失败，使用配置端口"); }
      }
      this.sessionHistory = new QwenworkSessionHistoryProvider({
        scope: `qwenwork:cdp:${this.preferredCdpPort}`,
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
          createCdp: context.desktop?.createCdp,
          windowsExecutable: () => findWindowsExecutable("QwenWorkCN.exe", typeof config.executablePath === "string" ? config.executablePath : undefined),
          subChatId: typeof config.subChatId === "string" ? config.subChatId : undefined,
          chatId: typeof config.chatId === "string" ? config.chatId : undefined,
          workspace: typeof config.workspace === "string" ? config.workspace : undefined,
        });
        this.client = client;
        if (context.desktopCollaboration) await client.configureCollaboration?.(context.desktopCollaboration);
        client.setLayoutProfile?.(undefined);
        try { await client.connect(context.signal); }
        catch (first) {
          if (context.desktopStartup === "connect-only") {
            startupError = "千问办公当前离线，收到任务后按需连接或启动桌面";
          } else {
            if (!this.canStartDesktop() || context.desktop?.createCdp && !isDesktopCdpUnavailable(first)) throw first;
            try { await this.startDesktop(client); }
            catch (error) {
              if (!(error instanceof AgentOperationError) || error.code !== "QWEN_CDP_START_FAILED") throw error;
              // 保留插件实例，让后续消息仍可按需启动。
              startupError = `千问办公启动未就绪，等待收到消息后重试：${error.message}`;
              client.close();
              context.logger?.error(startupError);
            }
          }
        }
        if (!context.desktop?.createCdp && !startupError && context.desktopStartup !== "connect-only" && config.autoStart !== false && !this.injectedClient && process.platform === "win32") {
          const executable = await findWindowsExecutable("QwenWorkCN.exe", typeof config.executablePath === "string" ? config.executablePath : undefined);
          if (executable) await (context.desktop ?? { retain: retainDesktop }).retain(executable, this.activeCdpPort!);
        }
      }
      this.adapter = new OpenAIAdapter((prompt, signal, _context, onMessage) => this.enqueueTask(() => this.complete(prompt, asNumber(config.timeoutMs, 240_000), signal, onMessage)), {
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
      this.state = startupError ? "degraded" : "ready";
      this.message = startupError;
      this.startHealthWatch();
      this.recoveryWatch = startDesktopRecoveryWatch({
        eligible: () => process.platform === "win32" && !this.injectedClient && !this.relayTarget && !this.stopped && !this.busy && !this.recovery && !this.pendingAbilityTask && !!this.client && !this.client.pendingInteractionSessionId?.(),
        probe: async () => {
          if (!this.client?.connected()) throw new Error("千问 CDP 未连接");
          try { await this.client.healthCheck?.(); }
          catch (error) { this.client.close(); throw error; }
        },
        enqueue: work => this.enqueue(work),
        onError: error => { this.context?.logger?.error(`千问桌面只读健康检查失败：${error instanceof Error ? error.message : String(error)}；等待下一次用户请求恢复`); },
        onCheck: health => context.logger?.info("桌面 CDP 探活", { ...health, port: this.activeCdpPort }),
        intervalMs: this.healthIntervalMs,
      });
    } catch (error) {
      this.state = "failed";
      this.message = error instanceof Error ? error.message : String(error);
      context.logger?.error(this.message);
      await this.cleanup();
      throw error;
    }
  }

  async deactivate(reason: "stop" | "reload" | "uninstall", options?: PluginDeactivateOptions): Promise<void> {
    this.stopped = true;
    await this.recoveryWatch?.stop();
    this.recoveryWatch = undefined;
    const reloadDesktop = !options?.preserveDesktop && reason === "reload" && Boolean(this.client) && !this.relayTarget;
    if (reason !== "reload" && !options?.preserveDesktop) {
      await terminateOwnedProcess(this.ownedProcess);
      this.ownedProcess = undefined;
    }
    await this.cleanup(Boolean(options?.preserveDesktop));
    if (reloadDesktop) {
      if (this.restartDesktopHook) await this.restartDesktopHook();
      else if (!this.injectedClient && process.platform === "win32") await this.restartDesktopProcess();
    }
    this.state = "stopped";
    this.stopped = true;
  }

  async health(): Promise<PluginHealth> {
    const details = { cdpPort: this.activeCdpPort ?? qwenworkManifest.defaults.cdpPort, httpPort: this.configuredHttpPort ?? qwenworkManifest.defaults.httpPort, lastHeartbeat: this.lastHeartbeat, restarts: this.restarts, recovering: Boolean(this.recovery), ...(this.recoveryWatch ? { cdpHealth: { ...this.recoveryWatch.health } } : {}) };
    if (this.state === "ready" && this.relayTarget && this.pluginStatus?.(this.relayTarget) !== "ready") return { status: "degraded", message: "DSH 中继目标未就绪", details: { ...details, relayTarget: this.relayTarget } };
    if (this.state === "ready" && this.client && !this.client.connected()) return { status: "degraded", message: "千问 CDP 已断开", details };
    return { status: this.state, ...(this.message ? { message: this.message } : {}), details };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (this.state === "stopped" || (!this.relayTarget && !this.client)) throw new Error("qwenwork 插件未就绪");
    return this.enqueueTask(() => this.completeRequest(request));
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error(`千问办公不支持会话操作：${String(request.operation)}`);
    const sessionId = request.sessionId?.trim();
    if (!sessionId) throw new Error("千问办公新会话缺少 sessionId");
    if (this.busy || this.recovery) throw new Error("千问办公当前忙，无法创建新会话");
    if (!this.client?.createSession) throw new Error("千问办公当前传输不支持新建会话");
    return this.enqueueTask(async () => {
      await this.ensureConnected(request.signal);
      await this.prepareLayout("new-session", request.signal);
      await this.releaseStaleTask();
      if (this.pendingAbilityTask) throw new Error("千问当前空白任务已绑定远程任务，请先完成首条消息");
      await this.client!.createSession!(request.name);
      await this.verifySelectedLayout("chat");
      await this.recordSelectedLayout();
      return { text: "千问办公已创建新会话", sessionId };
    });
  }

  private async complete(prompt: string, timeoutMs: number, signal?: AbortSignal, onMessage?: AgentRequest["onMessage"]): Promise<string> {
    if (this.relayTarget) {
      const response = await this.callPlugin!(this.relayTarget, { task: prompt, timeoutMs });
      return response.text;
    }
    if (!this.client) throw new Error("qwenwork 插件未就绪");
    if (this.pendingAbilityTask) {
      await this.ensureConnected(signal);
      await this.releaseStaleTask();
      if (this.pendingAbilityTask) throw new Error("千问当前空白任务已绑定远程任务，未接管该页面");
    }
    try {
      await this.ensureConnected(signal);
      await this.prepareLayout("chat", signal);
      const reply = this.client.complete ? (await this.client.complete(prompt, timeoutMs, signal, undefined, undefined, onMessage)).text : await this.client.direct(prompt, timeoutMs, signal);
      if (isQwenApiUnavailableReply(reply)) throw new AgentOperationError("QWEN_REMOTE_ERROR", "等待千问办公回复", new Error("千问生成接口不可用；桌面未提供具体服务端错误码，CDP 仍连接，未重启或重新提交任务"));
      this.failures = 0;
      this.state = "ready";
      this.message = "";
      await this.recordSelectedLayout();
      return reply;
    } catch (error) {
      if (!this.stopped && !signal?.aborted) {
        this.message = error instanceof Error ? error.message : String(error);
        this.failures = this.client.connected() ? 0 : 2;
        this.state = "degraded";
      }
      throw error;
    }
  }

  private async completeRequest(request: AgentRequest, modelRequest = false, taskAbility = false, blankTaskToken?: string, expectedSessionId?: string): Promise<AgentResponse> {
    request.signal?.throwIfAborted();
    if (request.aunExecution?.chain && (this.relayTarget || !this.collaborationConfigured || !this.client?.configureCollaboration)) {
      throw new Error("千问当前没有可核验的原生协作会话，未发送入站任务");
    }
    if (this.relayTarget) {
      const { aunExecution: _execution, ...forwarded } = request;
      return this.callPlugin!(this.relayTarget, forwarded);
    }
    if (!this.client) throw new Error("qwenwork 插件未就绪");
    if (!taskAbility && this.pendingAbilityTask) {
      if (!modelRequest) await this.ensureConnected(request.signal);
      await this.releaseStaleTask();
      if (this.pendingAbilityTask) throw new Error("千问当前空白任务已绑定远程任务，未接管该页面");
    }
    try {
      if (modelRequest && !this.client.connected()) throw new Error("千问 CDP 已断开，模型请求不会启动或重启桌面");
      if (!modelRequest) await this.ensureTaskConnection(request.signal, request.aunExecution?.requestId);
      await this.prepareLayout(request.newSession ? "new-session" : request.attachments?.length ? "attachment" : "chat", request.signal);
      if (request.newSession) {
        if (!this.client.createSession) throw new Error("千问当前传输不支持隔离任务会话");
        if (request.aunExecution?.chain) {
          if (!this.client.createCollaborationSession) throw new Error("千问当前传输不支持可信协作原生新会话");
          await this.client.createCollaborationSession(request.aunExecution, request.signal);
        } else await this.client.createSession();
        await this.verifySelectedLayout(request.attachments?.length ? "attachment" : "chat", request.signal);
      }
      request.signal?.throwIfAborted();
      if (request.attachments?.length && (!this.client.attachmentInput || !this.client.complete)) throw new Error("千问当前客户端不支持附件输入");
      const timeoutMs = request.timeoutMs ?? asNumber(this.context?.config.timeoutMs, 240_000);
      const response = this.client.complete
        ? await this.client.complete(request.task, timeoutMs, request.signal, undefined, request.attachments, request.onMessage, modelRequest || taskAbility, blankTaskToken, expectedSessionId, request.aunExecution, request.interactionMode)
        : { text: await this.complete(request.task, timeoutMs, request.signal) };
      if (isQwenApiUnavailableReply(response.text)) throw new AgentOperationError("QWEN_REMOTE_ERROR", "等待千问办公回复", new Error("千问生成接口不可用；桌面未提供具体服务端错误码，CDP 仍连接，未重启或重新提交任务"));
      this.failures = 0;
      this.state = "ready";
      this.message = "";
      await this.recordSelectedLayout();
      return response;
    } catch (error) {
      if (!this.stopped && !request.signal?.aborted && !modelRequest) {
        this.message = error instanceof Error ? error.message : String(error);
        this.failures = this.client.connected() ? 0 : 2;
        this.state = "degraded";
      }
      throw error;
    }
  }

  private taskClient(): QwenClient {
    if (this.relayTarget) throw new Error("千问办公中继模式不支持本地原生任务管理");
    const client = this.client;
    if (!client?.complete || !client.createSession || !client.activateSession || !client.currentSessionId || !client.queryHistory) throw new Error("千问 CLI 或当前客户端不支持原生任务管理");
    if (this.stopped || !client.connected()) throw new Error("千问办公当前未连接，暂不管理原生任务");
    return client;
  }

  private async taskEntry(client: QwenClient, sessionId: string): Promise<{ sessionId: string; title: string }> {
    const value = await client.queryHistory!("chats.get", { id: sessionId });
    const entry = value && typeof value === "object" && !Array.isArray(value) ? value as { id?: unknown; name?: unknown } : undefined;
    if (entry?.id !== sessionId) throw new Error("千问目标任务不存在或已不可读取，未新建任务");
    return { sessionId, title: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "未命名会话" };
  }

  private async releaseStaleTask(): Promise<void> {
    const pending = this.pendingAbilityTask;
    const client = this.client;
    if (pending && client?.connected() && (await client.currentSessionId?.() !== undefined || await client.blankTaskToken?.() !== pending.token)) this.pendingAbilityTask = undefined;
  }

  private async selectTask(sessionId: string | undefined, context: PluginAbilityInvocation): Promise<{ sessionId: string; title: string }> {
    if (!this.relayTarget && this.client) await this.ensureConnected(context.signal);
    const client = this.taskClient();
    await this.prepareLayout(sessionId !== undefined ? "resume-session" : "new-session", context.signal);
    await this.releaseStaleTask();
    if (this.pendingAbilityTask) throw new Error("千问当前空白任务已绑定，请先完成该任务首条消息");
    context.signal.throwIfAborted();
    if (sessionId !== undefined) {
      const entry = await this.taskEntry(client, sessionId);
      context.signal.throwIfAborted();
      await client.activateSession!(sessionId);
      context.signal.throwIfAborted();
      if (await client.currentSessionId!() !== sessionId) throw new Error("千问切换后任务身份校验失败，选择未保存");
      await this.verifySelectedLayout("chat", context.signal);
      await this.recordSelectedLayout();
      return entry;
    }
    const before = await client.currentSessionId!();
    if (context.aunExecution?.chain) {
      if (!client.createCollaborationSession) throw new Error("千问当前传输不支持可信协作原生新会话");
      const nativeId = await client.createCollaborationSession(context.aunExecution, context.signal);
      if (!validModelSessionId(nativeId) || nativeId === before || await client.currentSessionId!() !== nativeId) throw new Error("千问协作新任务原生身份校验失败，未发送消息");
      await this.verifySelectedLayout("chat", context.signal);
      await this.recordSelectedLayout();
      return { sessionId: nativeId, title: "千问协作任务" };
    }
    await client.createSession!(undefined, true, true);
    await this.verifySelectedLayout("chat", context.signal);
    context.signal.throwIfAborted();
    const nativeId = await client.currentSessionId!();
    if (validModelSessionId(nativeId)) {
      if (nativeId === before) throw new Error("千问新任务身份未变化，拒绝复用旧任务");
      await this.recordSelectedLayout();
      return { sessionId: nativeId, title: "千问新任务" };
    }
    const token = await client.blankTaskToken?.();
    if (!token) throw new Error("千问无法校验新建空白页绑定，未发送消息");
    context.signal.throwIfAborted();
    const handle = `qwenwork-pending:${randomUUID()}`;
    this.pendingAbilityTask = { sessionId: handle, token };
    await this.recordSelectedLayout();
    return { sessionId: handle, title: "千问临时空白任务（尚未分配原生 ID）" };
  }

  private async runTask(request: AgentRequest, selectedId: string | undefined, context: PluginAbilityInvocation): Promise<AgentResponse & { sessionId: string }> {
    const independent = !selectedId;
    await this.ensureTaskConnection(context.signal, context.aunExecution?.requestId);
    if (!selectedId) selectedId = (await this.selectTask(undefined, context)).sessionId;
    const pending = this.pendingAbilityTask;
    try {
      const client = this.taskClient();
      const isBlank = pending?.sessionId === selectedId;
      if (isBlank) {
        await this.releaseStaleTask();
        if (this.pendingAbilityTask !== pending) throw new Error("千问空白任务绑定已失效，未发送消息");
      } else {
        if (selectedId.startsWith("qwenwork-pending:")) throw new Error("千问空白任务绑定已失效，未发送消息");
        if (pending) throw new Error("千问当前空白任务已绑定其他任务，未发送消息");
        await this.taskEntry(client, selectedId);
        context.signal.throwIfAborted();
        await client.activateSession!(selectedId);
        if (await client.currentSessionId!() !== selectedId) throw new Error("千问发送前任务身份校验失败，未发送消息");
      }
      context.signal.throwIfAborted();
      const response = await this.completeRequest({ ...request, aunExecution: context.aunExecution ?? request.aunExecution, newSession: false }, false, true, isBlank ? pending.token : undefined, isBlank ? undefined : selectedId);
      const nativeId = await client.currentSessionId!();
      if (!validModelSessionId(nativeId) || !isBlank && nativeId !== selectedId || response.sessionId && response.sessionId !== nativeId) throw new Error("千问回复后任务身份变化，未接受其他任务结果");
      if (isBlank) this.pendingAbilityTask = undefined;
      if (response.interaction && request.interactionMode === "task-bound") this.interactionOwners.set(nativeId, { providerAid: context.providerAid, callerAid: context.callerAid, interactionId: response.interaction.interactionId });
      return { ...response, sessionId: nativeId };
    } finally {
      if (independent && this.pendingAbilityTask === pending) this.pendingAbilityTask = undefined;
    }
  }

  private async completeModelProvider(request: ModelProviderRequest): Promise<{ text: string }> {
    let stage = "千问办公模型排队（queue）";
    try {
      request.signal.throwIfAborted();
      const run = this.enqueueTask(async () => {
        request.signal.throwIfAborted();
        const client = this.client;
        if (this.pendingAbilityTask && client?.connected()) await this.releaseStaleTask();
        if (this.pendingAbilityTask) throw new Error("千问当前空白任务已绑定远程任务，模型请求未接管该页面");
        stage = "连接千问办公模型（connect）";
        if (this.state !== "ready" || !client?.connected() || !client.createSession || !client.activateSession || !client.complete) throw new Error("千问办公未连接或不支持隔离模型会话，模型请求不会启动或重启桌面");
        const previousSessionId = await client.currentSessionId?.();
        try {
          stage = "准备千问办公模型会话（submit）";
          const desktopSessionId = this.modelSessions.get(request.sessionId);
          if (desktopSessionId) await client.activateSession(desktopSessionId);
          else await client.createSession(undefined, true, true);
          request.signal.throwIfAborted();
          stage = "等待千问办公模型生成（generate）";
          const response = await this.completeRequest({ task: request.prompt, sessionId: request.sessionId, timeoutMs: request.timeoutMs, signal: request.signal }, true);
          const actualSessionId = response.sessionId ?? await client.currentSessionId?.();
          if (!validModelSessionId(actualSessionId)) throw new Error("千问未返回可恢复的个人助理模型会话标识");
          if (actualSessionId !== desktopSessionId) {
            this.modelSessions.set(request.sessionId, actualSessionId);
            const path = this.modelSessionsPath;
            if (path) {
              await mkdir(this.context!.dataDir ?? ".", { recursive: true });
              await writeFile(`${path}.tmp`, JSON.stringify(Object.fromEntries(this.modelSessions)), { mode: 0o600 });
              await rename(`${path}.tmp`, path);
            }
          }
          return { text: response.text };
        } finally {
          if (client.connected()) {
            if (previousSessionId) await client.activateSession(previousSessionId);
            else await client.createSession(undefined, false, true);
          }
        }
      });
      return await abortable(run, request.signal);
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError("QWEN_MODEL_FAILED", stage, error);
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

  private async cleanup(preserveDesktop = false): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    this.state = "stopped";
    this.stopped = true;
    await this.requestQueue;
    this.taskAbilities.reset();
    this.interactionOwners.clear();
    this.pendingAbilityTask = undefined;
    if (this.recovery) await this.recovery;
    for (const dispose of this.disposers.splice(0)) dispose();
    await this.adapter?.close();
    this.adapter = undefined;
    this.client?.setLayoutProfile?.(undefined);
    await this.client?.stopCollaboration?.().catch(() => undefined);
    this.client?.close();
    this.client = undefined;
    if (!preserveDesktop && this.ownedProcess) await terminateOwnedProcess(this.ownedProcess);
    this.ownedProcess = undefined;
    this.relayTarget = undefined;
    this.callPlugin = undefined;
    this.collaborationConfigured = false;
    this.pluginStatus = undefined;
    this.desktopLayouts = undefined;
    this.activeLayout = undefined;
    this.runningLayoutIdentity = undefined;
  }

  private async restartDesktopProcess(configuredExecutable?: string): Promise<void> {
    const config = this.context?.config;
    const executable = configuredExecutable ?? await findWindowsExecutable("QwenWorkCN.exe", typeof config?.executablePath === "string" ? config.executablePath : undefined);
    if (!executable) throw new AgentOperationError("DESKTOP_EXECUTABLE_NOT_FOUND", "启动桌面程序", new Error("未找到 QwenWorkCN.exe，请配置 executablePath"));
    await terminateWindowsDesktop(executable);
    this.context?.logger?.info("千问办公重载前已清理旧进程，将以 CDP 模式启动", { executable });
  }

  private startHealthWatch(): void {
    if (this.relayTarget || !this.client || this.healthTimer) return;
    this.healthTimer = setInterval(() => { void this.checkHealth(); }, this.healthIntervalMs);
    this.healthTimer.unref();
  }

  private async checkHealth(): Promise<void> {
    if (this.checking || this.busy || this.recovery || this.state === "stopped" || !this.client) return;
    this.checking = true;
    await this.enqueue(async () => {
      try {
        if (!this.client?.connected()) {
          this.state = "degraded";
          this.message = this.message || "千问 CDP 已断开，收到消息后将按需连接或启动桌面";
          return;
        }
        await this.client.healthCheck?.();
        if (this.state !== "stopped") { this.state = "ready"; this.message = ""; }
      } catch (error) {
        this.client?.close();
        this.state = "degraded";
        this.message = error instanceof Error ? error.message : String(error);
        this.context?.logger?.error(`千问 CDP 只读健康检查失败，等待下一次用户请求恢复：${this.message}`);
      } finally { this.checking = false; }
    });
  }

  private async recover(): Promise<void> {
    if (this.stopped || this.busy) return;
    try { await this.reconnect(); }
    catch { /* 失败已记录，留待下次请求重试。 */ }
  }

  private async ensureTaskConnection(signal?: AbortSignal, requestId?: string): Promise<void> {
    if (!requestId) return this.ensureConnected(signal);
    const startedAt = Date.now(), trace = { traceId: requestId, requestId, agentPlugin: "qwenwork", stage: "检查 CDP" };
    this.context?.logger?.info("千问开始检查任务 CDP", trace);
    try { await this.ensureConnected(signal); }
    catch (error) {
      this.context?.logger?.warn?.("千问任务 CDP 检查失败", { ...trace, durationMs: Date.now() - startedAt, aborted: signal?.aborted === true });
      throw error;
    }
    this.context?.logger?.info("千问任务 CDP 可用", { ...trace, durationMs: Date.now() - startedAt });
  }

  private async ensureConnected(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.stopped || !this.client) throw new Error("qwenwork 插件未就绪");
    await this.reconnect(false, signal);
    signal?.throwIfAborted();
    if (this.stopped) throw new Error("qwenwork 插件未就绪");
  }

  private async reconnect(automatic = false, signal?: AbortSignal): Promise<void> {
    if (this.recovery) return this.recovery;
    if (this.stopped) return;
    const client = this.client;
    if (!client || client.connected()) return;
    this.recovery = (async () => {
      this.state = "starting";
      this.context?.logger?.info("千问 CDP 自动重连开始", { reason: this.message });
      client.close();
      try { await client.connect(signal); }
      catch (first) {
        if (this.stopped) { client.close(); return; }
        signal?.throwIfAborted();
        if ((automatic || this.context?.desktop?.createCdp) && !isDesktopCdpUnavailable(first)) throw first;
        if (this.pendingAbilityTask || client.pendingInteractionSessionId?.()) throw first;
        if (!this.canStartDesktop()) throw first;
        this.context?.logger?.info("千问 CDP 重连失败，准备重启桌面", { error: first instanceof Error ? first.message : String(first) });
        try { await this.startDesktop(client, signal); }
        catch (restartError) {
          throw new Error(`${first instanceof Error ? first.message : String(first)}；千问桌面重启失败：${restartError instanceof Error ? restartError.message : String(restartError)}`);
        }
      }
      await this.verifyConnection(client);
      if (this.stopped) { client.close(); return; }
      if (automatic && !this.busy && !this.context?.desktop?.createCdp) {
        const executable = await findWindowsExecutable("QwenWorkCN.exe", typeof this.context?.config.executablePath === "string" ? this.context.config.executablePath : undefined);
        if (executable && !this.stopped && !this.busy) await (this.context?.desktop ?? { retain: retainDesktop }).retain(executable, this.activeCdpPort!);
      }
      if (this.stopped) { client.close(); return; }
      this.state = "ready";
      this.message = "";
      this.failures = 0;
      this.restarts += 1;
      this.context?.logger?.info("千问 CDP 自动重连成功", { restarts: this.restarts });
    })().catch((error) => {
      if (!this.stopped) {
        this.state = "failed";
        this.message = error instanceof Error ? error.message : String(error);
        this.context?.logger?.error(`千问 CDP 重连失败，下次收到消息时重试：${this.message}`);
      }
      throw error;
    }).finally(() => { this.recovery = undefined; });
    return this.recovery;
  }

  private canStartDesktop(): boolean {
    return this.context?.config.autoStart !== false && Boolean(this.restartDesktopHook || (!this.injectedClient && process.platform === "win32"));
  }

  private async startDesktop(client: QwenClient, requestSignal?: AbortSignal): Promise<void> {
    const lifecycle = this.context?.signal;
    const signal = requestSignal && lifecycle ? AbortSignal.any([requestSignal, lifecycle]) : requestSignal ?? lifecycle;
    signal?.throwIfAborted();
    if (this.restartDesktopHook) {
      try { await this.restartDesktopHook(); await client.connect(signal); }
      catch (error) { throw new AgentOperationError("QWEN_CDP_START_FAILED", "启动千问办公 CDP", error); }
      return;
    }
    const config = this.context?.config;
    const executable = await findWindowsExecutable("QwenWorkCN.exe", typeof config?.executablePath === "string" ? config.executablePath : undefined);
    if (!executable) throw new AgentOperationError("DESKTOP_EXECUTABLE_NOT_FOUND", "启动桌面程序", new Error("未找到 QwenWorkCN.exe，请配置 executablePath"));
    if (this.stopped) return;
    try { await recoverDesktopForPlugin(this.context?.desktop, {
      executable, preferredPort: this.activeCdpPort ?? qwenworkManifest.defaults.cdpPort, ownedProcess: this.ownedProcess,
      ...(this.context?.desktop?.createCdp ? { preserveOtherInstances: true } : {}),
      args: port => [`--remote-debugging-port=${port}`],
      beforeLaunch: async port => {
        this.activeCdpPort = port;
        client.setPort?.(port);
        if (this.context?.dataDir && !this.injectedClient) {
          await mkdir(this.context.dataDir, { recursive: true });
          const path = join(this.context.dataDir, "desktop-cdp.json");
          await writeFile(`${path}.tmp`, JSON.stringify({ preferredPort: this.preferredCdpPort, port }), { mode: 0o600 });
          await rename(`${path}.tmp`, path);
        }
        this.context?.logger?.info(`正在启动千问办公，等待 CDP ${port}`, { executablePath: executable });
      },
      connect: () => client.connect(signal), timeoutMs: typeof config?.startupTimeoutMs === "number" ? config.startupTimeoutMs : 60_000,
      onProcess: child => { this.ownedProcess = child; if (child) this.context?.registerDesktopProcess?.(child); }, signal,
    }); }
    catch (error) { throw new AgentOperationError("QWEN_CDP_START_FAILED", "启动千问办公 CDP", error); }
  }

  private async verifyConnection(client: QwenClient): Promise<void> {
    if (!client.connected()) throw new Error("千问 CDP 连接恢复失败");
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.requestQueue.then(operation, operation);
    this.requestQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private enqueueTask<T>(operation: () => Promise<T>, interactionResponse = false): Promise<T> {
    this.taskCount += 1;
    this.busy = true;
    return this.enqueue(() => {
      if (!interactionResponse && this.client?.pendingInteractionSessionId?.()) throw new Error("千问原任务仍待确认，其他请求不能抢占等待回答的任务");
      return operation();
    }).finally(() => {
      this.taskCount -= 1;
      this.busy = this.taskCount > 0;
    });
  }
}

export function createQwenworkPlugin(options: QwenworkPluginOptions = {}): QwenworkPlugin {
  return new QwenworkPlugin(options);
}

export default createQwenworkPlugin;

import { AgentAttachment, AgentRequest, AgentResponse, AunExecutionContext, AunExecutionInput, SessionControlRequest } from "./agent";
import { IncomingMessage, ServerResponse } from "node:http";
import type { SessionSummaryRequest, SessionSummaryResult } from "./session-summary";
import type { SessionHistoryProvider } from "./session-history";
import type { AunPeerMessagingPort } from "./plugins/aun/peer-messaging";
import type { AunDesktopLayoutsPort } from "./plugins/aun/desktop-layouts";
import type { ManagedDesktopProcess } from "./plugins/desktop-launch";
import type { DesktopRuntime } from "./plugins/desktop-runtime";
import type { DesktopLayoutsContext, DesktopLayoutAdapter } from "./desktop-layouts/service";
import type { CollaborationSessionSnapshot } from "./plugins/aun/collaboration-context";

/** 仅可信桌面适配器可绑定原生会话，模型工具只传入业务参数。 */
export interface DesktopCollaborationPort {
  bind(nativeSessionId: string, execution?: AunExecutionContext): Promise<void>;
  execute(evidence: { nativeSessionId: string; toolCallId: string }, input: unknown, signal?: AbortSignal): Promise<unknown>;
  invalidate(nativeSessionId?: string): void;
}
export interface AunCollaborationBinding { pluginId: string; selfAid: string; managerAid: string; bindingVersion: string; runtimeVersion?: string; }
/** 宿主与 AUN 插件之间的专用端口，不提供给模型或管理 CLI。 */
export interface AunCollaborationPort {
  bindings(pluginId: string): Promise<AunCollaborationBinding[]>;
  execute(snapshot: Readonly<CollaborationSessionSnapshot>, input: unknown, readContext: () => Readonly<CollaborationSessionSnapshot>, signal?: AbortSignal): Promise<unknown>;
}

export interface AgentAbility {
  id: string;
  displayName: string;
  status: PluginStatus;
  available: boolean;
  reason: string;
  capabilities: string[];
  aids: string[];
  callable: boolean;
  /** 本次健康检查确认的桥接主机本地 CDP 地址；缺失时端口未知，不得用默认配置补齐。 */
  connection?: { transport: "cdp"; host: "127.0.0.1"; port: number };
  /** 本机插件声明的只读摘要，不代表 AUN 已发布或已获调用授权。 */
  abilities?: Pick<PluginAbilityDefinition, "path" | "name" | "summary">[];
  abilityStatus?: "known" | "unavailable" | "error";
  abilityReason?: string;
}

export interface RequestManagement {
  getCaller?(): Promise<{ channel: "aun"; peerId: string; recipientId?: string }>;
  listAgents(): Promise<AgentAbility[]>;
  callAgent(id: string, task: string, attachments?: readonly AgentAttachment[]): Promise<AgentResponse>;
  listAunIdentities(): Promise<unknown>;
  createAunIdentity(input: { aid: string; ownerAid?: string }): Promise<unknown>;
  bindAunIdentity(input: { aid: string; agentId: string; replace: boolean }): Promise<unknown>;
  runSessionCommand(command: string): Promise<string>;
  summarizeToday(): Promise<SessionSummaryResult>;
}

export interface AunManagement {
  list(): Promise<unknown>;
  create(input: { aid: string; ownerAid?: string }): Promise<unknown>;
  bind(input: { aid: string; agentId: string; replace: boolean }): Promise<unknown>;
}

export interface AunFsReadOptions { maxBytes?: number; timeoutMs?: number; sourceAid?: string; }
/** 仅读取 AUN 文本文件，不暴露 SDK client 或任意 RPC。 */
export type AunFsReader = (providerAid: string, path: string, options?: AunFsReadOptions) => Promise<string>;

export type PluginStatus = "discovered" | "installed" | "starting" | "ready" | "degraded" | "stopping" | "failed" | "disabled";
export interface PluginHealth { status: "ready" | "degraded" | "failed"; message?: string; details?: Record<string, unknown>; }
export interface PluginAbilityDefinition {
  /** 能力契约的内部修订号，参与宿主 definition_id 计算，不直接作为公开字段。 */
  contract_revision?: string;
  path: string;
  name: string;
  summary: string;
  params_schema: Record<string, unknown>;
  result_schema: Record<string, unknown>;
  effects: string[];
  auth_required: true;
  require_confirm: true;
  idempotency: "keyed";
  allowed_modes: ["explicit"];
  aggregation: "none";
  dedupe_retention_seconds: number;
}
export interface PluginAbilityInvocation {
  providerAid: string; callerAid?: string; path: string; signal: AbortSignal;
  /** 本机执行结果记账，不进入远端 Ability 契约。 */
  onResult?: (response: AgentResponse) => void;
  readonly aunExecution?: AunExecutionContext;
  /** 仅在当前调用内回传正文；delta 表示最终结果中已经发送的前缀。 */
  onMessage?: AgentRequest["onMessage"];
  /** 宿主固定认证 Provider 与 Peer，仅在当前调用内上传回传附件。 */
  uploadAttachments?: (items: readonly AgentAttachment[]) => Promise<Array<Record<string, unknown>>>;
}
export interface PluginAbility { definition: PluginAbilityDefinition; handler(params: unknown, context: PluginAbilityInvocation): Promise<unknown>; }
export interface PluginLogger { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void; error(message: string, fields?: Record<string, unknown>): void; }
export interface ModelProviderRequest { prompt: string; sessionId: string; timeoutMs: number; signal: AbortSignal; }
export interface ModelProviderResponse { text: string; }
export interface PluginModelProvider { complete(request: ModelProviderRequest): Promise<ModelProviderResponse>; }
export type PluginHttpHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;
export interface PluginHttpRoute { method: string; path: string; handler: PluginHttpHandler; }
export interface PluginLegacyHttpRequest { readonly method?: string; readonly path?: string; readonly headers?: Record<string, string | undefined>; readonly body?: string; }
export interface PluginLegacyHttpResponse { readonly status: number; readonly headers: Record<string, string>; readonly body: string; }
export type PluginLegacyHttpHandler = (request: PluginLegacyHttpRequest) => PluginLegacyHttpResponse | Promise<PluginLegacyHttpResponse>;
export interface PluginHttpRegistry {
  register(route: PluginHttpRoute): (() => void) | void;
  register(method: string, path: string, handler: PluginHttpHandler): (() => void) | void;
  /** Compatibility alias used by the abweb management plugin. */
  register(path: string, handler: PluginLegacyHttpHandler): (() => void) | void;
  registerRoute?(path: string, handler: PluginLegacyHttpHandler): (() => void) | void;
  unregister(pluginId?: string): void;
}
export interface PluginContext {
  readonly dataDir: string;
  /** 宿主停止插件启动时触发；插件应将其传给可取消的初始化操作。 */
  readonly signal?: AbortSignal;
  /** 宿主跨插件重载保留实际启动的进程归属，不接管用户已有进程。 */
  readonly registerDesktopProcess?: (process: ManagedDesktopProcess) => void;
  /** 后台统一串行恢复桌面进程，插件只提供连接与启动参数。 */
  readonly desktop?: DesktopRuntime;
  /** 后台自动激活或升级时只接入现有桌面，实际任务仍可按配置启动。 */
  readonly desktopStartup?: "connect-only";
  /** 后台向受支持且提供窗口采集器的桌面插件默认注入。 */
  readonly desktopLayouts?: DesktopLayoutsContext;
  readonly desktopCollaboration?: DesktopCollaborationPort;
  readonly desktopLayoutPublication?: import("./desktop-layouts/service").DesktopLayoutPublicationHost;
  readonly logger: PluginLogger;
  readonly config: Readonly<Record<string, unknown>>;
  readonly http: PluginHttpRegistry;
  readonly callPlugin: (id: string, request: AgentRequest) => Promise<AgentResponse>;
  readonly callModelProvider?: (id: string, request: ModelProviderRequest) => Promise<ModelProviderResponse>;
  readonly readAunFile?: AunFsReader;
  /** 个人助理专用：动态读取普通 Agent 的 AUN 绑定，不开放身份管理。 */
  readonly listAunBindings?: () => Promise<Array<{ aid: string; pluginId: string }>>;
  /** 只发送加密私聊并查询宿主本地请求账本，不暴露 SDK client。 */
  readonly aunPeerMessaging?: AunPeerMessagingPort;
  /** 仅 AUN 将已认证的本机出站账本同步给桌面通话记录。 */
  readonly recordPeerCall?: (record: import("./plugins/aun/peer-messaging").AunPeerMessageRecord, pluginId?: string) => Promise<void>;
  /** AUN 把同一入站请求的原生会话操作和最终投递合并为一次通话。 */
  readonly trackCall?: <T>(input: import("./call-history").CallInput, work: () => Promise<T>) => Promise<T>;
  readonly recordCallResult?: (result: { status?: "completed" | "failed" | "unknown"; text?: string; error?: string }) => void;
  /** 核心会拒绝将模型请求交给不支持专用模型输入的插件。 */
  readonly modelInputGuard?: boolean;
  readonly pluginStatus: (id: string) => PluginStatus | undefined;
  readonly pluginVersion?: (id: string) => string | undefined;
  /** 仅返回宿主在当前 HTTP 请求内验证的管理身份，不读取自报身份字段。 */
  readonly managementActor?: (request: IncomingMessage) => "local" | "authenticated" | undefined;
  /** 宿主认证的独立管理会话，不包含原始登录令牌。 */
  readonly managementSession?: (request: IncomingMessage) => import("./plugin-http-auth").ManagementSession | undefined;
  /** AUN 专用：仅读取当前 Provider AID 已绑定 Agent 的契约，不返回 handler。 */
  readonly listPluginAbilities?: (id: string, providerAid?: string) => Promise<PluginAbilityDefinition[]>;
  /** AUN 专用：同一异步调用链内保存 manager 名单，保留授权来源上下文。 */
  readonly saveAunManagementPeers?: (aid: string, expectedRevision: string, peers: string[]) => Promise<{ action: "hot" | "reload" | "restart"; restartRequired: boolean }>;
  /** 仅宿主已实现可信上下文与整链取消时声明。 */
  readonly aunCollaborationVersion?: 1;
  /** 仅 AUN 通道可为认证入站请求签发上下文，不能由业务参数声明身份。 */
  readonly issueAunExecutionContext?: (id: string, input: AunExecutionInput) => AunExecutionContext;
  /** AUN 专用：按精确 path 调用已绑定 Agent 的 handler。 */
  readonly callPluginAbility?: (id: string, path: string, params: unknown, context?: { providerAid?: string; callerAid?: string; expiresAt?: number; beforeStart?: () => void | Promise<void>; onMessage?: AgentRequest["onMessage"]; signal?: AbortSignal; aunExecution?: AunExecutionContext; diagnosticRequestId?: string }) => Promise<unknown>;
  readonly ingress?: import("./channel").ChannelIngress;
  readonly runtime?: { ports?: Readonly<Record<string, number>>; controlUrl?: string };
}
export function resolveRuntimePort(config: Readonly<Record<string, unknown>>, runtime: PluginContext["runtime"], pluginId: string, envName: string, fallback: number): number {
  const injected = runtime?.ports?.[pluginId];
  if (typeof injected === "number" && Number.isInteger(injected) && injected > 0) return injected;
  const configured = config.cdpPort;
  if (typeof configured === "number" && Number.isInteger(configured) && configured > 0) return configured;
  const environment = Number(process.env[envName] ?? "");
  return Number.isInteger(environment) && environment > 0 ? environment : fallback;
}
export interface ChannelIdentity {
  list(): Promise<{ evolcore: string[]; muAgentBridge: string[]; localMuAgentBridge?: string[] }>;
  create(aid: string, ownerAid: string): Promise<{ aid: string; status: string; connection?: string; connectionError?: string; directorySync?: { status: "synced" | "not_synced"; error?: string }; operation_id?: string }>;
  bind(pluginId: string, aid: string, port: number): Promise<void>;
  unbind(pluginId: string, aid: string, port: number): Promise<void>;
}
export interface PluginDeactivateOptions {
  /** 升级只替换插件，保留桌面原生任务及进程。 */
  preserveDesktop?: boolean;
}
export interface Plugin {
  readonly aunCollaboration?: AunCollaborationPort;
  /** 升级等待指定 Agent 的入站消息及回包；不取消仍在运行的会话。 */
  waitForPendingMessages?(agentPlugin: string, signal: AbortSignal): Promise<void>;
  readonly manifest: import("./plugin-manifest").PluginManifest;
  readonly identity?: ChannelIdentity;
  readonly aunManagement?: AunManagement;
  /** 宿主管理入口专用：核验 AUN AID 的新鲜 Owner 共识；无法确认时返回空字符串。 */
  readonly resolveAunOwner?: (aid: string, viaAid?: string) => Promise<string>;
  /** 宿主先登记 manager 手工授权来源，再在联系人串行区内保存配置。 */
  readonly updateAunManagementPeers?: <T>(aid: string, expectedRevision: string, peers: string[], apply: () => Promise<T>) => Promise<T>;
  readonly readAunFile?: AunFsReader;
  /** 供宿主绑定认证调用身份后使用，不直接注入其他插件上下文。 */
  readonly uploadAbilityAttachments?: (providerAid: string, callerAid: string, items: readonly AgentAttachment[]) => Promise<Array<Record<string, unknown>>>;
  readonly aunPeerMessaging?: AunPeerMessagingPort;
  readonly sessionOperations?: readonly string[];
  readonly attachmentInput?: boolean;
  /** 明确支持禁用原生工具的结构化模型推理，旧插件默认不支持。 */
  readonly modelInput?: boolean;
  readonly modelProvider?: PluginModelProvider;
  readonly abilities?: readonly PluginAbility[];
  controlSession?(request: SessionControlRequest): Promise<AgentResponse>;
  /** 仅用于独立的无工具处理路径，不能委托给普通 handle。 */
  summarizeSessions?(request: SessionSummaryRequest, signal?: AbortSignal): Promise<SessionSummaryResult>;
  readonly sessionHistory?: SessionHistoryProvider;
  /** 宿主专用：读取 AUN 公开布局并执行经授权操作，不注入普通插件上下文。 */
  readonly aunDesktopLayouts?: AunDesktopLayoutsPort;
  /** 由插件自身实现的布局元数据和只读探测适配器。 */
  readonly desktopLayoutAdapter?: DesktopLayoutAdapter;
  activate(context: PluginContext): Promise<void>;
  deactivate(reason: "stop" | "reload" | "uninstall", options?: PluginDeactivateOptions): Promise<void>;
  health(): Promise<PluginHealth>;
  handle(request: AgentRequest): Promise<AgentResponse>;
}
export type PluginConfigReload = (config: Readonly<Record<string, unknown>>) => Promise<void>;

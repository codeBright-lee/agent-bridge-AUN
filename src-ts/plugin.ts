import { AgentRequest, AgentResponse, SessionControlRequest } from "./agent";
import { IncomingMessage, ServerResponse } from "node:http";
import type { SessionSummaryRequest, SessionSummaryResult } from "./session-summary";
import type { SessionHistoryProvider } from "./session-history";

export interface AgentAbility {
  id: string;
  displayName: string;
  status: PluginStatus;
  available: boolean;
  reason: string;
  capabilities: string[];
  aids: string[];
  callable: boolean;
}

export interface RequestManagement {
  getCaller?(): Promise<{ channel: "aun"; peerId: string }>;
  listAgents(): Promise<AgentAbility[]>;
  callAgent(id: string, task: string): Promise<AgentResponse>;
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

export type PluginStatus = "discovered" | "installed" | "starting" | "ready" | "degraded" | "stopping" | "failed" | "disabled";
export interface PluginHealth { status: "ready" | "degraded" | "failed"; message?: string; details?: Record<string, unknown>; }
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
  readonly logger: PluginLogger;
  readonly config: Readonly<Record<string, unknown>>;
  readonly http: PluginHttpRegistry;
  readonly callPlugin: (id: string, request: AgentRequest) => Promise<AgentResponse>;
  readonly callModelProvider?: (id: string, request: ModelProviderRequest) => Promise<ModelProviderResponse>;
  /** 核心会拒绝将模型请求交给不支持专用模型输入的插件。 */
  readonly modelInputGuard?: boolean;
  readonly pluginStatus: (id: string) => PluginStatus | undefined;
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
  create(aid: string, ownerAid: string): Promise<{ aid: string; status: string; connection?: string; connectionError?: string; operation_id?: unknown }>;
  bind(pluginId: string, aid: string, port: number): Promise<void>;
  unbind(pluginId: string, aid: string, port: number): Promise<void>;
}
export interface PluginDeactivateOptions {
  /** 升级只替换插件，保留桌面原生任务及进程。 */
  preserveDesktop?: boolean;
}
export interface Plugin {
  readonly manifest: import("./plugin-manifest").PluginManifest;
  readonly identity?: ChannelIdentity;
  readonly aunManagement?: AunManagement;
  readonly sessionOperations?: readonly string[];
  readonly attachmentInput?: boolean;
  /** 明确支持禁用原生工具的结构化模型推理，旧插件默认不支持。 */
  readonly modelInput?: boolean;
  readonly modelProvider?: PluginModelProvider;
  controlSession?(request: SessionControlRequest): Promise<AgentResponse>;
  /** 仅用于独立的无工具处理路径，不能委托给普通 handle。 */
  summarizeSessions?(request: SessionSummaryRequest, signal?: AbortSignal): Promise<SessionSummaryResult>;
  readonly sessionHistory?: SessionHistoryProvider;
  activate(context: PluginContext): Promise<void>;
  deactivate(reason: "stop" | "reload" | "uninstall", options?: PluginDeactivateOptions): Promise<void>;
  health(): Promise<PluginHealth>;
  handle(request: AgentRequest): Promise<AgentResponse>;
}
export type PluginConfigReload = (config: Readonly<Record<string, unknown>>) => Promise<void>;

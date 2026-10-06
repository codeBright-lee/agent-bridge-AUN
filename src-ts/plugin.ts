import { AgentRequest, AgentResponse } from "./agent";

export type PluginStatus = "discovered" | "installed" | "starting" | "ready" | "degraded" | "stopping" | "failed" | "disabled";
export interface PluginHealth { status: "ready" | "degraded" | "failed"; message?: string; details?: Record<string, unknown>; }
export interface PluginLogger { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void; error(message: string, fields?: Record<string, unknown>): void; }
export interface PluginHttpRegistry { register(method: string, path: string, handler: unknown): void; unregister(pluginId: string): void; }
export interface PluginContext { readonly dataDir: string; readonly logger: PluginLogger; readonly config: Readonly<Record<string, unknown>>; readonly http: PluginHttpRegistry; }
export interface Plugin { readonly manifest: import("./plugin-manifest").PluginManifest; activate(context: PluginContext): Promise<void>; deactivate(reason: "stop" | "reload" | "uninstall"): Promise<void>; health(): Promise<PluginHealth>; handle(request: AgentRequest): Promise<AgentResponse>; }

import { resolve, relative, isAbsolute, sep } from "node:path";
import { AgentError } from "./agent";

export type PluginType = "agent" | "channel" | "management" | "other";
export interface PluginManifest { id: string; version: string; displayName?: string; type?: PluginType; executionMode?: "cli" | "cdp"; entry: string; apiVersion: string; process?: "in-process" | "isolated"; capabilities: string[]; configSchema?: string; routes?: string[]; dependencies?: Record<string, string>; managementPage?: string; clientDownloadUrl?: string; }
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const httpUrl = /^https?:\/\/.+$/;
export function validateManifest(value: unknown, baseDir?: string): PluginManifest {
  if (!value || typeof value !== "object") throw new AgentError("invalid plugin manifest");
  const m = value as Partial<PluginManifest>;
  if (!m.id || !/^[a-z][a-z0-9-]{1,63}$/.test(m.id)) throw new AgentError("invalid plugin id");
  if (!m.version || !semver.test(m.version)) throw new AgentError("invalid plugin version");
  if (!m.entry || typeof m.entry !== "string") throw new AgentError("plugin entry is required");
  if (!m.apiVersion || m.apiVersion !== "1") throw new AgentError("unsupported plugin apiVersion");
  if (!Array.isArray(m.capabilities) || m.capabilities.some((c) => typeof c !== "string" || !c.trim())) throw new AgentError("invalid plugin capabilities");
  if (m.type && !["agent", "channel", "management", "other"].includes(m.type)) throw new AgentError("invalid plugin type");
  if (m.executionMode !== undefined && m.executionMode !== "cli" && m.executionMode !== "cdp") throw new AgentError("插件运行方式无效");
  const inferredType: PluginType = m.capabilities.includes("channel") ? "channel" : m.capabilities.includes("chat") ? "agent" : m.capabilities.includes("management") ? "management" : "other";
  if (m.type && inferredType !== "other" && m.type !== inferredType) throw new AgentError("插件类型与能力不匹配");
  if (m.process && m.process !== "in-process" && m.process !== "isolated") throw new AgentError("invalid plugin process");
  if (m.managementPage !== undefined && ((m.type ?? inferredType) !== "channel" || m.managementPage !== `/abweb/channels/${m.id}`)) throw new AgentError("插件管理页面路径无效");
  if (m.clientDownloadUrl !== undefined && (typeof m.clientDownloadUrl !== "string" || !httpUrl.test(m.clientDownloadUrl))) throw new AgentError("客户端下载地址必须是 http(s) URL");
  if (m.dependencies && (!m.dependencies || typeof m.dependencies !== "object" || Array.isArray(m.dependencies) || Object.entries(m.dependencies).some(([id, range]) => !/^[a-z][a-z0-9-]{1,63}$/.test(id) || typeof range !== "string" || !range.trim()))) throw new AgentError("插件依赖声明无效");
  if (baseDir) {
    const root = resolve(baseDir); const target = resolve(root, m.entry); const rel = relative(root, target);
    if (isAbsolute(m.entry) || rel.startsWith(`..${sep}`) || rel === "..") throw new AgentError("plugin entry path escapes plugin directory");
  }
  return { id: m.id, version: m.version, displayName: m.displayName ?? m.id, type: m.type ?? inferredType, entry: m.entry, apiVersion: m.apiVersion, process: m.process ?? "in-process", capabilities: [...m.capabilities], ...(m.executionMode ? { executionMode: m.executionMode } : {}), configSchema: m.configSchema, routes: m.routes, ...(m.dependencies ? { dependencies: { ...m.dependencies } } : {}), ...(m.managementPage ? { managementPage: m.managementPage } : {}), ...(m.clientDownloadUrl ? { clientDownloadUrl: m.clientDownloadUrl } : {}) };
}

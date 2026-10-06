import { resolve, relative, isAbsolute, sep } from "node:path";
import { AgentError } from "./agent";

export interface PluginManifest { id: string; version: string; displayName?: string; entry: string; apiVersion: string; process?: "in-process" | "isolated"; capabilities: string[]; configSchema?: string; routes?: string[]; }
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export function validateManifest(value: unknown, baseDir?: string): PluginManifest {
  if (!value || typeof value !== "object") throw new AgentError("invalid plugin manifest");
  const m = value as Partial<PluginManifest>;
  if (!m.id || !/^[a-z][a-z0-9-]{1,63}$/.test(m.id)) throw new AgentError("invalid plugin id");
  if (!m.version || !semver.test(m.version)) throw new AgentError("invalid plugin version");
  if (!m.entry || typeof m.entry !== "string") throw new AgentError("plugin entry is required");
  if (!m.apiVersion || m.apiVersion !== "1") throw new AgentError("unsupported plugin apiVersion");
  if (!Array.isArray(m.capabilities) || m.capabilities.some((c) => typeof c !== "string" || !c.trim())) throw new AgentError("invalid plugin capabilities");
  if (m.process && m.process !== "in-process" && m.process !== "isolated") throw new AgentError("invalid plugin process");
  if (baseDir) {
    const root = resolve(baseDir); const target = resolve(root, m.entry); const rel = relative(root, target);
    if (isAbsolute(m.entry) || rel.startsWith(`..${sep}`) || rel === "..") throw new AgentError("plugin entry path escapes plugin directory");
  }
  return { id: m.id, version: m.version, displayName: m.displayName ?? m.id, entry: m.entry, apiVersion: m.apiVersion, process: m.process ?? "in-process", capabilities: [...m.capabilities], configSchema: m.configSchema, routes: m.routes };
}

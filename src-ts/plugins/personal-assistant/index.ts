import type { AgentRequest, AgentResponse } from "../../agent";
import type { PluginContext, PluginHealth, PluginLogger, RequestManagement } from "../../plugin";
import { PersonalAssistantModelClient } from "./model-client";
import { parseExplicitCommand } from "./tools";

export const personalAssistantManifest = {
  id: "personal-assistant",
  version: "1.0.0",
  type: "agent" as const,
  displayName: "个人助理",
  entry: "dist/src-ts/plugins/personal-assistant/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "management", "health"],
  configSchema: "config.schema.json",
};

interface Config {
  endpoint?: string;
  model?: string;
  apiKey?: string;
  allowedPeers?: string[];
  allowedAgents?: string[];
  timeoutMs?: number;
}

interface RequestWithManagement extends AgentRequest { readonly management?: RequestManagement }
interface MinimalContext {
  config: Readonly<Record<string, unknown>>;
  logger?: PluginLogger;
}

export class PersonalAssistantPlugin {
  readonly manifest = personalAssistantManifest;
  private context?: MinimalContext;
  private client?: PersonalAssistantModelClient;
  private state: PluginHealth["status"] = "failed";
  private stateMessage = "插件尚未启动";
  private readonly fetcher?: typeof fetch;

  constructor(options: { fetch?: typeof fetch } = {}) { this.fetcher = options.fetch; }

  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    const config = context.config as Config;
    try {
      const endpoint = validEndpoint(config.endpoint);
      if (!endpoint || !config.model?.trim() || !config.apiKey?.trim()) throw new Error("请配置有效的模型 endpoint、model 和 apiKey");
      if (!Array.isArray(config.allowedPeers) || !Array.isArray(config.allowedAgents) || !config.allowedPeers.every(isAid) || !config.allowedAgents.every(isPluginId)) throw new Error("allowedPeers 或 allowedAgents 配置无效");
      this.client = new PersonalAssistantModelClient({ endpoint, model: config.model.trim(), apiKey: config.apiKey, timeoutMs: validTimeout(config.timeoutMs), fetch: this.fetcher ?? fetch, allowedAgents: config.allowedAgents });
      this.state = "ready";
      this.stateMessage = "";
    } catch (error) {
      this.client = undefined;
      this.state = "degraded";
      this.stateMessage = error instanceof Error ? error.message : "模型配置无效";
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.client?.close();
    this.client = undefined;
    this.context = undefined;
    this.state = "failed";
    this.stateMessage = "插件已停止";
  }

  async health(): Promise<PluginHealth> {
    return { status: this.state, ...(this.stateMessage ? { message: this.stateMessage } : {}), details: { modelConfigured: Boolean(this.client) } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    const management = (request as RequestWithManagement).management;
    if (!management) return { text: "请通过已授权的 AUN 身份访问管理能力。" };
    const command = parseExplicitCommand(request.task);
    if (command?.kind === "invalid") return { text: "不支持该管理命令，请检查命令格式后重试。" };
    if (command?.kind === "sessions") {
      try { return { text: await management.runSessionCommand(command.command) }; }
      catch { return { text: "会话管理命令执行失败，请检查权限和命令格式。" }; }
    }
    if (command?.kind === "create") {
      try { return { text: safeJson(await management.createAunIdentity({ aid: command.aid, ...(command.ownerAid ? { ownerAid: command.ownerAid } : {}) })) }; }
      catch { return { text: "AUN 身份创建未能确认完成；身份可能已创建，请先查询 AID 列表确认状态，不要重复创建。" }; }
    }
    if (command?.kind === "bind") {
      try { return { text: safeJson(await management.bindAunIdentity({ aid: command.aid, agentId: command.agentId, replace: command.replace })) }; }
      catch { return { text: "AUN 身份绑定失败，请检查身份、目标和权限。" }; }
    }
    if (!this.client || this.state !== "ready") return { text: "个人助理模型尚未配置，暂时无法处理请求。" };
    try { return { text: await this.client.complete(request.task, management, undefined, requestTimeout(request.timeoutMs)) }; }
    catch (error) {
      this.context?.logger?.warn("个人助理请求失败", { error: "模型或管理工具请求失败" });
      return { text: error instanceof Error && error.message === "个人助理请求超时或已取消" ? error.message : "个人助理暂时无法完成请求，请稍后重试。" };
    }
  }
}

function validEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search || !url.pathname.endsWith("/chat/completions")) return undefined;
    return url.toString();
  } catch { return undefined; }
}

function isAid(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$/.test(value); }
function isPluginId(value: unknown): value is string { return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value); }
function validTimeout(value: unknown): number { return typeof value === "number" && Number.isInteger(value) && value >= 1000 && value <= 120_000 ? value : 120_000; }
function requestTimeout(value: unknown): number { return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 120_000; }
function safeJson(value: unknown): string { try { return JSON.stringify(value); } catch { return "操作完成。"; } }

export default PersonalAssistantPlugin;

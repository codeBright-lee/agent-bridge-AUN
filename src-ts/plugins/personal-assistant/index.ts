import { asAttachments, validateAttachments } from "../../attachments";
import { AgentOperationError, type AgentAttachment, type AgentRequest, type AgentResponse, type SessionControlRequest } from "../../agent";
import { createHash, randomUUID } from "node:crypto";
import type { PluginAbility, PluginContext, PluginHealth, PluginLogger, RequestManagement } from "../../plugin";
import { ModelDecisionError } from "./model-validation";
import { PersonalAssistantModelClient } from "./model-client";
import { parseExplicitCommand } from "./tools";
import { createRemoteAbilityClient } from "./remote-ability";
import { createOwnerContextStore, type OwnerContextStore } from "./owner-context";
import { cliModelCompletion, modelDecisionPrompt } from "./claude-cli-model";
import { PersonalAssistantSessionMemory } from "./session-memory";
import { LearningRuntime, learningOptions } from "./learning-runtime";
import { executeLearningCommand, parseLearningCommand } from "./learning-commands";
import { AggregateAbilityCatalog } from "./aggregate-ability";

export const personalAssistantManifest = {
  id: "personal-assistant",
  version: "1.0.31-recovery.20261114.1",
  type: "agent" as const,
  displayName: "桌面AI管理",
  entry: "dist/src-ts/plugins/personal-assistant/index.js",
  apiVersion: "1",
  process: "in-process" as const,
  capabilities: ["chat", "management", "health"],
  configSchema: "config.schema.json",
};

interface Config {
  modelProvider?: "openai" | "claude-cli" | "codex-cli" | "plugin";
  modelPlugin?: string;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  allowedPeers?: string[];
  allowedAgents?: string[];
  timeoutMs?: number;
  ecPath?: string;
  selfAid?: string;
  abilityProviders?: string[];
  abilityProviderAids?: string[];
  ownerAid?: string;
  ownerContextPath?: string;
  ownerContextTtlMs?: number;
}

interface RequestWithManagement extends AgentRequest { readonly management?: RequestManagement }
interface MinimalContext {
  dataDir?: string;
  config: Readonly<Record<string, unknown>>;
  logger?: PluginLogger;
  callModelProvider?: PluginContext["callModelProvider"];
}

export class PersonalAssistantPlugin {
  readonly manifest = personalAssistantManifest;
  readonly sessionOperations = ["new", "history", "delete", "status"] as const;
  private context?: MinimalContext;
  private client?: PersonalAssistantModelClient;
  private state: PluginHealth["status"] = "failed";
  private stateMessage = "插件尚未启动";
  private readonly fetcher?: typeof fetch;
  private ownerContext?: OwnerContextStore;
  private abilityCatalog?: AggregateAbilityCatalog;
  private lifetime = new AbortController();
  get abilities(): readonly PluginAbility[] { return this.abilityCatalog?.abilities ?? []; }
  private sessionMemory?: PersonalAssistantSessionMemory;

  constructor(options: { fetch?: typeof fetch } = {}) { this.fetcher = options.fetch; }

  async activate(context: PluginContext): Promise<void> {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.abilityCatalog = undefined;
    this.context = context;
    this.sessionMemory = typeof context.dataDir === "string" && context.dataDir
      ? new PersonalAssistantSessionMemory(context.dataDir, context.logger?.warn?.bind(context.logger))
      : undefined;
    const config = context.config as Config;
    try {
      learningOptions(context.config, context.dataDir);
      const endpoint = validEndpoint(config.endpoint);
      if (!Array.isArray(config.allowedPeers) || !Array.isArray(config.allowedAgents) || !config.allowedPeers.every(value => value === "*" || isAid(value)) || !config.allowedAgents.every(value => value === "*" || isPluginId(value))) throw new Error("allowedPeers 或 allowedAgents 配置无效");
      if (config.modelProvider !== undefined && !["openai", "claude-cli", "codex-cli", "plugin"].includes(config.modelProvider)) throw new Error("不支持该模型来源");
      const cliMode = config.modelProvider === "claude-cli" || config.modelProvider === "codex-cli";
      const pluginMode = config.modelProvider === "plugin";
      const modelPlugin = pluginMode && isPluginId(config.modelPlugin) ? config.modelPlugin : undefined;
      if (cliMode && context.modelInputGuard !== true) throw new Error("当前核心不支持安全的 CLI 模型调用，请升级核心");
      if (pluginMode && !modelPlugin) throw new Error("请选择有效的模型来源插件");
      if (pluginMode && typeof context.callModelProvider !== "function") throw new Error("当前核心不支持通用模型来源，请升级核心");
      const modelConfigured = cliMode || pluginMode || Boolean(config.endpoint || config.model || config.apiKey);
      if (!cliMode && !pluginMode && modelConfigured && (!endpoint || !config.model?.trim())) throw new Error("请配置有效的模型 endpoint 和 model");
      const selfAid = isAid(config.selfAid) ? config.selfAid : undefined;
      if (config.abilityProviders !== undefined && (!Array.isArray(config.abilityProviders) || !config.abilityProviders.every(isAid))) throw new Error("abilityProviders 配置无效");
      if (config.abilityProviderAids !== undefined && (!Array.isArray(config.abilityProviderAids) || config.abilityProviderAids.length > 64 || !config.abilityProviderAids.every(isAid))) throw new Error("abilityProviderAids 配置无效");
      const abilityProviders = Array.isArray(config.abilityProviders) && config.abilityProviders.every(isAid) ? config.abilityProviders : [];
      const readAunFile = context.readAunFile;
      if (config.ecPath) context.logger?.warn("ecPath 已弃用，个人助理的文件、Ability 与派活均使用原生 AUN 端口");
      const peerMessaging = context.aunPeerMessaging;
      const remoteAbility = selfAid ? createRemoteAbilityClient({ selfAid, readAunFile, peerMessaging }) : undefined;
      this.abilityCatalog = selfAid && remoteAbility && context.dataDir ? new AggregateAbilityCatalog({ selfAid, dataDir: context.dataDir, client: remoteAbility, listBindings: context.listAunBindings, providerAids: config.abilityProviderAids ?? [], allowedPeers: config.allowedPeers, allowedAgents: config.allowedAgents, allowedProviders: abilityProviders, signal: this.lifetime.signal }) : undefined;
      const abilityCatalog = this.abilityCatalog;
      this.ownerContext = isAid(config.ownerAid) && typeof config.ownerContextPath === "string"
        ? createOwnerContextStore({ ownerAid: config.ownerAid, path: config.ownerContextPath, ttlMs: validContextTtl(config.ownerContextTtlMs), readAunFile, sourceAid: selfAid })
        : undefined;
      const callModelProvider = context.callModelProvider;
      const pluginCompletion = pluginMode && modelPlugin && callModelProvider ? async (messages: import("./model-client").ModelMessage[], signal: AbortSignal, sessionId: string) => (await callModelProvider(modelPlugin, {
        prompt: modelDecisionPrompt(messages),
        sessionId,
        timeoutMs: validTimeout(config.timeoutMs),
        signal,
      })).text : undefined;
      this.client = modelConfigured ? new PersonalAssistantModelClient({ onDecisionCorrection: (error, sessionId) => context.logger?.warn("个人助理模型决策自动纠正", { provider: this.modelProvider(), session: sessionId, stage: error.stage, code: error.code, error: (error.cause as Error).message }), endpoint, model: config.model?.trim(), apiKey: config.apiKey, cliCompletion: cliMode ? cliModelCompletion(context.callPlugin, config.modelProvider as "claude-cli" | "codex-cli", validTimeout(config.timeoutMs)) : undefined, pluginCompletion, timeoutMs: validTimeout(config.timeoutMs), fetch: this.fetcher ?? fetch, allowedAgents: config.allowedAgents, sessionMemory: this.sessionMemory, toolRuntime: { selfAid, peerMessaging, allowedProviders: abilityProviders, remoteAbility, ...(abilityCatalog ? { abilityCatalog } : {}), ownerContext: this.ownerContext } }) : undefined;
      this.context = { config: context.config, dataDir: context.dataDir, logger: context.logger, callModelProvider };
      this.state = "ready";
      this.stateMessage = "";
    } catch (error) {
      this.client = undefined;
      this.state = "degraded";
      this.stateMessage = error instanceof Error ? error.message : "模型配置无效";
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.lifetime.abort();
    this.abilityCatalog = undefined;
    this.client?.close();
    this.client = undefined;
    this.ownerContext = undefined;
    this.sessionMemory = undefined;
    this.context = undefined;
    this.state = "failed";
    this.stateMessage = "插件已停止";
  }

  async health(): Promise<PluginHealth> {
    return { status: this.state, ...(this.stateMessage ? { message: this.stateMessage } : {}), details: { modelConfigured: Boolean(this.client) } };
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    request.signal?.throwIfAborted();
    if (request.operation === "new") {
      const sessionId = randomUUID();
      await this.sessionMemory?.markComplete(this.sessionOwner(sessionId), request.signal);
      return { text: "个人助理已创建新会话", sessionId };
    }
    if (request.operation === "status") {
      const model = this.context?.config.model;
      return { text: `模型来源：${this.modelProvider()}\n模型配置：${this.client ? "已配置" : "未配置"}${typeof model === "string" && model.trim() ? `\n模型：${model.trim()}` : ""}` };
    }
    const sessionKey = this.modelSessionKey(request.sessionId);
    if (request.operation === "delete") {
      if (!this.sessionMemory) throw new Error("个人助理本地历史存储尚未就绪，无法确认删除");
      await this.sessionMemory.delete(sessionKey, request.signal, this.sessionOwner(request.sessionId));
      return { text: "个人助理本地会话历史已删除" };
    }
    if (request.operation === "history") {
      const limit = Number.isSafeInteger(request.limit) && request.limit! > 0 ? Math.min(request.limit!, 50) : 10;
      const messages = (await this.sessionMemory?.load(sessionKey) ?? []).filter(message => (message.role === "user" || message.role === "assistant" && !message.tool_calls?.length) && typeof message.content === "string" && message.content.trim());
      request.signal?.throwIfAborted();
      return { text: `仅显示本地保留的已完成用户与助理记录（最近 ${limit} 条）。\n${messages.length ? messages.slice(-limit).map(message => `${message.role === "user" ? "用户" : "助理"}：${message.content}`).join("\n\n") : "当前会话没有保留的历史记录。"}` };
    }
    throw new Error("不支持该个人助理会话操作");
  }

  private modelProvider(): string {
    return this.context?.config.modelProvider === "plugin"
      ? String(this.context.config.modelPlugin ?? "未指定插件")
      : String(this.context?.config.modelProvider ?? "openai");
  }

  private modelSessionKey(sessionId: string): string {
    return createHash("sha256").update(`${this.manifest.id}\0${this.modelProvider()}\0${sessionId}`).digest("hex");
  }

  private sessionOwner(sessionId: string): string {
    return createHash("sha256").update(`${this.manifest.id}\0${sessionId}`).digest("hex");
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    const management = (request as RequestWithManagement).management;
    if (!management) return { text: "请通过已授权的 AUN 身份访问管理能力。" };
    const learningCommand = parseLearningCommand(request.task);
    const command = learningCommand ? undefined : parseExplicitCommand(request.task);
    if (command?.kind === "invalid") return { text: "不支持该管理命令，请检查命令格式后重试。" };
    if (command?.kind === "sessions") {
      try { return { text: await management.runSessionCommand(command.command) }; }
      catch { return { text: "会话管理命令执行失败，请检查权限和命令格式。" }; }
    }
    if (command?.kind === "context-refresh") {
      if (!this.ownerContext) return { text: "Owner 共享上下文尚未配置。" };
      try {
        const refreshed = await this.ownerContext.refresh();
        return { text: `Owner 共享上下文已刷新（${refreshed.content.length} 字符）。` };
      } catch { return { text: "Owner 共享上下文刷新失败，已保留之前成功读取的缓存。" }; }
    }
    if (command?.kind === "agent-call") {
      try {
        const result = await management.callAgent(command.agentId, command.task);
        return { ...result, sessionId: request.sessionId };
      } catch { return { text: `调用 Agent ${command.agentId} 失败，请检查白名单和目标状态。` }; }
    }
    if (command?.kind === "create") {
      try { return { text: safeJson(await management.createAunIdentity({ aid: command.aid, ...(command.ownerAid ? { ownerAid: command.ownerAid } : {}) })) }; }
      catch { return { text: "AUN 身份创建未能确认完成；身份可能已创建，请先查询 AID 列表确认状态，不要重复创建。" }; }
    }
    if (command?.kind === "bind") {
      try { return { text: safeJson(await management.bindAunIdentity({ aid: command.aid, agentId: command.agentId, replace: command.replace })) }; }
      catch { return { text: "AUN 身份绑定失败，请检查身份、目标和权限。" }; }
    }
    let learning: LearningRuntime;
    try { learning = await LearningRuntime.create(management, request.signal, learningOptions(this.context?.config ?? {}, this.context?.dataDir), request.task, request.sessionId ?? randomUUID()); }
    catch { return { text: "个人技能与习惯暂不可用，请检查配置和当前请求权限。" }; }
    let modelTask = request.task;
    let skillContext: string | undefined;
    if (learningCommand) {
      try {
        const result = await executeLearningCommand(learningCommand, learning);
        if (result.text !== undefined) return { text: result.text };
        modelTask = result.modelTask ?? request.task;
        skillContext = result.skillContext;
      } catch (error) { return { text: error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "个人技能与习惯命令执行失败，请检查配置和权限。" }; }
    }
    if (!this.client || this.state !== "ready") return { text: "个人助理模型尚未配置，暂时无法处理请求。" };
    const attachments: AgentAttachment[] = [];
    const collectAttachments = (items: readonly AgentAttachment[]) => {
      validateAttachments([...attachments, ...items]);
      attachments.push(...items);
    };
    const scopedManagement: RequestManagement = { ...management, callAgent: async (id, task) => {
      const result = await management.callAgent(id, task);
      const items = result.attachments?.length ? result.attachments : asAttachments(result.images);
      collectAttachments(items);
      return result;
    } };
    const requestId = randomUUID();
    const startedAt = Date.now();
    const provider = this.modelProvider();
    const sessionId = request.sessionId ?? randomUUID();
    const sessionKey = this.modelSessionKey(sessionId);
    try {
      let context: string | undefined;
      try {
        const ownerContext = learning.isExplicitLearning ? undefined : await this.ownerContext?.get();
        if (ownerContext) context = `读取状态：${ownerContext.status}；缓存年龄：${ownerContext.ageMs} 毫秒。\n${ownerContext.content}`;
      } catch { /* 共享资料不可用时保留常规助理能力 */ }
      const modelSessionId = sessionKey;
      const result = await this.client.complete(modelTask, scopedManagement, request.signal, requestTimeout(request.timeoutMs), context, modelSessionId, { system: skillContext, runtime: learning }, this.sessionOwner(sessionId), collectAttachments);
      this.context?.logger?.info("个人助理请求完成", { requestId, provider, durationMs: Date.now() - startedAt });
      return { text: result, ...(attachments.length ? { attachments } : {}) };
    }
    catch (error) {
      const detail = modelFailure(error, provider);
      this.context?.logger?.warn("个人助理请求失败", { requestId, provider, session: sessionKey, stage: detail.stage, code: detail.code, durationMs: Date.now() - startedAt, ...(detail.message ? { error: detail.message } : {}) });
      return { text: detail.text, ...(attachments.length ? { attachments } : {}) };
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
function validContextTtl(value: unknown): number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 1_000 && value <= 300_000 ? value : 60_000; }
function safeJson(value: unknown): string { try { return JSON.stringify(value); } catch { return "操作完成。"; } }

const CLI_MODEL_FAILURES: Record<string, string> = {
  CLI_MODEL_STRUCTURE_MISSING: "CLI 模型最终结果缺少结构化结果",
  CLI_MODEL_SCHEMA_RETRIES: "CLI 模型结构化结果校验重试已耗尽",
  CLI_MODEL_RESULT_MISSING: "CLI 模型输出缺少最终 result 事件",
  CLI_MODEL_STREAM_INVALID: "CLI 模型输出含无效 JSON 事件",
  CLI_MODEL_RESULT_FAILED: "CLI 模型最终 result 事件报告失败",
};

function modelFailure(error: unknown, provider: string): { text: string; stage: string; code: string; message?: string } {
  const operation = error instanceof AgentOperationError ? error : undefined;
  const code = errorCode(error) ?? operation?.code ?? "PA_REQUEST_FAILED";
  const stage = CLI_MODEL_FAILURES[code] ? "读取 CLI 模型结果" : operation?.stage ?? "模型调用";
  if (code === "PA_REQUEST_CANCELLED") return { text: `个人助理请求已取消（来源 ${provider}，阶段：${stage}）。`, stage, code };
  if (code === "PA_REQUEST_TIMEOUT") return { text: `个人助理请求超时（来源 ${provider}，阶段：${stage}）。`, stage, code };
  const message = error instanceof ModelDecisionError ? (error.cause as Error).message : CLI_MODEL_FAILURES[code] ?? safeFailureMessage(operation?.cause ?? error);
  return { text: `个人助理请求失败（来源 ${provider}，阶段：${stage}，错误码：${errorCode(error) ?? code}）${message ? `：${message}` : "。"}`, stage, code, ...(message ? { message } : {}) };
}

function errorCode(error: unknown): string | undefined {
  let result: string | undefined;
  for (let current = error, count = 0; current && count++ < 5;) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,31}$/.test(code)) result = code;
    current = (current as { cause?: unknown }).cause;
  }
  return result;
}

function safeFailureMessage(error: unknown): string | undefined {
  // 只回显宿主定义的诊断，插件任意异常可能含提示正文、凭据或本地路径。
  const message = error instanceof Error ? error.message : "";
  const modelCode = errorCode(error);
  if (modelCode && CLI_MODEL_FAILURES[modelCode]) return CLI_MODEL_FAILURES[modelCode];
  const cli = /^(?:插件“(Claude Code|Codex) CLI”无法调用，插件未就绪：|(Claude Code|Codex) CLI：)/.exec(message);
  if (cli) {
    const name = (cli[1] ?? cli[2]) === "Claude Code" ? "Claude" : "Codex";
    const timeout = /CLI 调用超时（(\d{1,10})ms）/.exec(message);
    if (cli[1]) {
      const stage = /启动失败（(配置检查|版本检查|功能检查|会话恢复)）/.exec(message)?.[1] ?? "启动自检";
      return `${name} CLI 插件未就绪：${stage}${timeout ? `超时（${timeout[1]}ms）` : "失败"}，请在插件管理中查看并重试启动`;
    }
    if (message.includes("CLI 模型调用超时")) return `${name} CLI 模型调用超时，请检查 CLI 登录、网络或权限审批`;
    const exit = /CLI 退出码 (\d{1,10}|[A-Z][A-Z0-9_]{0,31})\b/.exec(message);
    if (exit) return `${name} CLI 模型调用失败：${exit[0]}，请检查 CLI 登录、权限和网络`;
  }
  if (/^模型(?:服务请求失败：HTTP \d{3}|服务不允许重定向|响应超过大小限制|响应不是有效的工具决策 JSON|响应格式无效|未返回有效回复|返回了空回复|返回的工具调用无效)$/.test(message)) return message;
  if (/^(?:插件 [a-z0-9-]+ 未声明模型来源能力|模型来源插件 [a-z0-9-]+ 未安装)$/.test(message)) return message;
  if (/^(?:Claude|Codex) CLI 模型请求(?:必须是包含 responseSchema 的 JSON 对象|缺少有效 responseSchema)$/.test(message)) return message;
  const unavailable = /^模型来源插件“[^”\r\n]{1,64}”未就绪：([\s\S]+)$/.exec(message);
  const reason = unavailable?.[1] ?? message;
  if (/^(?:ready|degraded|failed|disabled|installed|discovered|starting|stopping|插件未实现模型来源接口)$/.test(reason)) return `模型来源未就绪：${reason}`;
  const cdp = /(?:无法连接)?(千问办公|WorkBuddy|ChatGPT|豆包) CDP (?:端口 )?(\d{1,5})\b/.exec(reason);
  if (cdp) return `无法连接${cdp[1]} CDP 端口 ${cdp[2]}`;
  const desktop = /(?:千问(?:办公)?|WorkBuddy|ChatGPT|豆包) ?(?:发送按钮(?:未就绪|不可用)|输入框(?:未就绪|未找到|含有未发送内容)|当前有未发送内容或正在生成回复，不能(?:新建|切换)会话)/.exec(reason);
  if (desktop) return desktop[0];
  if (/^(?:WorkBuddy|ChatGPT|豆包) CDP (?:未连接|已断开)，模型请求不会启动或重启桌面$/.test(reason)) return reason;
  if (reason === "千问办公未连接或不支持隔离模型会话，模型请求不会启动或重启桌面" || reason === "DSH 插件未就绪") return reason;
  if (reason === "WorkBuddy 当前有用户草稿、待确认操作或正在生成回复，模型请求未切换会话") return reason;
  const code = errorCode(error);
  return code ? `底层错误码 ${code}` : undefined;
}

export default PersonalAssistantPlugin;

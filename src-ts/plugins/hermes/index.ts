import { validateAttachments } from "../../attachments";
import { AgentTaskAbilities } from "../agent-task-abilities";
import { abortable, type AgentRequest, type AgentResponse, type SessionControlRequest } from "../../agent";
import type { PluginAbilityInvocation, PluginContext, PluginDeactivateOptions, PluginHealth } from "../../plugin";
import { HermesGatewayClient, sessionTitle, type HermesGatewayClientOptions } from "./client";

export const hermesManifest = {
  id: "hermes", version: "1.0.7", displayName: "Hermes Desktop", type: "agent" as const,
  entry: "dist/src-ts/plugins/hermes/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

export interface HermesPluginOptions extends HermesGatewayClientOptions { client?: HermesGatewayClient }

export class HermesPlugin {
  readonly manifest = hermesManifest;
  private readonly taskAbilities = new AgentTaskAbilities({
    execute: (context, _action, work) => this.enqueue(work, context.signal),
    scope: () => "Hermes Gateway 当前配置的持久化任务目录；正文仅限已加载会话，不自动恢复或切换",
    recent: (limit, context) => this.requireClient().listSessions(limit, context.signal),
    read: (query, context) => this.requireClient().readSession(query, context.signal),
    select: async (sessionId, context) => sessionId
      ? this.requireClient().selectSession(sessionId, context.signal)
      : { sessionId: await this.requireClient().createSession(sessionTitle("远程新任务"), context.signal), title: "远程新任务" },
    run: async (request, selectedId, context) => selectedId
      ? this.requireClient().completeSelected(request.task, selectedId, request.timeoutMs ?? this.timeoutMs, context.signal)
      : this.runTask(request),
  });
  readonly abilities = [createReadinessAbility(() => this.health()), ...this.taskAbilities.abilities.map(ability => ({
    ...ability,
    handler: (params: unknown, context: PluginAbilityInvocation) => ability.handler(params, { ...context, signal: AbortSignal.any([context.signal, this.lifetime.signal]) }),
  }))];
  readonly sessionOperations: readonly string[] = ["new"];
  readonly attachmentInput = true;
  private client?: HermesGatewayClient;
  private failure?: string;
  private timeoutMs = 1_200_000;
  private queue: Promise<unknown> = Promise.resolve();
  private lifetime = new AbortController();

  constructor(private readonly options: HermesPluginOptions = {}) {}

  async activate(context: Pick<PluginContext, "config" | "logger"> & Partial<Pick<PluginContext, "dataDir">>): Promise<void> {
    this.timeoutMs = typeof context.config.timeoutMs === "number" && context.config.timeoutMs > 0 ? context.config.timeoutMs : 1_200_000;
    const options: HermesGatewayClientOptions = {
      hermesHome: typeof context.config.hermesHome === "string" ? context.config.hermesHome : this.options.hermesHome,
      pythonPath: typeof context.config.pythonPath === "string" ? context.config.pythonPath : this.options.pythonPath,
      timeoutMs: this.timeoutMs,
      transport: this.options.transport,
    };
    this.failure = undefined;
    this.taskAbilities.reset();
    this.lifetime = new AbortController();
    this.client = this.options.client ?? new HermesGatewayClient(options);
    try { await this.client.connect(); }
    catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      context.logger.warn("Hermes Gateway 连接失败", { error: this.failure });
      this.client = undefined;
      throw error;
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall", _options?: PluginDeactivateOptions): Promise<void> {
    this.lifetime.abort(new Error("Hermes 插件已停用"));
    this.taskAbilities.reset();
    this.client?.close();
    this.client = undefined;
  }

  async health(): Promise<PluginHealth> {
    try { if (this.client) await this.client.connect(); }
    catch { return { status: "failed", message: "Hermes Gateway 健康检查失败" }; }
    return this.client?.connected()
      ? { status: "ready", details: { transport: "hermes-gateway" } }
      : { status: "failed", message: this.failure ?? "Hermes Gateway 未连接", details: { transport: "hermes-gateway" } };
  }

  handle(request: AgentRequest): Promise<AgentResponse> {
    const signal = request.signal ? AbortSignal.any([request.signal, this.lifetime.signal]) : this.lifetime.signal;
    return this.enqueue(() => this.runTask({ ...request, signal }), signal);
  }

  private requireClient(): HermesGatewayClient {
    if (!this.client?.connected()) throw new Error("Hermes 插件未连接 Gateway");
    return this.client;
  }

  private enqueue<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lifetime = this.lifetime.signal;
    const result = this.queue.then(async () => { lifetime.throwIfAborted(); signal?.throwIfAborted(); return work(); });
    this.queue = result.catch(() => undefined);
    return abortable(result, signal);
  }

  private async runTask(request: AgentRequest): Promise<AgentResponse & { sessionId: string }> {
    validateAttachments(request.attachments);
    const task = request.task?.trim() || (request.attachments?.length ? "请处理附件" : "");
    if (!task) throw new Error("消息内容不能为空");
    request.signal?.throwIfAborted();
    const client = this.client;
    if (!client?.connected()) throw new Error("Hermes 插件未连接 Gateway");
    request.signal?.throwIfAborted();
    const session = await this.resolveSession(client, request, task);
    const result = await abortable(client.complete(task, session, request.timeoutMs ?? this.timeoutMs, request.signal, request.attachments), request.signal);
    return { text: result.text, sessionId: result.sessionId };
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error(`Hermes 不支持会话操作：${String(request.operation)}`);
    const sessionId = request.sessionId?.trim();
    if (!sessionId) throw new Error("Hermes 新会话缺少 sessionId");
    const client = this.client;
    if (!client?.connected()) throw new Error("Hermes 插件未连接 Gateway");
    const backendId = await client.createSession(sessionTitle(request.name ?? sessionId));
    return { text: "Hermes 已创建新会话", sessionId: backendId };
  }

  private async resolveSession(client: HermesGatewayClient, request: AgentRequest, task: string): Promise<string> {
    if (request.newSession || !request.sessionId) {
      return client.createSession(sessionTitle(task), request.signal);
    }
    await client.resumeSession(request.sessionId);
    return request.sessionId;
  }
}

function createReadinessAbility(health: () => Promise<PluginHealth>) {
  return {
    definition: {
      path: "agent/status/readiness", name: "Agent 就绪状态", summary: "读取 Hermes Desktop 当前是否就绪。", contract_revision: "1",
      params_schema: { type: "object", properties: {}, additionalProperties: false },
      result_schema: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ready", "degraded", "failed"] } }, additionalProperties: false },
      effects: ["state.read"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
    },
    handler: async (params: unknown) => {
      if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length) throw new Error("readiness 参数必须为空对象");
      const status = (await health()).status;
      return { status: status === "ready" || status === "failed" ? status : "degraded" };
    },
  };
}

export default HermesPlugin;

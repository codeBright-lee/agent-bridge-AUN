import { validateAttachments } from "../../attachments";
import { createTaskAbility } from "../agent-task-ability";
import { abortable, type AgentRequest, type AgentResponse, type SessionControlRequest } from "../../agent";
import type { PluginContext, PluginDeactivateOptions, PluginHealth } from "../../plugin";
import { HermesGatewayClient, sessionTitle, type HermesGatewayClientOptions } from "./client";

export const hermesManifest = {
  id: "hermes", version: "1.0.1", displayName: "Hermes Desktop", type: "agent" as const,
  entry: "dist/src-ts/plugins/hermes/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

export interface HermesPluginOptions extends HermesGatewayClientOptions { client?: HermesGatewayClient }

export class HermesPlugin {
  readonly manifest = hermesManifest;
  readonly abilities = [createReadinessAbility(() => this.health()), createTaskAbility(request => this.handle(request))];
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
    const result = this.queue.then(() => this.runTask({ ...request, signal }));
    this.queue = result.catch(() => undefined);
    return abortable(result, request.signal);
  }

  private async runTask(request: AgentRequest): Promise<AgentResponse> {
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
      return client.createSession(sessionTitle(task));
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

import type { AgentRequest, AgentResponse } from "../../agent";
import type { Plugin, PluginAbility, PluginContext, PluginHealth } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";
import type { SessionHistoryProvider } from "../../session-history";
import { ClaudeSessionReader, type ClaudeSdkLoader } from "./session-reader";

export const manifest: PluginManifest = {
  id: "cc-tunnel", version: "1.0.0", displayName: "Claude Code 通道", type: "agent",
  entry: "dist/src-ts/plugins/cc-tunnel/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

const sessionIdSchema = { type: "string", minLength: 1, maxLength: 512 };
const pageFields = { scope: { type: "string" }, complete: { type: "boolean" }, missingReasons: { type: "array", items: { type: "string" } }, readAt: { type: "string" }, nextCursor: { type: "string", maxLength: 4096 } };
const changeSchema = { type: "object", required: ["sourceId", "blockIndex", "role", "text"], properties: { sourceId: { type: "string", minLength: 1, maxLength: 512 }, blockIndex: { type: "integer", minimum: 0 }, role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string", minLength: 1, maxLength: 60_000 }, time: { type: "string" } }, additionalProperties: false };

function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function input(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error("Claude 会话能力参数无效");
  return value;
}
function positive(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > max) throw new Error(`分页数量必须为 1 至 ${max}`);
  return Number(value);
}

export class CcTunnelPlugin implements Plugin {
  readonly manifest = manifest;
  readonly abilities: readonly PluginAbility[] = [
    {
      definition: { path: "agent/task/recent", name: "最近 Claude 会话", summary: "只读列出明确配置的 Claude 项目中的用户会话，不启动或切换会话。", contract_revision: "1", params_schema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false }, result_schema: { type: "object", required: ["sessions", "scope", "complete", "missingReasons", "readAt"], properties: { sessions: { type: "array", maxItems: 50, items: { type: "object", required: ["id", "title"], properties: { id: sessionIdSchema, title: { type: "string", maxLength: 4096 }, updatedAt: { type: "string" } }, additionalProperties: false } }, ...pageFields }, additionalProperties: false }, effects: ["state.read", "data.egress"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["limit"]);
        context.signal.throwIfAborted();
        const result = await this.requireReader().listSessions({ limit: positive(args.limit, 20, 50) });
        context.signal.throwIfAborted();
        const { supported: _supported, ...page } = result;
        return { ...page, scope: this.requireReader().scope };
      },
    },
    {
      definition: { path: "agent/task/read", name: "读取 Claude 会话", summary: "只读读取精确 Claude 会话中的主线程用户与助理文字，不运行任务、不切换会话，工具和思考内容不会外发。", contract_revision: "1", params_schema: { type: "object", required: ["sessionId"], properties: { sessionId: sessionIdSchema, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", minLength: 1, maxLength: 4096 } }, additionalProperties: false }, result_schema: { type: "object", required: ["session", "turns", "scope", "complete", "missingReasons", "readAt"], properties: { session: { type: "object", required: ["id", "title"], properties: { id: sessionIdSchema, title: { type: "string", maxLength: 4096 }, updatedAt: { type: "string" } }, additionalProperties: false }, turns: { type: "array", maxItems: 100, items: { type: "object", required: ["role", "text"], properties: { id: { type: "string" }, role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string", maxLength: 60_000 }, time: { type: "string" } }, additionalProperties: false } }, ...pageFields }, additionalProperties: false }, effects: ["state.read", "data.egress"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["sessionId", "limit", "cursor"]);
        if (typeof args.sessionId !== "string" || !args.sessionId.trim() || /[\u0000-\u001f\u007f]/.test(args.sessionId)) throw new Error("Claude 会话 ID 无效");
        context.signal.throwIfAborted();
        const result = await this.requireReader().readSession({ sessionId: args.sessionId, limit: positive(args.limit, 20, 100), ...(args.cursor === undefined ? {} : { cursor: String(args.cursor) }) });
        context.signal.throwIfAborted();
        const { supported: _supported, ...page } = result;
        return { ...page, scope: this.requireReader().scope };
      },
    },
    {
      definition: { path: "agent/session/changes", name: "读取 Claude 会话增量", summary: "按稳定源消息锚点读取已落盘的用户与助理文字增量；历史锚点变化时要求显式重建，不自动重发旧分支。", contract_revision: "1", params_schema: { type: "object", required: ["sessionId"], properties: { sessionId: sessionIdSchema, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", minLength: 1, maxLength: 4096 } }, additionalProperties: false }, result_schema: { type: "object", required: ["session", "changes", "cursor", "hasMore", "resetRequired", "truncatedBefore", "scope", "complete", "missingReasons", "readAt"], properties: { session: { type: "object", required: ["id", "title"], properties: { id: sessionIdSchema, title: { type: "string", maxLength: 4096 }, updatedAt: { type: "string" } }, additionalProperties: false }, changes: { type: "array", maxItems: 100, items: changeSchema }, cursor: { type: "string", maxLength: 4096 }, hasMore: { type: "boolean" }, resetRequired: { type: "boolean" }, truncatedBefore: { type: "boolean" }, scope: { type: "string" }, complete: { type: "boolean" }, missingReasons: { type: "array", items: { type: "string" } }, readAt: { type: "string" } }, additionalProperties: false }, effects: ["state.read", "data.egress"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["sessionId", "limit", "cursor"]);
        if (typeof args.sessionId !== "string" || !args.sessionId.trim() || /[\u0000-\u001f\u007f]/.test(args.sessionId)) throw new Error("Claude 会话 ID 无效");
        context.signal.throwIfAborted();
        const result = await this.requireReader().readChanges({ sessionId: args.sessionId, limit: positive(args.limit, 20, 100), ...(args.cursor === undefined ? {} : { cursor: String(args.cursor) }) });
        context.signal.throwIfAborted();
        return { ...result, scope: this.requireReader().scope };
      },
    },
  ];

  private reader?: ClaudeSessionReader;
  private failure?: string;
  constructor(private readonly loadSdk?: ClaudeSdkLoader) {}
  get sessionHistory(): SessionHistoryProvider {
    return this.requireReader();
  }

  async activate(context: PluginContext): Promise<void> {
    this.reader = undefined;
    this.failure = undefined;
    try { this.reader = await ClaudeSessionReader.create(context.config, this.loadSdk); }
    catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> { this.reader = undefined; }
  async health(): Promise<PluginHealth> {
    return this.reader ? { status: "ready", message: "Claude 会话只读能力可用", details: { scope: this.reader.scope, writable: false } }
      : { status: this.failure ? "failed" : "degraded", message: this.failure ?? "Claude 会话读取器尚未启动", details: { writable: false } };
  }
  async handle(_request: AgentRequest): Promise<AgentResponse> {
    return { text: "Claude 会话通道当前为只读模式；请在话题中使用 /cc history 查看会话内容。" };
  }
  private requireReader(): ClaudeSessionReader {
    if (!this.reader) throw new Error(this.failure ?? "Claude 会话读取器尚未启动");
    return this.reader;
  }
}

export function createPlugin(): CcTunnelPlugin { return new CcTunnelPlugin(); }
export default CcTunnelPlugin;

import type { AgentRequest, AgentResponse } from "../agent";
import type { PluginAbility, PluginAbilityDefinition, PluginAbilityInvocation } from "../plugin";
import type { SessionHistoryPage, SessionHistoryReadPage, SessionHistoryReadQuery, SessionHistoryUnsupported } from "../session-history";
import { createTaskAbility, createTaskAliases } from "./agent-task-ability";

export type TaskAbilityAction = "run" | "recent" | "read" | "switch" | "new";
export interface TaskAbilityAdapter {
  execute<T>(context: PluginAbilityInvocation, action: TaskAbilityAction, work: () => Promise<T>): Promise<T>;
  scope(action: "recent" | "read"): string;
  recent(limit: number, context: PluginAbilityInvocation): Promise<SessionHistoryPage | SessionHistoryUnsupported>;
  read(query: SessionHistoryReadQuery, context: PluginAbilityInvocation): Promise<SessionHistoryReadPage | SessionHistoryUnsupported>;
  select(sessionId: string | undefined, context: PluginAbilityInvocation): Promise<{ sessionId: string; title: string }>;
  run(request: AgentRequest, selectedId: string | undefined, context: PluginAbilityInvocation): Promise<AgentResponse & { sessionId: string }>;
}

const idSchema = { type: "string", minLength: 1, maxLength: 512 };
const sessionSchema = { type: "object", required: ["id", "title"], properties: { id: idSchema, title: { type: "string" }, updatedAt: { type: "string" }, updatedLabel: { type: "string" }, active: { type: "boolean" } }, additionalProperties: false };
const pageProperties = { scope: { type: "string" }, complete: { type: "boolean" }, missingReasons: { type: "array", items: { type: "string" } }, readAt: { type: "string" }, nextCursor: { type: "string" } };
function params(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) throw new Error("任务能力参数无效或含未知字段");
  return value as Record<string, unknown>;
}
function string(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) throw new Error(`任务${name}参数无效`);
  return value;
}
function limit(value: unknown, max: number): number {
  if (value === undefined) return 20;
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > max) throw new Error(`任务分页参数必须为 1–${max}`);
  return Number(value);
}

/** 只统一任务契约和远程选择；桌面身份、队列及会话恢复由插件验证。 */
export class AgentTaskAbilities {
  private readonly selected = new Map<string, string>();
  private generation = 0;
  readonly abilities: PluginAbility[];

  constructor(private readonly adapter: TaskAbilityAdapter, outputs: readonly ("image" | "video" | "document")[] = [], acceptsImages = false, acceptsInteractions = false) {
    const task = createTaskAbility(async () => { throw new Error("任务入口未绑定"); }, acceptsImages, acceptsInteractions);
    this.abilities = [{
      definition: { ...task.definition, contract_revision: acceptsInteractions ? "5" : acceptsImages ? "4" : "3", summary: "执行自然语言任务；本 Provider 与 Peer 经 switch/new 选择后续聊，否则独立新建。重载清除选择。空白页可能返回带 pending 前缀的临时逻辑句柄，首轮成功后返回原生 ID。返回文字及实际生成附件的 AUN FS 引用，上传失败则调用失败，逐次确认。", result_schema: { ...task.definition.result_schema, required: ["text", "sessionId"], properties: { ...(task.definition.result_schema.properties as object), sessionId: idSchema } } },
      handler: async (value, context) => {
        const generation = this.generation;
        let sessionId = "";
        const run = createTaskAbility(request => this.execute(context, "run", async () => {
          const key = context.callerAid ? this.key(context) : undefined;
          const selectedId = key ? this.selected.get(key) : undefined;
          const response = await this.adapter.run(request, selectedId, context);
          context.signal.throwIfAborted();
          this.checkGeneration(generation);
          sessionId = string(response.sessionId, "标识", 512);
          if (key && selectedId) this.selected.set(key, sessionId);
          return response;
        }), acceptsImages, acceptsInteractions);
        return { ...await run.handler(value, context) as object, sessionId };
      },
    }, this.ability("recent", "最近任务", "只读目标插件原生任务目录，不切换或发送消息；scope、complete、missingReasons 说明目录范围。部分传输不支持。", { limit: { type: "integer", minimum: 1, maximum: 50 } }, [], { type: "object", required: ["sessions", "scope", "complete", "missingReasons", "readAt"], properties: { sessions: { type: "array", maxItems: 50, items: sessionSchema }, ...pageProperties }, additionalProperties: false }, ["state.read", "data.egress"], async (value, context) => {
      const count = limit(params(value, ["limit"]).limit, 50);
      return this.execute(context, "recent", async () => {
        const page = await this.adapter.recent(count, context);
        if (!page.supported) throw new Error(page.reason);
        if (page.sessions.length > count) throw new Error("任务目录返回数量超过 limit，未截断或宣称完整");
        const { supported: _supported, ...result } = page;
        return { ...result, scope: this.adapter.scope("recent") };
      });
    }), this.ability("read", "读取任务正文", "只读指定任务可验证的用户和助理文字，不切换或发送；部分客户端要求先 switch。范围由 scope 和完整性字段说明。", { sessionId: idSchema, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", minLength: 1, maxLength: 4096 } }, ["sessionId"], { type: "object", required: ["session", "turns", "scope", "complete", "missingReasons", "readAt"], properties: { session: sessionSchema, turns: { type: "array", maxItems: 100, items: { type: "object", required: ["role", "text"], properties: { id: { type: "string" }, role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string", maxLength: 60_000 }, time: { type: "string" } }, additionalProperties: false } }, ...pageProperties }, additionalProperties: false }, ["state.read", "data.egress"], async (value, context) => {
      const input = params(value, ["sessionId", "limit", "cursor"]);
      const query = { sessionId: string(input.sessionId, "标识", 512), limit: limit(input.limit, 100), ...(input.cursor === undefined ? {} : { cursor: string(input.cursor, "游标", 4096) }) };
      return this.execute(context, "read", async () => {
        const page = await this.adapter.read(query, context);
        if (!page.supported) throw new Error(page.reason);
        if (page.session.id !== query.sessionId) throw new Error("任务正文身份与请求不一致，未返回其他任务内容");
        if (page.turns.length > query.limit || page.turns.reduce((total, turn) => total + turn.text.length, 0) > 60_000) throw new Error("任务正文超过分页或 60,000 字符上限，请减小 limit；未截断");
        const { supported: _supported, ...result } = page;
        return { ...result, scope: this.adapter.scope("read") };
      });
    }), this.ability("switch", "切换任务", "只选择精确 ID 的已有任务，不发送消息；之后仅此 Provider 与认证 Peer 的 run 续聊。具体客户端不支持安全切换时明确报错。", { sessionId: idSchema }, ["sessionId"], this.selectionSchema(), ["state.read", "state.write", "system.interact"], (value, context) => this.select(value, context, false)),
    this.ability("new", "新建任务", "新建并选择空白任务，不发送消息。未分配原生 ID 时返回带 pending 前缀的临时逻辑句柄，首轮 run 后返回原生 ID。仅本 Provider 与认证 Peer 使用，重载清除选择。", {}, [], this.selectionSchema(), ["state.read", "state.write", "system.interact"], (value, context) => this.select(value, context, true))];
    this.abilities.push(...createTaskAliases(this.abilities[0], outputs));
  }

  reset(): void { this.generation++; this.selected.clear(); }

  private checkGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error("任务能力实例已重载，旧调用及选择已失效，请重新调用");
  }

  private key(context: PluginAbilityInvocation): string {
    if (!context.callerAid) throw new Error("缺少宿主认证的调用者身份，请升级 AUN 插件与后台后重新调用");
    return JSON.stringify([context.providerAid, context.callerAid]);
  }

  private async execute<T>(context: PluginAbilityInvocation, action: TaskAbilityAction, work: () => Promise<T>): Promise<T> {
    const generation = this.generation;
    context.signal.throwIfAborted();
    return this.adapter.execute(context, action, async () => {
      context.signal.throwIfAborted();
      this.checkGeneration(generation);
      const result = await work();
      context.signal.throwIfAborted();
      this.checkGeneration(generation);
      return result;
    });
  }

  private async select(value: unknown, context: PluginAbilityInvocation, create: boolean) {
    const generation = this.generation;
    const input = params(value, create ? [] : ["sessionId"]);
    const target = create ? undefined : string(input.sessionId, "标识", 512);
    const key = this.key(context);
    return this.execute(context, create ? "new" : "switch", async () => {
      const selection = await this.adapter.select(target, context);
      string(selection.sessionId, "标识", 512);
      if (target && target !== selection.sessionId) throw new Error("任务切换身份不一致，选择未保存");
      context.signal.throwIfAborted();
      this.checkGeneration(generation);
      this.selected.set(key, selection.sessionId);
      return selection;
    });
  }

  private selectionSchema(): Record<string, unknown> { return { type: "object", required: ["sessionId", "title"], properties: { sessionId: idSchema, title: { type: "string" } }, additionalProperties: false }; }

  private ability(action: string, name: string, summary: string, properties: Record<string, unknown>, required: string[], result_schema: Record<string, unknown>, effects: string[], handler: PluginAbility["handler"]): PluginAbility {
    const definition: PluginAbilityDefinition = { path: `agent/task/${action}`, name, summary, contract_revision: "1", params_schema: { type: "object", properties, required, additionalProperties: false }, result_schema, effects, auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 };
    return { definition, handler };
  }
}

import { createHash } from "node:crypto";
import type { AgentRequest } from "../../agent";
import type { PluginAbility, PluginAbilityDefinition, PluginAbilityInvocation } from "../../plugin";
import type { SessionHistoryProvider, SessionHistoryTurn } from "../../session-history";
import { createTaskAbility, createTaskAliases } from "../agent-task-ability";
import type { DshDesktopClient } from "./cdp-client";
import type { DshDesktopSelection } from "./desktop-selection";

type Execute = <T>(signal: AbortSignal, work: (client: DshDesktopClient, history?: SessionHistoryProvider, selection?: DshDesktopSelection) => Promise<T>, running?: boolean, requestId?: string) => Promise<T>;
const idSchema = { type: "string", minLength: 1, maxLength: 512 };
const sessionSchema = { type: "object", required: ["id", "title"], properties: { id: idSchema, title: { type: "string" }, updatedAt: { type: "string" }, updatedLabel: { type: "string" }, active: { type: "boolean" } }, additionalProperties: false };
const pageProperties = { complete: { type: "boolean" }, missingReasons: { type: "array", items: { type: "string" } }, readAt: { type: "string" }, scope: { type: "string" } };
const webLimitation = "仅包含当前已加载的网页侧栏或正文；不代表全部历史，不保证跨工作区按更新时间排序";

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

export class DshTaskAbilities {
  private readonly selected = new Map<string, string>();
  readonly abilities: PluginAbility[];

  constructor(private readonly execute: Execute) {
    const task = createTaskAbility(async () => { throw new Error("任务入口未绑定"); });
    this.abilities = [{
      definition: { ...task.definition, contract_revision: "3", summary: "执行自然语言任务；本 Peer 经 agent/task/switch 或 agent/task/new 选择任务后继续该任务，否则在独立新会话执行。重载清除选择。桌面传输返回文字及本轮明确交付附件的 AUN FS 引用，上传失败则调用失败；网页传输不支持附件读取。逐次确认。", result_schema: { ...task.definition.result_schema, required: ["text", "sessionId"], properties: { ...(task.definition.result_schema.properties as object), sessionId: idSchema } } },
      handler: async (value, context) => {
        let sessionId = "";
        const ability = createTaskAbility(async request => {
          const response = await this.run(request, context);
          sessionId = response.sessionId;
          return response;
        });
        const result = await ability.handler(value, context) as object;
        return { ...result, sessionId };
      },
    }, this.ability("recent", "最近任务", "读取当前已加载侧栏的任务 ID、标题和时间说明，不切换或发送消息。列表可能按工作区分组。", { limit: { type: "integer", minimum: 1, maximum: 50 } }, [], { type: "object", required: ["sessions", "scope", "complete", "missingReasons", "readAt"], properties: { sessions: { type: "array", maxItems: 50, items: sessionSchema }, ...pageProperties }, additionalProperties: false }, ["state.read", "data.egress"], async (value, context) => {
      const count = limit(params(value, ["limit"]).limit, 50);
      return this.execute(context.signal, async client => {
        if (!client.listSessions) throw new Error("DSH 当前客户端不支持最近任务，请升级插件");
        const sessions = await client.listSessions();
        return { sessions: sessions.slice(0, count), scope: "sidebar", complete: false, missingReasons: [webLimitation, ...(sessions.length > count ? ["本页达到数量上限"] : [])], readAt: new Date().toISOString() };
      });
    }), this.ability("read", "读取任务正文", "仅读取指定任务可验证的用户和助理文字，不返回推理或工具记录；网页要求先切换到该任务，本接口不会切换。", { sessionId: idSchema, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", minLength: 1, maxLength: 4096 } }, ["sessionId"], { type: "object", required: ["session", "turns", "scope", "complete", "missingReasons", "readAt"], properties: { session: sessionSchema, turns: { type: "array", maxItems: 100, items: { type: "object", required: ["role", "text"], properties: { id: { type: "string" }, role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string", maxLength: 60_000 }, time: { type: "string" } }, additionalProperties: false } }, nextCursor: { type: "string" }, ...pageProperties }, additionalProperties: false }, ["state.read", "data.egress"], (value, context) => this.read(value, context)),
    this.ability("switch", "切换任务", "切换到精确 ID 的已有任务，不发送消息。成功后本 Provider 与 Peer 的 agent/task/run 继续该任务；重载清除选择。", { sessionId: idSchema }, ["sessionId"], { type: "object", required: ["sessionId", "title"], properties: { sessionId: idSchema, title: { type: "string" } }, additionalProperties: false }, ["state.read", "state.write", "system.interact"], (value, context) => this.select(value, context, false)),
    this.ability("new", "新建任务", "新建空白任务并选择它，不发送消息；本 Provider 与 Peer 后续 agent/task/run 继续该任务。重载清除选择。", {}, [], { type: "object", required: ["sessionId", "title"], properties: { sessionId: idSchema, title: { type: "string" } }, additionalProperties: false }, ["state.read", "state.write", "system.interact"], (value, context) => this.select(value, context, true))];
    this.abilities.push(...createTaskAliases(this.abilities[0], ["document"]));
  }

  reset(): void { this.selected.clear(); }

  has(sessionId: string): boolean { return [...this.selected.values()].some(id => id === sessionId); }

  private ability(action: string, name: string, summary: string, properties: Record<string, unknown>, required: string[], result_schema: Record<string, unknown>, effects: string[], handler: PluginAbility["handler"]): PluginAbility {
    const definition: PluginAbilityDefinition = { path: `agent/task/${action}`, name, summary, contract_revision: "1", params_schema: { type: "object", properties, required, additionalProperties: false }, result_schema, effects, auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 };
    return { definition, handler };
  }

  private key(context: PluginAbilityInvocation): string {
    if (!context.callerAid) throw new Error("缺少宿主认证的调用者身份，请升级 AUN 插件与后台后重新调用");
    return JSON.stringify([context.providerAid, context.callerAid]);
  }

  private async beforeSwitch(client: DshDesktopClient, selection?: DshDesktopSelection): Promise<void> {
    await selection?.observe(await client.activeSession());
    await selection?.release();
  }

  private async createSession(client: DshDesktopClient, signal: AbortSignal, selection?: DshDesktopSelection, forceNew = false): Promise<string> {
    const current = await client.activeSession();
    signal.throwIfAborted();
    return client.createSession(forceNew || Boolean(selection?.has(current) || this.has(current)));
  }

  private async select(value: unknown, context: PluginAbilityInvocation, create: boolean) {
    const input = params(value, create ? [] : ["sessionId"]);
    const target = create ? undefined : string(input.sessionId, "标识", 512);
    const key = this.key(context);
    return this.execute(context.signal, async (client, _history, selection) => {
      await this.beforeSwitch(client, selection);
      context.signal.throwIfAborted();
      const sessionId = target ?? await this.createSession(client, context.signal, selection, create);
      context.signal.throwIfAborted();
      if (target) await client.activateSession(target);
      if (await client.activeSession() !== sessionId) throw new Error("DSH 任务切换未确认，选择未保存");
      const entry = (await client.listSessions?.())?.find(item => item.id === sessionId);
      context.signal.throwIfAborted();
      this.selected.set(key, sessionId);
      return { sessionId, title: entry?.title ?? sessionId };
    });
  }

  private async run(request: AgentRequest, context: PluginAbilityInvocation) {
    return this.execute(context.signal, async (client, history, selection) => {
      await this.beforeSwitch(client, selection);
      context.signal.throwIfAborted();
      const target = context.callerAid ? this.selected.get(this.key(context)) : undefined;
      const sessionId = target ?? await this.createSession(client, context.signal, selection);
      context.signal.throwIfAborted();
      if (target) await client.activateSession(target);
      context.signal.throwIfAborted();
      if (await client.activeSession() !== sessionId) throw new Error("DSH 执行前任务身份不一致，未发送消息");
      context.signal.throwIfAborted();
      const response = await client.complete({ ...request, sessionId, newSession: false, attachmentOutput: Boolean(history) && request.attachmentOutput });
      if (await client.activeSession() !== sessionId || response.sessionId && response.sessionId !== sessionId) throw new Error("DSH 执行期间任务身份改变，未返回其他任务的结果");
      return { ...response, sessionId };
    }, true, context.aunExecution?.requestId);
  }

  private async read(value: unknown, context: PluginAbilityInvocation) {
    const input = params(value, ["sessionId", "limit", "cursor"]);
    const sessionId = string(input.sessionId, "标识", 512), count = limit(input.limit, 100);
    const cursor = input.cursor === undefined ? undefined : string(input.cursor, "游标", 4096);
    return this.execute(context.signal, async (client, history) => {
      if (history) {
        const page = await history.readSession({ sessionId, limit: count, ...(cursor ? { cursor } : {}) });
        if (!page.supported) throw new Error(page.reason);
        this.checkText(page.turns);
        const { supported: _supported, ...result } = page;
        return { ...result, scope: "persisted" };
      }
      if (!client.readSessionHistory) throw new Error("DSH 当前客户端不支持任务正文读取，请升级插件");
      const turns = await client.readSessionHistory(sessionId);
      const fingerprint = createHash("sha256").update(JSON.stringify([sessionId, turns])).digest("hex");
      const match = cursor?.match(/^dsh-task:([a-f0-9]{64}):(\d+)$/);
      const offset = match ? Number(match[2]) : 0;
      if (cursor && (!match || match[1] !== fingerprint || !Number.isSafeInteger(offset) || offset >= turns.length)) throw new Error("DSH 任务游标无效或正文已变化，请重新读取");
      const page = turns.slice(offset, offset + count);
      this.checkText(page);
      return { session: { id: sessionId, title: sessionId }, turns: page, ...(offset + page.length < turns.length ? { nextCursor: `dsh-task:${fingerprint}:${offset + page.length}` } : {}), scope: "current", complete: false, missingReasons: [webLimitation], readAt: new Date().toISOString() };
    });
  }

  private checkText(turns: SessionHistoryTurn[]): void {
    if (turns.reduce((total, turn) => total + turn.text.length, 0) > 60_000) throw new Error("任务正文超过 60,000 字符上限，请减小 limit；单条超长消息不能交付，未截断");
  }
}

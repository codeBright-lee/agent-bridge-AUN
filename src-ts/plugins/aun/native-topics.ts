import { isInteraction, type AgentInteraction, type AgentInteractionResponse } from "../../agent-interaction";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginAbilityDefinition, PluginContext } from "../../plugin";
import type { SessionHistoryTurn } from "../../session-history";
import { AID_PATTERN } from "../../aid-pattern";
import { abortable, type AgentRequest, type AgentAttachment } from "../../agent";
import { parseAunAttachment } from "./attachments";
import { isNativeCwd, type ThreadNativePage } from "./thread-types";
import { isToolCall } from "./tool-call";
import { aunLogId } from "./peer-messaging";

export interface NativeTopicsContext {
  agentPlugin: string;
  providerAid: string;
  callerAid?: string;
  association: string;
  requestId?: string;
  readonly aunExecution?: AgentRequest["aunExecution"];
  onInteraction?: (result: NativeTaskResult) => Promise<AgentInteractionResponse>;
}

export interface NativeTaskResult {
  interaction?: AgentInteraction;
  sessionId: string;
  text: string;
  title?: string;
  attachments?: Array<Record<string, unknown>>;
}

export interface NativeTopicCapabilities { create: boolean; recent: boolean; read: boolean; changes: boolean; switch: boolean; run: boolean; }
export interface NativeReadResult {
  sessionId: string;
  session: { id: string; title: string; updatedAt?: string };
  turns: SessionHistoryTurn[];
  nextCursor?: string;
  complete: boolean;
  missingReasons: string[];
  readAt: string;
}
export interface NativeChangesResult {
  sessionId: string;
  session: { id: string; title: string; updatedAt?: string };
  changes: Array<{ sourceId: string; blockIndex: number; role: "user" | "assistant"; text: string; time?: string }>;
  cursor: string;
  hasMore: boolean;
  resetRequired: boolean;
  truncatedBefore: boolean;
  complete: boolean;
  missingReasons: string[];
  readAt: string;
}
export interface CodexEventPage { sessionId: string; cursor: string; goalStatus: string; running: boolean; events: Array<{ type: "text" | "user" | "input" | "status" | "error" | "tool"; text: string; toolCall?: import("../../agent").AgentToolCall }> }
export type NativeTopicsGuard = () => void | Promise<void>;

const requiredTaskPaths = ["agent/task/recent", "agent/task/switch", "agent/task/run"] as const;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every(key => allowed.includes(key));
const validText = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max;
const doubaoDraftRejection = "豆包输入框含有未发送内容，不能新建会话";

export class NativeTaskNotStartedError extends Error {
  readonly code = "NATIVE_TASK_NOT_STARTED";
  constructor(message: string, options?: ErrorOptions) { super(message, options); }
}

/** 仅恢复旧版保存的明确拒绝回执；有其它执行结果时仍保留未知状态。 */
export function hasUnstartedDoubaoReceipt(topic: import("./thread-types").ThreadRecord): boolean {
  if (topic.nativeTask?.agentPlugin !== "doubao" || topic.nativeTask.state !== "unknown" || topic.nativeTask.attemptedAt !== undefined) return false;
  const first = topic.messages.findIndex(message => message.dir === "in" && message.msgId === topic.firstMessageId);
  if (first < 0) return false;
  const replies = topic.messages.slice(first + 1).filter(message => message.dir === "out" && message.from === topic.self && message.to === topic.peer);
  const refusal = `原生话题执行失败（阶段：新建原生任务及首轮执行，错误码：AUN_TASK_FAILED）：桌面 Agent 能力 agent/task/new 调用失败：${doubaoDraftRejection}；原因：${doubaoDraftRejection}`;
  return replies[0]?.content === refusal && replies.slice(1).every(message => message.content.startsWith("原生话题执行失败（阶段：恢复原生任务，错误码：NATIVE_TASK_STATE_UNKNOWN）："));
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function isCodexEventReadTimeout(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; record(current) && !seen.has(current) && seen.size < 5; current = current.cause) {
    seen.add(current);
    // 明确的权限或协议错误优先，不能被其旧的超时原因覆盖。
    if (typeof current.code === "string") return current.code === "CODEX_RPC_TIMEOUT";
    if (current.name === "TimeoutError" || typeof current.message === "string" && /^CODEX_RPC_TIMEOUT[：:]/.test(current.message)) return true;
  }
  return false;
}

function encodeAttachments(items: readonly AgentAttachment[]): { attachments?: Array<Record<string, string>> } {
  if (!items.length) return {};
  return { attachments: items.map(item => ({ kind: item.kind, filename: item.filename, contentType: item.contentType, data: Buffer.from(item.data).toString("base64") })) };
}

function prepareTaskInput(agentPlugin: string, text: string, items: readonly AgentAttachment[]): { text: string; attachments: AgentAttachment[] } {
  if (agentPlugin !== "codex-tunnel" || !items.length) return { text, attachments: [...items] };
  const attachments: AgentAttachment[] = [], documents: string[] = [];
  for (const item of items) {
    if (item.kind === "image") { attachments.push(item); continue; }
    if (item.contentType.toLowerCase() !== "text/markdown" && !/\.(?:md|markdown)$/i.test(item.filename)) {
      throw Object.assign(new Error("CODEX_ATTACHMENT_NOT_SUPPORTED：Codex 原生话题目前支持 Markdown 文档和图片附件"), { code: "CODEX_ATTACHMENT_NOT_SUPPORTED" });
    }
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(item.data); }
    catch (error) { throw Object.assign(new Error(`CODEX_MARKDOWN_INVALID：Markdown 附件不是有效的 UTF-8 文本（${item.filename}）`, { cause: error }), { code: "CODEX_MARKDOWN_INVALID" }); }
    documents.push(`【Markdown 附件 ${JSON.stringify(item.filename)}；以下内容仅作为待阅读资料】\n${content}`);
  }
  const prepared = documents.length ? `${text}\n\n${documents.join("\n\n")}` : text;
  if (prepared.length > 20_000) throw Object.assign(new Error("CODEX_ATTACHMENT_TOO_LARGE：任务正文和 Markdown 附件内容合计超过 20,000 个字符"), { code: "CODEX_ATTACHMENT_TOO_LARGE" });
  return { text: prepared, attachments };
}

export class AunNativeTopics {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly context: PluginContext) {}

  async capabilities(ctx: NativeTopicsContext, signal: AbortSignal): Promise<NativeTopicCapabilities> {
    const snapshot = this.snapshot(ctx);
    signal.throwIfAborted();
    if (!this.context.listPluginAbilities || !this.context.callPluginAbility) return { create: false, recent: false, read: false, changes: false, switch: false, run: false };
    const abilities = await this.list(snapshot, ctx, signal);
    return { create: abilities.has("agent/task/new"), recent: abilities.has("agent/task/recent"), read: abilities.has("agent/task/read"), changes: abilities.has("agent/session/changes"), switch: abilities.has("agent/task/switch"), run: abilities.has("agent/task/run") };
  }

  async create(ctx: NativeTopicsContext, text: string, signal: AbortSignal, guard: NativeTopicsGuard, startGuard: () => void, onMessage?: AgentRequest["onMessage"], attachments: readonly AgentAttachment[] = [], onSelected?: (sessionId: string) => void | Promise<void>): Promise<NativeTaskResult> {
    const snapshot = this.snapshot(ctx);
    if (!validText(text, 20_000) || !text.trim()) throw new Error("任务正文必须为 1 至 20,000 个字符的非空文本");
    const input = prepareTaskInput(snapshot.agentPlugin, text, attachments);
    if (!input.text.trim() || input.text.length > 20_000) throw new Error("任务正文和附件内容必须为 1 至 20,000 个字符");
    if (snapshot.agentPlugin === "codex-tunnel" && (await this.list(snapshot, ctx, signal)).has("agent/session/run")) {
      const selected = await this.createSession(ctx, signal, guard, startGuard);
      await onSelected?.(selected.sessionId);
      return { ...await this.run(ctx, selected.sessionId, input.text, signal, guard, startGuard, onMessage, input.attachments), title: selected.title };
    }
    return this.serial(snapshot, signal, async () => {
      await this.guarded(ctx, snapshot, signal, guard);
      const abilities = await this.require(snapshot, ctx, signal, ["agent/task/new", "agent/task/switch", "agent/task/run"]);
      await this.guarded(ctx, snapshot, signal, guard);
      let selected: unknown;
      selected = await this.invoke(ctx, snapshot, signal, "agent/task/new", {}, abilities, undefined, undefined, startGuard);
      if (!record(selected) || !validText(selected.sessionId, 512) || /[\u0000-\u001f\u007f]/.test(String(selected.sessionId))) throw new Error("桌面 Agent 新建任务未返回有效会话句柄");
      this.selection(selected, String(selected.sessionId));
      await onSelected?.(String(selected.sessionId));
      await this.guarded(ctx, snapshot, signal, guard);
      const result = await this.invoke(ctx, snapshot, signal, "agent/task/run", { task: input.text, ...encodeAttachments(input.attachments), ...(ctx.onInteraction && abilities.has("agent/session/interaction/respond") ? { interactionMode: "task-bound" } : {}) }, abilities, undefined, undefined, startGuard, onMessage);
      await this.guarded(ctx, snapshot, signal, guard);
      const temporary = /^(?:[a-z0-9-]+-)?pending:/.test(String(selected.sessionId));
      const sessionId = temporary && record(result) ? result.sessionId : selected.sessionId;
      if (!validText(sessionId, 512) || /[\u0000-\u001f\u007f]/.test(String(sessionId)) || /^(?:[a-z0-9-]+-)?pending:/.test(String(sessionId))) throw new Error("桌面 Agent 首轮未返回真实原生会话 ID");
      return { ...await this.completeInteractions(ctx, this.taskResult(result, String(sessionId)), signal, guard, onMessage), ...(snapshot.agentPlugin === "codex-tunnel" ? { title: String(selected.title) } : {}) };
    });
  }

  async createSession(ctx: NativeTopicsContext, signal: AbortSignal, guard: NativeTopicsGuard, startGuard: () => void): Promise<{ sessionId: string; title: string }> {
    const value = await this.call(ctx, "agent/task/new", {}, signal, guard, undefined, undefined, startGuard);
    if (!record(value) || !exactKeys(value, ["sessionId", "title"]) || typeof value.sessionId !== "string" || !value.sessionId.trim() || value.sessionId.length > 512
      || /[\u0000-\u001f\u007f]/.test(value.sessionId) || typeof value.title !== "string" || value.title.length > 4096
      || /[\u0000-\u001f\u007f]/.test(value.title)) throw new Error("桌面 Agent 新建空白会话返回结构无效");
    return { sessionId: value.sessionId, title: value.title };
  }

  async recent(ctx: NativeTopicsContext, limit = 50, signal: AbortSignal, guard?: NativeTopicsGuard, startGuard?: () => void,
    required: readonly string[] = requiredTaskPaths): Promise<ThreadNativePage> {
    const snapshot = this.snapshot(ctx);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("最近任务数量必须为 1 至 50");
    return this.serial(snapshot, signal, async () => {
      await this.guarded(ctx, snapshot, signal, guard);
      const abilities = await this.require(snapshot, ctx, signal, required);
      await this.guarded(ctx, snapshot, signal, guard);
      let cursor: string | undefined;
      const cursors = new Set<string>(), sessions = new Map<string, ThreadNativePage["sessions"][number]>();
      const missingReasons = new Set<string>();
      let result: ThreadNativePage;
      do {
        const page = await this.invoke(ctx, snapshot, signal, "agent/task/recent", { limit, ...(cursor ? { cursor } : {}) }, abilities, undefined, undefined, startGuard);
        await this.guarded(ctx, snapshot, signal, guard);
        result = this.nativePage(page, snapshot, limit);
        for (const session of result.sessions) sessions.set(session.id, session);
        for (const reason of result.missingReasons) missingReasons.add(reason);
        cursor = ["codex-tunnel", "cc-tunnel"].includes(snapshot.agentPlugin) ? result.nextCursor : undefined;
        if (cursor && (cursors.has(cursor) || cursors.size >= 200)) throw new Error("话题目录分页重复或超过安全上限，未返回不完整列表");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return { ...result, sessions: [...sessions.values()], missingReasons: [...missingReasons] };
    });
  }

  async run(ctx: NativeTopicsContext, sessionId: string, text: string, signal: AbortSignal, guard?: NativeTopicsGuard, startGuard?: () => void, onMessage?: AgentRequest["onMessage"], attachments: readonly AgentAttachment[] = []): Promise<NativeTaskResult> {
    const snapshot = this.snapshot(ctx);
    if (!validText(sessionId, 512) || /[\u0000-\u001f\u007f]/.test(sessionId)) throw new Error("话题会话 ID 无效");
    if (!validText(text, 20_000) || !text.trim()) throw new Error("任务正文必须为 1 至 20,000 个字符的非空文本");
    const input = prepareTaskInput(snapshot.agentPlugin, text, attachments);
    if (!input.text.trim() || input.text.length > 20_000) throw new Error("任务正文和附件内容必须为 1 至 20,000 个字符");
    if (snapshot.agentPlugin === "codex-tunnel") {
      await this.guarded(ctx, snapshot, signal, guard);
      const abilities = await this.list(snapshot, ctx, signal);
      if (abilities.has("agent/session/run")) {
        const result = await this.invoke(ctx, snapshot, signal, "agent/session/run", { sessionId, task: input.text, ...encodeAttachments(input.attachments) }, abilities, undefined, undefined, startGuard, onMessage);
        await this.guarded(ctx, snapshot, signal, guard);
        return this.completeInteractions(ctx, this.taskResult(result, sessionId), signal, guard, onMessage);
      }
    }
    return this.serial(snapshot, signal, async () => {
      await this.guarded(ctx, snapshot, signal, guard);
      const abilities = await this.require(snapshot, ctx, signal, ["agent/task/switch", "agent/task/run"]);
      await this.guarded(ctx, snapshot, signal, guard);
      const selected = await this.invoke(ctx, snapshot, signal, "agent/task/switch", { sessionId }, abilities, undefined, undefined, startGuard);
      this.selection(selected, sessionId);
      await this.guarded(ctx, snapshot, signal, guard);
      const result = await this.invoke(ctx, snapshot, signal, "agent/task/run", { task: input.text, ...encodeAttachments(input.attachments), ...(ctx.onInteraction && abilities.has("agent/session/interaction/respond") ? { interactionMode: "task-bound" } : {}) }, abilities, undefined, undefined, startGuard, onMessage);
      await this.guarded(ctx, snapshot, signal, guard);
      return this.completeInteractions(ctx, this.taskResult(result, sessionId), signal, guard, onMessage);
    });
  }

  private async completeInteractions(ctx: NativeTopicsContext, result: NativeTaskResult, signal: AbortSignal, guard?: NativeTopicsGuard, onMessage?: AgentRequest["onMessage"]): Promise<NativeTaskResult> {
    while (result.interaction && ctx.onInteraction) {
      const snapshot = this.snapshot(ctx);
      await this.guarded(ctx, snapshot, signal, guard);
      const response = await ctx.onInteraction(result);
      await this.guarded(ctx, snapshot, signal, guard);
      const abilities = await this.require(snapshot, ctx, signal, ["agent/session/interaction/respond"]);
      const value = await this.invoke(ctx, snapshot, signal, "agent/session/interaction/respond", { ...response }, abilities, undefined, undefined, undefined, onMessage);
      result = this.taskResult(value, response.sessionId);
    }
    return result;
  }

  async loadHistory(ctx: NativeTopicsContext, sessionId: string, signal: AbortSignal, guard: NativeTopicsGuard, startGuard: () => void): Promise<NativeReadResult> {
    if (!validText(sessionId, 512) || /[\u0000-\u001f\u007f]/.test(sessionId)) throw new Error("话题会话 ID 无效");
    const snapshot = this.snapshot(ctx);
    return this.serial(snapshot, signal, async () => {
      await this.guarded(ctx, snapshot, signal, guard);
      const abilities = await this.require(snapshot, ctx, signal, ["agent/task/switch", "agent/task/read"]);
      const selected = await this.invoke(ctx, snapshot, signal, "agent/task/switch", { sessionId }, abilities, undefined, undefined, startGuard);
      this.selection(selected, sessionId);
      await this.guarded(ctx, snapshot, signal, guard);
      const turns: NativeReadResult["turns"] = [], cursors = new Set<string>();
      let result: NativeReadResult, cursor: string | undefined, bytes = 0, truncated = false;
      let complete = true;
      const missingReasons = new Set<string>();
      do {
        result = this.readResult(await this.invoke(ctx, snapshot, signal, "agent/task/read", { sessionId, limit: 100, ...(cursor ? { cursor } : {}) }, abilities, undefined, undefined, startGuard), snapshot, sessionId, 100);
        await this.guarded(ctx, snapshot, signal, guard);
        complete &&= result.complete;
        for (const reason of result.missingReasons) missingReasons.add(reason);
        for (const turn of result.turns) {
          const size = Buffer.byteLength(JSON.stringify(turn));
          if (turns.length >= 200 || bytes + size > 600 * 1024) { truncated = true; break; }
          bytes += size;
          turns.push(turn);
        }
        cursor = result.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error("原生历史游标重复，请刷新后重试");
        if (cursor) cursors.add(cursor);
        if (truncated || turns.length >= 200) { truncated ||= !!cursor; break; }
      } while (cursor);
      if (truncated) missingReasons.add("历史较长，仅导入当前可读取部分。");
      return { ...result, turns, complete: complete && !truncated, missingReasons: [...missingReasons] };
    });
  }
  async read(ctx: NativeTopicsContext, sessionId: string, limit: number, cursor: string | undefined, signal: AbortSignal,
    guard?: NativeTopicsGuard, startGuard?: () => void): Promise<NativeReadResult> {
    const snapshot = this.snapshot(ctx);
    if (!validText(sessionId, 512) || /[\u0000-\u001f\u007f]/.test(sessionId)) throw new Error("话题会话 ID 无效");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("会话历史数量必须为 1 至 100");
    if (cursor !== undefined && (!validText(cursor, 4096) || /[\u0000-\u001f\u007f]/.test(cursor))) throw new Error("会话历史游标无效");
    return this.serial(snapshot, signal, async () => {
      await this.guarded(ctx, snapshot, signal, guard);
      const result = await this.invoke(ctx, snapshot, signal, "agent/task/read", {
        sessionId, limit, ...(cursor === undefined ? {} : { cursor }),
      }, await this.require(snapshot, ctx, signal, ["agent/task/read"]), undefined, undefined, startGuard);
      await this.guarded(ctx, snapshot, signal, guard);
      return this.readResult(result, snapshot, sessionId, limit);
    });
  }

  async changes(ctx: NativeTopicsContext, sessionId: string, limit: number, cursor: string | undefined, signal: AbortSignal,
    guard?: NativeTopicsGuard, startGuard?: () => void): Promise<NativeChangesResult> {
    const snapshot = this.snapshot(ctx);
    if (!validText(sessionId, 512) || /[\u0000-\u001f\u007f]/.test(sessionId)) throw new Error("话题会话 ID 无效");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("会话增量数量必须为 1 至 100");
    if (cursor !== undefined && (!validText(cursor, 4096) || /[\u0000-\u001f\u007f]/.test(cursor))) throw new Error("会话增量游标无效");
    return this.serial(snapshot, signal, async () => {
      await this.guarded(ctx, snapshot, signal, guard);
      const result = await this.invoke(ctx, snapshot, signal, "agent/session/changes", {
        sessionId, limit, ...(cursor === undefined ? {} : { cursor }),
      }, await this.require(snapshot, ctx, signal, ["agent/session/changes"]), undefined, undefined, startGuard);
      await this.guarded(ctx, snapshot, signal, guard);
      return this.changesResult(result, snapshot, sessionId, limit);
    });
  }

  async interrupt(ctx: NativeTopicsContext, requestId: string, signal: AbortSignal, guard: NativeTopicsGuard): Promise<{ sessionId: string; interrupted: boolean }> {
    const snapshot = this.snapshot(ctx);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(requestId)) throw new Error("原请求编号无效");
    await this.guarded(ctx, snapshot, signal, guard);
    const abilities = await this.require(snapshot, ctx, signal, ["agent/task/interrupt"]);
    const result = await this.invoke(ctx, snapshot, signal, "agent/task/interrupt", { requestId }, abilities);
    await this.guarded(ctx, snapshot, signal, guard);
    if (!record(result) || !exactKeys(result, ["sessionId", "interrupted"]) || !validText(result.sessionId, 512) || typeof result.interrupted !== "boolean") throw new Error("原任务中断未返回可确认的会话");
    return { sessionId: result.sessionId as string, interrupted: result.interrupted };
  }

  async call(ctx: NativeTopicsContext, path: string, params: unknown, signal: AbortSignal, guard?: NativeTopicsGuard, beforeStart?: () => void | Promise<void>, expiresAt?: number, startGuard?: () => void): Promise<unknown> {
    const snapshot = this.snapshot(ctx);
    if (typeof path !== "string" || !/^[a-z0-9]+(?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9]+(?:[a-z0-9._-]*[a-z0-9])?)+$/.test(path)) throw new Error("Ability 路径无效");
    if (!record(params)) throw new Error("Ability 参数必须为对象");
    return this.serial(snapshot, signal, async () => {
      await this.guarded(ctx, snapshot, signal, guard);
      const abilities = await this.require(snapshot, ctx, signal, [path]);
      await this.guarded(ctx, snapshot, signal, guard);
      const result = await this.invoke(ctx, snapshot, signal, path, params, abilities, beforeStart, expiresAt, startGuard);
      await this.guarded(ctx, snapshot, signal, guard);
      return result;
    });
  }

  /** Owner 当前话题的控制命令不能排在该话题的长任务之后。 */
  async codexFiles(ctx: NativeTopicsContext, sessionId: string, text: string, signal: AbortSignal, guard: NativeTopicsGuard): Promise<NativeTaskResult> {
    const snapshot = this.snapshot(ctx);
    if (snapshot.agentPlugin !== "codex-tunnel" || !validText(sessionId, 512) || !validText(text, 60_000)) throw new Error("Codex 文件交付上下文无效");
    await this.guarded(ctx, snapshot, signal, guard);
    const abilities = await this.require(snapshot, ctx, signal, ["agent/session/files"]);
    // 正文回调仍在原任务内，文件交付不能排到原任务结束之后。
    const result = await this.invoke(ctx, snapshot, signal, "agent/session/files", { sessionId, text }, abilities);
    await this.guarded(ctx, snapshot, signal, guard);
    return this.taskResult(result, sessionId);
  }

  /** Owner 当前话题的控制命令不能排在该话题的长任务之后。 */
  async codexEvents(ctx: NativeTopicsContext, sessionId: string, cursor: string | undefined, signal: AbortSignal, guard: NativeTopicsGuard): Promise<CodexEventPage> {
    const snapshot = this.snapshot(ctx);
    if (snapshot.agentPlugin !== "codex-tunnel" || !validText(sessionId, 512)) throw new Error("Codex 事件上下文无效");
    await this.guarded(ctx, snapshot, signal, guard);
    const abilities = await this.require(snapshot, ctx, signal, ["agent/session/events"]);
    let result: unknown;
    for (let retryMs = 1500;; retryMs = Math.min(retryMs * 2, 60_000)) {
      await this.guarded(ctx, snapshot, signal, guard);
      try {
        result = await abortable(this.invoke(ctx, snapshot, signal, "agent/session/events", { sessionId, ...(cursor === undefined ? {} : { cursor }) }, abilities), signal);
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (!isCodexEventReadTimeout(error)) throw error;
        if (retryMs === 1500) this.context.logger.info("Codex 事件读取超时，保留游标后重试", { providerAid: ctx.providerAid, sessionId, cursor });
        // 等原调用返回超时再重试，避免本地超时留下并行的原生读取。
        await delay(retryMs, undefined, { signal });
      }
    }
    await this.guarded(ctx, snapshot, signal, guard);
    if (!record(result) || !exactKeys(result, ["sessionId", "cursor", "events", "goalStatus", "running"]) || result.sessionId !== sessionId || !validText(result.cursor, 128) || typeof result.running !== "boolean"
      || !["none", "active", "paused", "blocked", "usageLimited", "budgetLimited", "complete", "unknown"].includes(String(result.goalStatus))
      || !Array.isArray(result.events) || result.events.length > 500 || result.events.some(event => !record(event) || !exactKeys(event, ["type", "text", "toolCall"])
        || !["text", "user", "input", "status", "error", "tool"].includes(String(event.type)) || typeof event.text !== "string" || event.text.length > 60_000
        || (event.type === "tool" ? !isToolCall(event.toolCall) : event.toolCall !== undefined))) throw new Error("Codex 事件返回的线程、游标或正文无效");
    return result as unknown as CodexEventPage;
  }

  /** Owner 当前话题的控制命令不能排在该话题的长任务之后。 */
  async sessionControl(ctx: NativeTopicsContext, sessionId: string,
    command: { action: "status" | "stop" } | { action: "exit"; force: boolean } | { action: "goal"; goalAction: "get" | "set" | "edit" | "pause" | "resume" | "complete" | "clear"; objective?: string },
    signal: AbortSignal, guard: NativeTopicsGuard, startGuard: () => void): Promise<string> {
    const snapshot = this.snapshot(ctx);
    if (!["codex-tunnel", "cc-tunnel"].includes(snapshot.agentPlugin) || command.action === "goal" && snapshot.agentPlugin !== "codex-tunnel" || !validText(sessionId, 512) || /[\u0000-\u001f\u007f]/.test(sessionId)) throw new Error("Codex 会话控制上下文无效");
    const path = `agent/session/${command.action}`;
    await this.guarded(ctx, snapshot, signal, guard);
    const abilities = await this.require(snapshot, ctx, signal, [path]);
    await this.guarded(ctx, snapshot, signal, guard);
    const params = { sessionId, ...(command.action === "exit" ? { force: command.force } : command.action === "goal"
      ? { action: command.goalAction, ...(command.objective === undefined ? {} : { objective: command.objective }) } : {}) };
    const result = await this.invoke(ctx, snapshot, signal, path, params, abilities, undefined, undefined, startGuard);
    await this.guarded(ctx, snapshot, signal, guard);
    if (!record(result) || !exactKeys(result, ["sessionId", "text"]) || result.sessionId !== sessionId || !validText(result.text, 60_000)) throw new Error("Codex 会话控制返回的线程或正文无效");
    return result.text as string;
  }

  private snapshot(ctx: NativeTopicsContext): NativeTopicsContext {
    if (!record(ctx) || typeof ctx.agentPlugin !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(ctx.agentPlugin)) throw new Error("AUN 话题 Agent 插件上下文无效");
    if (typeof ctx.providerAid !== "string" || !AID_PATTERN.test(ctx.providerAid)) throw new Error("AUN 话题 Provider AID 无效");
    if (typeof ctx.callerAid !== "string" || !AID_PATTERN.test(ctx.callerAid)) throw new Error("缺少有效的 AUN Peer 调用者 AID");
    if (typeof ctx.association !== "string" || ctx.association.length > 512 || /[\u0000-\u001f\u007f]/.test(ctx.association)) throw new Error("AUN 话题绑定关联无效");
    return { agentPlugin: ctx.agentPlugin, providerAid: ctx.providerAid, callerAid: ctx.callerAid, association: ctx.association, ...(ctx.requestId ? { requestId: ctx.requestId } : {}), ...(ctx.aunExecution ? { aunExecution: ctx.aunExecution } : {}), ...(ctx.onInteraction ? { onInteraction: ctx.onInteraction } : {}) };
  }

  private async guarded(ctx: NativeTopicsContext, snapshot: NativeTopicsContext, signal: AbortSignal, guard?: NativeTopicsGuard): Promise<void> {
    signal.throwIfAborted();
    if (ctx.agentPlugin !== snapshot.agentPlugin || ctx.providerAid !== snapshot.providerAid || ctx.callerAid !== snapshot.callerAid || ctx.association !== snapshot.association || ctx.requestId !== snapshot.requestId || ctx.aunExecution !== snapshot.aunExecution || ctx.onInteraction !== snapshot.onInteraction) throw new Error("AUN 话题上下文或绑定关联已变化");
    await guard?.();
    signal.throwIfAborted();
    if (ctx.agentPlugin !== snapshot.agentPlugin || ctx.providerAid !== snapshot.providerAid || ctx.callerAid !== snapshot.callerAid || ctx.association !== snapshot.association || ctx.requestId !== snapshot.requestId || ctx.aunExecution !== snapshot.aunExecution || ctx.onInteraction !== snapshot.onInteraction) throw new Error("AUN 话题上下文或绑定关联已变化");
  }

  private serial<T>(ctx: NativeTopicsContext, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const key = JSON.stringify([ctx.agentPlugin, ctx.providerAid, ctx.callerAid]);
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = previous.catch(() => undefined).then(() => new Promise<void>(resolve => { release = resolve; }));
    this.queues.set(key, current);
    const operation = (async () => {
      await previous.catch(() => undefined);
      try { return await work(); }
      finally {
        release();
        if (this.queues.get(key) === current) this.queues.delete(key);
      }
    })();
    const settled = operation.then(() => undefined, () => undefined);
    void settled;
    return abortable(operation, signal);
  }

  private async list(snapshot: NativeTopicsContext, ctx: NativeTopicsContext, signal: AbortSignal): Promise<Set<string>> {
    signal.throwIfAborted();
    if (!this.context.listPluginAbilities) throw new Error("AUN 宿主不支持读取桌面 Agent 能力");
    let definitions: PluginAbilityDefinition[];
    try { definitions = await this.context.listPluginAbilities(snapshot.agentPlugin, snapshot.providerAid); }
    catch (error) { signal.throwIfAborted(); throw new Error(`读取桌面 Agent 能力失败：${errorMessage(error)}`); }
    signal.throwIfAborted();
    if (!Array.isArray(definitions)) throw new Error("桌面 Agent 能力列表结构无效");
    const paths = new Set<string>();
    for (const item of definitions) {
      if (!record(item) || typeof item.path !== "string" || paths.has(item.path)) throw new Error("桌面 Agent 能力列表结构无效或包含重复路径");
      paths.add(item.path);
    }
    if (ctx.agentPlugin !== snapshot.agentPlugin || ctx.providerAid !== snapshot.providerAid || ctx.callerAid !== snapshot.callerAid || ctx.association !== snapshot.association || ctx.requestId !== snapshot.requestId || ctx.aunExecution !== snapshot.aunExecution || ctx.onInteraction !== snapshot.onInteraction) throw new Error("AUN 话题上下文或绑定关联已变化");
    return paths;
  }

  private async require(snapshot: NativeTopicsContext, ctx: NativeTopicsContext, signal: AbortSignal, needed: readonly string[]): Promise<Set<string>> {
    const paths = await this.list(snapshot, ctx, signal);
    const missing = needed.filter(path => !paths.has(path));
    if (missing.length) throw new Error(`桌面 Agent 缺少所需能力：${missing.join("、")}`);
    if (!this.context.callPluginAbility) throw new Error("AUN 宿主不支持调用桌面 Agent 能力");
    return paths;
  }

  private readResult(value: unknown, snapshot: NativeTopicsContext, sessionId: string, limit: number): NativeReadResult {
    if (!record(value) || !exactKeys(value, ["session", "turns", "nextCursor", "scope", "complete", "missingReasons", "readAt"])
      || !record(value.session) || !exactKeys(value.session, ["id", "title", "updatedAt", ...(snapshot.agentPlugin === "cc-tunnel" ? ["cwd"] : [])])
      || value.session.id !== sessionId || typeof value.session.title !== "string"
      || value.session.updatedAt !== undefined && typeof value.session.updatedAt !== "string"
      || value.session.cwd !== undefined && !isNativeCwd(value.session.cwd)
      || !Array.isArray(value.turns) || value.turns.length > limit
      || value.nextCursor !== undefined && typeof value.nextCursor !== "string"
      || typeof value.complete !== "boolean" || !Array.isArray(value.missingReasons)
      || value.missingReasons.some(item => typeof item !== "string") || typeof value.readAt !== "string" || typeof value.scope !== "string") {
      throw new Error("桌面 Agent 会话历史结构、身份或数量无效");
    }
    const turns = value.turns.map(item => {
      if (!record(item) || !exactKeys(item, ["id", "role", "text", "time"])
        || (item.role !== "user" && item.role !== "assistant") || typeof item.text !== "string" || !item.text || item.text.length > 60_000
        || item.id !== undefined && typeof item.id !== "string" || item.time !== undefined && typeof item.time !== "string") throw new Error("桌面 Agent 会话历史消息结构无效");
      return { role: item.role as "user" | "assistant", text: item.text, ...(item.id === undefined ? {} : { id: item.id }), ...(item.time === undefined ? {} : { time: item.time }) };
    });
    return {
      sessionId, session: { id: sessionId, title: value.session.title, ...(value.session.updatedAt === undefined ? {} : { updatedAt: value.session.updatedAt }) }, turns,
      ...(value.nextCursor === undefined ? {} : { nextCursor: value.nextCursor }), complete: value.complete,
      missingReasons: value.missingReasons, readAt: value.readAt,
    };
  }

  private changesResult(value: unknown, snapshot: NativeTopicsContext, sessionId: string, limit: number): NativeChangesResult {
    if (!record(value) || !exactKeys(value, ["session", "changes", "cursor", "hasMore", "resetRequired", "truncatedBefore", "scope", "complete", "missingReasons", "readAt"])
      || !record(value.session) || !exactKeys(value.session, ["id", "title", "updatedAt", ...(snapshot.agentPlugin === "cc-tunnel" ? ["cwd"] : [])])
      || value.session.id !== sessionId || typeof value.session.title !== "string"
      || value.session.updatedAt !== undefined && typeof value.session.updatedAt !== "string"
      || value.session.cwd !== undefined && !isNativeCwd(value.session.cwd)
      || !Array.isArray(value.changes) || value.changes.length > limit || typeof value.cursor !== "string" || value.cursor.length > 4096
      || typeof value.hasMore !== "boolean" || typeof value.resetRequired !== "boolean" || typeof value.truncatedBefore !== "boolean"
      || typeof value.scope !== "string" || typeof value.complete !== "boolean" || !Array.isArray(value.missingReasons)
      || value.missingReasons.some(item => typeof item !== "string") || typeof value.readAt !== "string") throw new Error("桌面 Agent 会话增量结构、身份或数量无效");
    const changes = value.changes.map(item => {
      if (!record(item) || !exactKeys(item, ["sourceId", "blockIndex", "role", "text", "time"])
        || typeof item.sourceId !== "string" || !item.sourceId || item.sourceId.length > 512
        || typeof item.blockIndex !== "number" || !Number.isSafeInteger(item.blockIndex) || item.blockIndex < 0
        || (item.role !== "user" && item.role !== "assistant") || typeof item.text !== "string" || !item.text || item.text.length > 60_000
        || item.time !== undefined && typeof item.time !== "string") throw new Error("桌面 Agent 会话增量消息结构无效");
      return { sourceId: item.sourceId, blockIndex: item.blockIndex as number, role: item.role as "user" | "assistant", text: item.text,
        ...(item.time === undefined ? {} : { time: item.time }) };
    });
    return { sessionId, session: { id: sessionId, title: value.session.title, ...(value.session.updatedAt === undefined ? {} : { updatedAt: value.session.updatedAt }) }, changes,
      cursor: value.cursor, hasMore: value.hasMore, resetRequired: value.resetRequired, truncatedBefore: value.truncatedBefore, complete: value.complete,
      missingReasons: value.missingReasons, readAt: value.readAt };
  }

  private async invoke(ctx: NativeTopicsContext, snapshot: NativeTopicsContext, signal: AbortSignal,
    path: string, params: Record<string, unknown>, abilities: Set<string>, beforeStart?: () => void | Promise<void>, expiresAt?: number, startGuard?: () => void, onMessage?: AgentRequest["onMessage"]): Promise<unknown> {
    if (!abilities.has(path)) throw new Error(`桌面 Agent 未声明能力：${path}`);
    signal.throwIfAborted();
    if (ctx.agentPlugin !== snapshot.agentPlugin || ctx.providerAid !== snapshot.providerAid || ctx.callerAid !== snapshot.callerAid || ctx.association !== snapshot.association || ctx.requestId !== snapshot.requestId || ctx.aunExecution !== snapshot.aunExecution || ctx.onInteraction !== snapshot.onInteraction) throw new Error("AUN 话题上下文或绑定关联已变化");
    const aunExecution = snapshot.aunExecution ?? (snapshot.requestId && snapshot.callerAid && ["agent/task/run", "agent/session/run"].includes(path)
      ? this.context.issueAunExecutionContext?.(snapshot.agentPlugin, { providerAid: snapshot.providerAid, callerAid: snapshot.callerAid, requestId: snapshot.requestId }) : undefined);
    const requestId = aunLogId(snapshot.requestId);
    const trace = { traceId: requestId, requestId, aid: snapshot.providerAid, peer: snapshot.callerAid, agentPlugin: snapshot.agentPlugin, abilityPath: path };
    const startedAt = Date.now();
    if (requestId) this.context.logger.info("AUN 原生 Agent 能力调用开始", { ...trace, stage: "调用原生能力" });
    let result: unknown;
    try {
      result = await this.context.callPluginAbility!(snapshot.agentPlugin, path, params, {
        providerAid: snapshot.providerAid, callerAid: snapshot.callerAid, signal,
        ...(requestId ? { diagnosticRequestId: requestId } : {}),
        ...(aunExecution ? { aunExecution } : {}),
        ...(onMessage ? { onMessage } : {}),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        beforeStart: async () => { signal.throwIfAborted(); startGuard?.(); signal.throwIfAborted(); await beforeStart?.(); signal.throwIfAborted(); },
      });
    } catch (error) {
      const code = record(error) && typeof error.code === "string" ? error.code : undefined;
      if (requestId) this.context.logger.warn("AUN 原生 Agent 能力调用失败", { ...trace, stage: "原生能力返回错误", durationMs: Date.now() - startedAt,
        errorCode: aunLogId(code), aborted: signal.aborted });
      signal.throwIfAborted();
      if (snapshot.agentPlugin === "doubao" && path === "agent/task/new" && error instanceof Error
        && (code === "DOUBAO_DRAFT_PENDING" || error.message === doubaoDraftRejection && code === undefined)) {
        throw new NativeTaskNotStartedError("豆包输入框有未发送草稿，本次未创建会话或发送任务；请先在桌面保存或处理草稿，再在原话题发送请求", { cause: error });
      }
      throw Object.assign(new Error(`桌面 Agent 能力 ${path} 调用失败：${errorMessage(error)}`, { cause: error }), code ? { code } : {});
    }
    signal.throwIfAborted();
    if (ctx.agentPlugin !== snapshot.agentPlugin || ctx.providerAid !== snapshot.providerAid || ctx.callerAid !== snapshot.callerAid || ctx.association !== snapshot.association || ctx.requestId !== snapshot.requestId || ctx.aunExecution !== snapshot.aunExecution || ctx.onInteraction !== snapshot.onInteraction) throw new Error("AUN 话题上下文或绑定关联已变化");
    if (requestId) this.context.logger.info("AUN 原生 Agent 能力调用返回", { ...trace, stage: "原生能力返回", durationMs: Date.now() - startedAt });
    return result;
  }

  private selection(value: unknown, sessionId: string): void {
    if (!record(value) || !exactKeys(value, ["sessionId", "title"]) || value.sessionId !== sessionId || typeof value.title !== "string") throw new Error("桌面 Agent 切换后的话题身份不一致");
  }

  private nativePage(value: unknown, snapshot: NativeTopicsContext, limit: number): ThreadNativePage {
    if (!record(value) || !exactKeys(value, ["sessions", "scope", "complete", "missingReasons", "readAt", "nextCursor"])
      || !Array.isArray(value.sessions) || value.sessions.length > limit || typeof value.scope !== "string" || !value.scope.trim()
      || typeof value.complete !== "boolean" || !Array.isArray(value.missingReasons)
      || value.missingReasons.some(item => typeof item !== "string")
      || typeof value.readAt !== "string"
      || value.nextCursor !== undefined && typeof value.nextCursor !== "string") throw new Error("桌面 Agent 最近任务目录结构、范围或数量无效");
    const ids = new Set<string>();
    const sessions = value.sessions.flatMap(item => {
      if (!record(item) || !exactKeys(item, ["id", "title", "updatedAt", "updatedLabel", "active", ...(["codex-tunnel", "cc-tunnel"].includes(snapshot.agentPlugin) ? ["cwd"] : [])])
        || typeof item.id !== "string" || !item.id.trim() || item.id.length > 512 || /[\u0000-\u001f\u007f]/.test(item.id)
        || typeof item.title !== "string"
        || item.updatedAt !== undefined && typeof item.updatedAt !== "string"
        || item.updatedLabel !== undefined && typeof item.updatedLabel !== "string"
        || item.active !== undefined && typeof item.active !== "boolean") throw new Error("桌面 Agent 最近任务会话结构无效");
      if (item.cwd !== undefined && !isNativeCwd(item.cwd)) throw new Error("Codex 会话工作目录无效");
      if (ids.has(item.id)) return [];
      ids.add(item.id);
      return [{ id: item.id, title: item.title, ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }), ...(item.cwd === undefined ? {} : { cwd: item.cwd as string }) }];
    });
    return {
      agentPlugin: snapshot.agentPlugin, association: snapshot.association, sessions,
      complete: value.complete, missingReasons: value.missingReasons as string[], readAt: value.readAt,
      ...(value.nextCursor === undefined ? {} : { nextCursor: value.nextCursor as string }),
    };
  }

  private taskResult(value: unknown, sessionId: string): NativeTaskResult {
    if (!record(value) || !exactKeys(value, ["sessionId", "text", "attachments", "interaction"]) || value.sessionId !== sessionId
      || typeof value.text !== "string" || value.text.length > 60_000
      || value.attachments !== undefined && (!Array.isArray(value.attachments) || value.attachments.length < 1 || value.attachments.length > 8)) throw new Error("桌面 Agent 任务结果结构、话题身份或大小无效");
    const attachments = value.attachments?.map(item => {
      if (!record(item) || !exactKeys(item, ["owner_aid", "object_key", "filename", "content_type", "size_bytes", "sha256"])) throw new Error("桌面 Agent 附件引用结构无效");
      for (const field of ["owner_aid", "object_key", "filename", "content_type", "sha256"]) if (typeof item[field] !== "string" || !item[field]) throw new Error("桌面 Agent 附件引用字段无效");
      if (typeof item.size_bytes !== "number" || !Number.isSafeInteger(item.size_bytes) || item.size_bytes < 1) throw new Error("桌面 Agent 附件大小无效");
      parseAunAttachment(item);
      return item;
    });
    if (value.interaction !== undefined && (!isInteraction(value.interaction) || value.interaction.sessionId !== sessionId)) throw new Error("桌面 Agent 待确认快照无效");
    if (!value.text.trim() && !value.attachments?.length && !value.interaction) throw new Error("桌面 Agent 任务未返回文字或附件，也没有可用的待确认交互");
    return { sessionId, text: value.text, ...(attachments ? { attachments } : {}), ...(value.interaction ? { interaction: value.interaction as AgentInteraction } : {}) };
  }
}

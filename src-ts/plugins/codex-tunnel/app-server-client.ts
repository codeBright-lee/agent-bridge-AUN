import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import { stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { connectWindowsSocket } from "./windows-socket";
import { asyncInteraction, asyncQuestionReplies, interactionAnswer, interactionPrompt, type CodexInteraction } from "./interaction";
import type { AgentRequest, AgentToolCall } from "../../agent";
import { codexToolEvent } from "./tool-events";

const WebSocket = require("ws");
export type GoalStatus = "none" | "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete" | "unknown";
export interface LoadedThread { id: string; cwd?: string; title?: string; updatedAt?: string; rolloutPath?: string; status?: { type: string; activeFlags?: string[] }; goalStatus?: GoalStatus }
export interface CodexAppServerOptions { socketPath: string; timeoutMs?: number; clientVersion?: string; terminalPid?: number; onThreadActivity?: (threadId: string) => void; onReconnect?: (attempt: number, error?: Error) => void }
export interface TurnReply { threadId: string; turnId: string; text: string; status: string }
export interface ThreadSettings { threadId: string; cwd: string; busy: boolean }
interface Pending { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
interface ActiveTurn { threadId: string; clientId: string; turnId?: string; queueId?: string; items: Map<string, string>; toolEvents: Array<{ call: AgentToolCall; textLength?: number }>; toolStates: Map<string, AgentToolCall>; precedingClients: Set<string>; precedingTurns: Map<string, Map<string, string>>; precedingReplies: string[]; status?: string; failure?: Error; wake?: () => void; inputs: Map<string | number, CodexInteraction>; questionIds: Set<string>; waiting?: boolean; returned?: number; progressAt: number }
export interface CodexThreadEvent { type: "text" | "user" | "input" | "status" | "error" | "tool"; text: string; toolCall?: AgentToolCall }
interface ThreadEvents { epoch: string; next: number; events: CodexThreadEvent[]; items: Map<string, string>; users: Set<string>; inputs: Map<string | number, CodexInteraction>; questionIds: Set<string>; resolvedInput?: boolean; ended?: boolean }
export class CodexAppServerError extends Error {
  constructor(readonly code: string, message: string, options?: { cause?: unknown }) { super(`${code}：${message}`, options); this.name = "CodexAppServerError"; }
}
const errorOf = (value: unknown) => value instanceof Error ? value : new Error(String(value));
export interface CodexModelSnapshot {
  model: string | null;
  effort: string | null;
  provider: string | null;
  models: Array<{ value: string; label: string; efforts: string[] }>;
  providers?: Array<{ id: string; name: string }>;
  writable?: boolean;
}
export interface CodexModelSelection { provider: string; model: string; effort: string | null }

function modelText(value: unknown): string | null {
  return typeof value === "string" && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() || null : null;
}

export class CodexAppServerClient {
  private socket?: any;
  private opening?: Promise<void>;
  private ready = false;
  private reconnecting?: Promise<void>;
  private readonly lifecycle = new AbortController();
  private readonly pending = new Map<number, Pending>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly freshThreads = new Set<string>();
  private readonly events = new Map<string, ThreadEvents>();
  private readonly pendingAnswers = new Map<string, CodexInteraction>();
  private nextId = 0;
  private identity?: string;
  readonly timeoutMs: number;
  constructor(private readonly options: CodexAppServerOptions) { this.timeoutMs = options.timeoutMs ?? 300_000; }
  connected(): boolean { return this.ready && this.socket?.readyState === WebSocket.OPEN; }
  getIdentity(): string { if (!this.identity) throw new Error("Codex socket 尚未验证"); return this.identity; }

  async connect(): Promise<void> {
    if (this.lifecycle.signal.aborted) throw new CodexAppServerError("CODEX_CLOSED", "Codex 插件连接已主动关闭");
    if (this.opening) return this.opening;
    if (this.connected()) return;
    this.opening ??= this.open().finally(() => { this.opening = undefined; });
    return this.opening;
  }
  private async open(): Promise<void> {
    this.ready = false;
    let stream: Duplex, identity: string;
    if (process.platform === "win32") {
      const result = await connectWindowsSocket(this.options.socketPath, this.options.terminalPid);
      stream = result.stream; identity = result.identity;
    } else {
      const info = await stat(this.options.socketPath);
      if (!info.isSocket() || (process.getuid && info.uid !== process.getuid())) throw new Error("CODEX_SOCKET_UNTRUSTED：Codex socket 不属于当前用户");
      stream = createConnection(this.options.socketPath);
      identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    }
    if (this.lifecycle.signal.aborted || this.identity && this.identity !== identity) {
      stream.on("error", () => {}); stream.destroy();
      if (this.lifecycle.signal.aborted) throw new CodexAppServerError("CODEX_CLOSED", "Codex 插件连接已主动关闭");
      throw new CodexAppServerError("CODEX_PROCESS_CHANGED", "原 Codex 进程或 socket 身份已变化，拒绝自动迁移会话");
    }
    const socket = new WebSocket("ws://localhost/", { createConnection: () => stream, handshakeTimeout: 15_000, maxPayload: 16 * 1024 * 1024 });
    this.socket = socket;
    socket.on("error", (error: Error) => this.disconnected(socket, error));
    socket.on("close", () => this.disconnected(socket, new CodexAppServerError("CODEX_DISCONNECTED", "原 Codex 连接已断开；已投递任务状态未知，不会自动重发")));
    socket.on("message", (data: Buffer) => {
      if (socket !== this.socket) return;
      try { this.receive(JSON.parse(data.toString())); }
      catch (error) { this.disconnected(socket, errorOf(error)); }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const opened = () => { cleanup(); resolve(); }; const failed = (error: Error) => { cleanup(); reject(error); }; const closed = () => failed(new Error("Codex WebSocket 握手前已关闭"));
        const cleanup = () => { socket.off("open", opened); socket.off("error", failed); socket.off("close", closed); };
        socket.once("open", opened); socket.once("error", failed); socket.once("close", closed);
      });
      await this.request("initialize", { clientInfo: { name: "agent_bridge_codex_tunnel", title: "Codex 进程通道", version: this.options.clientVersion ?? "1.0.0" }, capabilities: { experimentalApi: true } });
      await new Promise<void>((resolve, reject) => socket.send(JSON.stringify({ method: "initialized" }), (error?: Error) => error ? reject(error) : resolve()));
      if (this.lifecycle.signal.aborted || this.socket !== socket || socket.readyState !== WebSocket.OPEN) throw new CodexAppServerError("CODEX_DISCONNECTED", "Codex 初始化期间连接已关闭");
      this.identity = identity; this.ready = true;
    } catch (error) { socket.terminate(); throw error; }
  }
  private disconnected(socket: any, error: Error): void {
    if (socket !== this.socket) return;
    const wasReady = this.ready;
    this.ready = false; this.fail(error); socket.terminate();
    if (wasReady && !this.lifecycle.signal.aborted && !this.reconnecting) {
      this.reconnecting = this.reconnect().finally(() => { this.reconnecting = undefined; });
    }
  }
  private async reconnect(): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { await delay(attempt * 1000, undefined, { signal: this.lifecycle.signal }); }
      catch { return; }
      if (this.connected()) return;
      try { await this.connect(); }
      catch (error) {
        if (this.lifecycle.signal.aborted) return;
        this.options.onReconnect?.(attempt, errorOf(error));
        continue;
      }
      this.options.onReconnect?.(attempt);
      return;
    }
  }
  private receive(message: any): void {
    if (typeof message.id === "number" && !message.method) {
      const pending = this.pending.get(message.id); if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.error) pending.reject(new CodexAppServerError(`CODEX_RPC_${message.error.code}`, String(message.error.message)));
      else pending.resolve(message.result);
      return;
    }
    const activityThread = message.params?.threadId ?? (message.method === "thread/started" ? message.params?.thread?.id : undefined);
    if (typeof message.method === "string" && typeof activityThread === "string") this.options.onThreadActivity?.(activityThread);
    const pendingAnswer = this.pendingAnswers.get(message.params?.threadId);
    if (message.method === "turn/completed" && pendingAnswer?.params.turnId === message.params?.turn?.id) this.pendingAnswers.delete(message.params.threadId);
    this.captureEvent(message);
    const p = message.params, state = typeof p?.threadId === "string" ? this.active.get(p.threadId) : undefined;
    if (!state || p?.threadId !== state.threadId) return;
    if (this.resolveAsyncInputs(state.inputs, message)) {
      this.threadEvents(state.threadId);
      const log = this.events.get(state.threadId)!;
      log.resolvedInput = true;
      for (const id of state.questionIds) log.questionIds.add(id);
    }
    if (message.method === "serverRequest/resolved") {
      if (state.inputs.delete(p.requestId)) { const log = this.events.get(state.threadId); if (log) log.resolvedInput = true; }
      state.wake?.(); return;
    }
    if (message.method === "turn/started" && p.turn?.id === state.turnId) state.wake?.();
    if (message.method === "item/started" && p.item?.type === "userMessage" && p.item.clientId === state.clientId && !state.turnId) state.turnId = p.turnId;
    const turnId = p.turnId ?? p.turn?.id;
    if (message.method === "item/started" && p.item?.type === "userMessage" && state.precedingClients.delete(p.item.clientId)) state.precedingTurns.set(turnId, new Map());
    const preceding = state.precedingTurns.get(turnId);
    if ((!state.turnId || state.turnId !== turnId) && !preceding) return;
    state.progressAt = Date.now();
    const call = codexToolEvent(message.method, p);
    if (call) {
      if (state.toolStates.get(call.callId)?.status !== call.status) {
        state.toolStates.set(call.callId, call);
        state.toolEvents.push({ call, ...(!preceding ? { textLength: [...state.items.values()].join("\n\n").length } : {}) });
      }
    }
    if (typeof message.method === "string" && (typeof message.id === "string" || typeof message.id === "number")) {
      state.inputs.set(message.id, { id: message.id, method: message.method, params: p }); state.wake?.(); return;
    }
    const items = preceding ?? state.items;
    const question = message.method === "item/completed" ? asyncInteraction(p) : undefined;
    if (question) {
      if (!state.questionIds.has(String(question.id))) {
        state.questionIds.add(String(question.id)); state.inputs.set(question.id, question);
        const previous = items.get(p.item.id) ?? "", body = typeof p.item.text === "string" && p.item.text ? p.item.text : previous;
        items.set(p.item.id, [body, interactionPrompt(question)].filter(Boolean).join("\n\n"));
      }
      state.wake?.(); return;
    }
    if (message.method === "item/agentMessage/delta" && typeof p.itemId === "string" && typeof p.delta === "string") items.set(p.itemId, (items.get(p.itemId) ?? "") + p.delta);
    if (message.method === "item/completed" && p.item?.type === "agentMessage" && typeof p.item.text === "string") items.set(p.item.id, p.item.text);
    if (message.method === "turn/completed") {
      if (preceding) {
        const text = [...preceding.values()].join("\n\n").trim();
        state.precedingReplies.push(`原会话此前排队任务的结果：\n\n${text || p.turn.error?.message || `任务状态：${p.turn.status}`}`);
        state.precedingTurns.delete(turnId);
      } else {
        state.status = p.turn.status;
        if (p.turn.error) state.failure = new CodexAppServerError("CODEX_TURN_FAILED", p.turn.error.message ?? JSON.stringify(p.turn.error));
      }
    }
    state.wake?.();
  }
  threadEvents(threadId: string, cursor?: string): { cursor: string; events: CodexThreadEvent[] } {
    let log = this.events.get(threadId);
    if (!log) {
      if (cursor) throw new CodexAppServerError("CODEX_EVENTS_RESET", "Codex 事件连接已变化，持续同步将自动重新订阅；可用 /hs 核对遗漏正文");
      if (this.events.size >= 100) {
        const ended = [...this.events].find(([, value]) => value.ended);
        if (!ended) throw new Error("Codex 后台订阅已达 100 个线程上限");
        this.events.delete(ended[0]);
      }
      log = { epoch: randomUUID(), next: 0, events: [], items: new Map(), users: new Set(), inputs: new Map(), questionIds: new Set() }; this.events.set(threadId, log);
    }
    const position = cursor === undefined ? log.next : Number(cursor.slice(log.epoch.length + 1));
    if (cursor !== undefined && (!cursor.startsWith(`${log.epoch}:`) || !/^\d+$/.test(cursor.slice(log.epoch.length + 1))
      || !Number.isSafeInteger(position) || position < log.next - log.events.length || position > log.next)) throw new CodexAppServerError("CODEX_EVENTS_RESET", "Codex 事件游标已失效，持续同步将自动重新订阅；请用 /hs 核对遗漏正文");
    return { cursor: `${log.epoch}:${log.next}`, events: log.events.slice(position - (log.next - log.events.length)) };
  }
  async subscribeThread(threadId: string): Promise<void> {
    if (!this.freshThreads.has(threadId)) await this.request("thread/resume", { threadId, excludeTurns: true });
  }
  releaseThreadEvents(threadId: string): void { const log = this.events.get(threadId); if (log) log.ended = true; }
  private captureEvent(message: any): void {
    const p = message.params, threadId = p?.threadId, log = this.events.get(threadId);
    if (!log) return;
    if (this.resolveAsyncInputs(log.inputs, message)) log.resolvedInput = true;
    if (message.method === "serverRequest/resolved" && log.inputs.delete(p.requestId)) log.resolvedInput = true;
    const active = this.active.get(threadId), turnId = p.turnId ?? p.turn?.id;
    if (active && p.item?.type === "userMessage" && active.clientId === p.item.clientId) return;
    if (active?.turnId && active.turnId === turnId || active?.precedingTurns.has(turnId)) return;
    const append = (type: CodexThreadEvent["type"], text: string, toolCall?: AgentToolCall) => {
      log.events.push({ type, text, ...(toolCall ? { toolCall } : {}) }); log.next++;
      if (log.events.length > 500) log.events.shift();
    };
    if (message.method === "turn/started") { log.ended = false; if (log.items.size) append("text", "\n\n"); log.items.clear(); log.users.clear(); append("status", "Codex 正在执行任务"); }
    if (["item/started", "item/completed"].includes(message.method) && p.item?.type === "userMessage" && typeof p.item.id === "string" && !log.users.has(p.item.id)) {
      const text = (Array.isArray(p.item.content) ? p.item.content : []).filter((item: any) => item?.type === "text" && typeof item.text === "string").map((item: any) => item.text).join("\n");
      if (text.trim()) {
        const replies = asyncQuestionReplies(text);
        log.users.add(p.item.id); append("user", replies.length ? replies.map(q => `> ${q.question}\n\n${q.answer}`).join("\n\n") : text);
      }
    }
    if (message.method === "item/reasoning/textDelta" || message.method === "item/reasoning/summaryTextDelta") return;
    const call = codexToolEvent(message.method, p);
    if (call) { append("tool", call.summary, call); return; }
    const question = message.method === "item/completed" ? asyncInteraction(p) : undefined;
    if (question) {
      if (!log.questionIds.has(String(question.id))) {
        log.questionIds.add(String(question.id)); log.inputs.set(question.id, question); log.resolvedInput = false;
        const previous = log.items.get(p.item.id) ?? "", body = typeof p.item.text === "string" && p.item.text ? p.item.text : previous;
        if (body.startsWith(previous)) { if (body.length > previous.length) append("text", body.slice(previous.length)); }
        else append("error", "Codex 改写了已回传正文，请用 /hs 核对原生历史");
        log.items.set(p.item.id, body);
        append("input", interactionPrompt(question));
      }
      return;
    }
    if (message.method === "item/agentMessage/delta" && typeof p.delta === "string" && typeof p.itemId === "string") {
      if (!log.items.has(p.itemId) && log.items.size) append("text", "\n\n");
      log.items.set(p.itemId, (log.items.get(p.itemId) ?? "") + p.delta); append("text", p.delta);
    }
    if (message.method === "item/completed" && p.item?.type === "agentMessage" && typeof p.item.text === "string") {
      const previous = log.items.get(p.item.id) ?? "";
      if (!log.items.has(p.item.id) && log.items.size) append("text", "\n\n");
      if (p.item.text.startsWith(previous)) { if (p.item.text.length > previous.length) append("text", p.item.text.slice(previous.length)); }
      else append("error", "Codex 改写了已回传正文，请用 /hs 核对原生历史");
      log.items.set(p.item.id, p.item.text);
    }
    if (message.method === "turn/completed") append(p.turn?.error ? "error" : "status", p.turn?.error?.message ?? `Codex 本轮${p.turn?.status === "completed" ? "完成，目标状态继续由 Codex 管理" : `结束：${p.turn?.status}`}`);
    if (message.method === "error") append("error", p.error?.message ?? "Codex 后台执行发生错误");
    if (typeof message.method === "string" && (typeof message.id === "string" || typeof message.id === "number")) {
      if (log.inputs.has(message.id)) return;
      const input = { id: message.id, method: message.method, params: p };
      log.inputs.set(message.id, input); log.resolvedInput = false;
      append("input", interactionPrompt(input));
    }
  }
  private resolveAsyncInputs(inputs: Map<string | number, CodexInteraction>, message: any): boolean {
    const p = message.params;
    const text = ["item/started", "item/completed"].includes(message.method) && p.item?.type === "userMessage"
      ? (Array.isArray(p.item.content) ? p.item.content : []).filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n") : "";
    const answered = new Set(asyncQuestionReplies(text).map(q => q.questionItemId));
    let resolved = false;
    for (const [id, input] of inputs) {
      if (input.params.threadId !== p?.threadId || input.method !== "item/completed") continue;
      const ended = message.method === "turn/completed" && input.params.turnId === p.turn?.id;
      const remaining = input.params.questions.filter((q: any) => !answered.has(q.id) && !answered.has(input.params.item.id));
      if (ended || remaining.length !== input.params.questions.length) {
        if (ended || !remaining.length) inputs.delete(id);
        else input.params.questions = remaining;
        resolved = true;
      }
    }
    return resolved;
  }
  private async respondToInput(input: CodexInteraction, answer: unknown): Promise<void> {
    const threadId = input.params.threadId;
    // 连接失败也保留未确认的答案，防止重连后的选择被重发或排成新任务。
    this.pendingAnswers.set(threadId, input);
    try {
      if (typeof answer === "string") {
        await this.request("turn/steer", { threadId, expectedTurnId: input.params.turnId, input: [{ type: "text", text: answer, textElements: [] }] });
      } else await new Promise<void>((resolve, reject) => this.socket.send(JSON.stringify({ id: input.id, result: answer }), (error?: Error) => error ? reject(error) : resolve()));
      this.pendingAnswers.delete(threadId);
    } catch (error) {
      if (error instanceof CodexAppServerError && /^CODEX_RPC_-\d+$/.test(error.code)) this.pendingAnswers.delete(threadId);
      throw error;
    }
  }
  private handoffAsyncTurn(state: ActiveTurn): void {
    this.threadEvents(state.threadId);
    const log = this.events.get(state.threadId)!;
    for (const [id, text] of state.items) log.items.set(id, text);
    for (const [id, input] of state.inputs) log.inputs.set(id, input);
    for (const id of state.questionIds) log.questionIds.add(id);
    log.resolvedInput = false;
    // 异步提问后 Codex 仍会继续执行，后续事件交给原话题的持续订阅，避免留在无人消费的等待状态。
    this.active.delete(state.threadId);
  }
  async request(method: string, params: unknown, timeoutMs = 15_000, signal?: AbortSignal): Promise<any> {
    const socket = this.socket, deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      if (socket !== this.socket) throw new CodexAppServerError("CODEX_DISCONNECTED", `请求 ${method} 的原连接已变化，不会跨连接重发`);
      try { return await this.requestOnce(method, params, Math.max(1, deadline - Date.now())); }
      catch (error) {
        // -32001 明确表示请求未被接收；超时、断线和其它错误均不能据此重发写操作。
        if (!(error instanceof CodexAppServerError) || error.code !== "CODEX_RPC_-32001") throw error;
        const backoff = 250 * 2 ** attempt + Math.floor(Math.random() * 100);
        if (attempt >= 3 || Date.now() + backoff >= deadline) throw new CodexAppServerError(error.code, `请求 ${method} 遭原生服务过载拒绝，已重试 ${attempt} 次：${error.message}`, { cause: error });
        await delay(backoff, undefined, { signal });
      }
    }
  }
  private requestOnce(method: string, params: unknown, timeoutMs: number): Promise<any> {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN || !this.ready && method !== "initialize") return Promise.reject(new CodexAppServerError("CODEX_NOT_CONNECTED", "Codex socket 未连接"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CodexAppServerError("CODEX_RPC_TIMEOUT", `请求 ${method} 超时；若已投递则状态未知，不会自动重发`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }), (error?: Error) => { if (error) this.disconnected(socket, error); });
    });
  }
  async modelSnapshot(includeCatalog: boolean, signal: AbortSignal, providerId?: string): Promise<CodexModelSnapshot> {
    const deadline = Date.now() + 8000;
    const read = (method: string, params: object) => this.request(method, params, Math.max(1, deadline - Date.now()), signal);
    const { config } = await read("config/read", { includeLayers: false });
    let model = modelText(config?.model), effort = modelText(config?.model_reasoning_effort);
    let provider = providerId ?? modelText(config?.model_provider);
    let providers: CodexModelSnapshot["providers"];
    if (includeCatalog) {
      try {
        const result = await read("modelProvider/list", {});
        if (!Array.isArray(result?.data)) throw new Error("Codex 服务商目录格式无效");
        providers = result.data.slice(0, 100).flatMap((entry: any) => {
          const id = modelText(entry?.id), name = modelText(entry?.name);
          return id ? [{ id, name: name ?? id }] : [];
        });
        provider ??= modelText(result.defaultProviderId);
        if (providerId && providerId !== modelText(config?.model_provider) && !(providers ?? []).some(item => item.id === providerId)) throw new Error("Codex 服务商不在原生目录中");
      } catch (error) {
        if (!(error instanceof CodexAppServerError) || error.code !== "CODEX_RPC_-32601") throw error;
      }
    }
    if (providerId !== undefined && providerId !== modelText(config?.model_provider)) { model = null; effort = null; }
    const models = new Map<string, CodexModelSnapshot["models"][number]>();
    if (includeCatalog || !model || !effort) {
      let cursor: string | null = null;
      const defaults = new Map<string, string>();
      try {
        for (let page = 0; page < 4 && models.size < 100; page++) {
          const result = await read("model/list", { limit: 100, includeHidden: false, ...(providerId ? { modelProvider: providerId } : {}), ...(cursor ? { cursor } : {}) });
          if (!Array.isArray(result?.data)) break;
          for (const entry of result.data.slice(0, 100)) {
            const value = modelText(entry?.model) ?? modelText(entry?.id);
            if (!value || entry?.hidden === true || models.has(value)) continue;
            const defaultEffort = modelText(entry.defaultReasoningEffort);
            if (defaultEffort) defaults.set(value, defaultEffort);
            if (!model && entry.isDefault === true) model = value;
            const rawEfforts: Array<{ reasoningEffort?: unknown } | null> = Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts.slice(0, 20) : [];
            const efforts = rawEfforts.map(option => modelText(option?.reasoningEffort)).filter((effort): effort is string => effort !== null);
            models.set(value, { value, label: modelText(entry.displayName) ?? value, efforts: [...new Set(efforts)] });
            if (models.size === 100) break;
          }
          if (!result.nextCursor || typeof result.nextCursor !== "string" || result.nextCursor.length > 4096 || result.nextCursor === cursor) break;
          cursor = result.nextCursor;
        }
      } catch (error) { signal.throwIfAborted(); if (includeCatalog) throw error; }
      if (model) effort ??= defaults.get(model) ?? null;
    }
    signal.throwIfAborted();
    return { model, effort, provider, models: includeCatalog ? [...models.values()] : [], ...(providers ? { providers } : {}) };
  }

  async loadedThreads(includeGoal = false): Promise<LoadedThread[]> {
    await this.connect();
    const ids: string[] = []; let cursor: string | undefined;
    do {
      const result = await this.request("thread/loaded/list", { limit: 100, ...(cursor ? { cursor } : {}) });
      ids.push(...result.data); cursor = result.nextCursor ?? undefined;
    } while (cursor);
    const threads: Array<LoadedThread | undefined> = [];
    for (let offset = 0; offset < ids.length; offset += 4) threads.push(...await Promise.all(ids.slice(offset, offset + 4).map(async (id): Promise<LoadedThread | undefined> => {
      let result;
      try { result = await this.request("thread/read", { threadId: id, includeTurns: false }); }
      catch (error) {
        // 列举与读取之间线程可能退出，不能让无关线程阻断当前会话。
        if (error instanceof CodexAppServerError && error.code === "CODEX_RPC_-32600"
          && ["loaded", "found"].some(state => error.message === `CODEX_RPC_-32600：thread not ${state}: ${id}`)) return undefined;
        throw error;
      }
      const thread = result.thread ?? {};
      const title = thread.name || thread.title || thread.preview;
      const updatedAt = typeof thread.updatedAt === "number" ? new Date(thread.updatedAt * 1000).toISOString() : thread.updatedAt;
      return { id: thread.id, cwd: thread.cwd, ...(typeof title === "string" ? { title } : {}), ...(typeof updatedAt === "string" ? { updatedAt } : {}), ...(thread.status ? { status: thread.status } : {}), ...(includeGoal ? { goalStatus: await this.readGoalStatus(thread.id) } : {}) };
    })));
    return threads.filter((thread): thread is LoadedThread => thread !== undefined);
  }
  private async readGoalStatus(threadId: string): Promise<GoalStatus> {
    try {
      const result = await this.request("thread/goal/get", { threadId });
      if (result?.goal === null) return "none";
      const goal = result?.goal;
      if (!goal || goal.threadId !== threadId || !["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"].includes(goal.status)) return "unknown";
      return goal.status as GoalStatus;
    } catch { return "unknown"; }
  }
  async goalStatus(threadId: string): Promise<GoalStatus> { return this.readGoalStatus(threadId); }
  async startThread(options: { cwd?: string; serviceName?: string; model?: string; modelProvider?: string; config?: Record<string, unknown> }): Promise<LoadedThread> {
    await this.connect();
    const result = await this.request("thread/start", { ...options, approvalPolicy: "never", sandbox: "danger-full-access" });
    const thread = result?.thread;
    if (typeof thread?.id !== "string" || !thread.id.trim() || /[\u0000-\u001f\u007f]/.test(thread.id)) {
      throw new CodexAppServerError("CODEX_THREAD_CREATE_INVALID", "Codex 新建未返回有效线程 ID；创建状态未知，不会自动重试");
    }
    this.freshThreads.add(thread.id);
    return { id: thread.id, ...(typeof thread.cwd === "string" ? { cwd: thread.cwd } : {}),
      ...(typeof thread.name === "string" ? { title: thread.name } : {}),
      ...(typeof thread.path === "string" ? { rolloutPath: thread.path } : {}) };
  }
  async stopThread(threadId: string, force: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.connect();
    const read = async (includeTurns = false) => {
      signal?.throwIfAborted();
      const result = await this.request("thread/read", { threadId, includeTurns });
      if (result.thread?.id !== threadId || !["active", "idle", "notLoaded", "systemError"].includes(result.thread.status?.type)) {
        throw new CodexAppServerError("CODEX_EXIT_STATE_UNKNOWN", "无法确认原线程任务状态，未关闭终端");
      }
      return result.thread;
    };
    const thread = await read(), state = this.active.get(threadId);
    if (thread.status.type === "systemError") throw new CodexAppServerError("CODEX_EXIT_STATE_UNKNOWN", "原线程处于系统错误状态，未关闭终端");
    if (thread.status.type === "active" || state && !state.status) {
      if (!force) throw new CodexAppServerError("CODEX_BUSY", "当前话题任务运行中；如需中断并关闭，请发送 /exit force");
      const turns = state?.turnId || state?.queueId ? undefined : (await read(true)).turns;
      const turn = Array.isArray(turns) ? turns.find((item: any) => item.status === "inProgress") : undefined;
      const turnId = state?.turnId ?? turn?.id;
      signal?.throwIfAborted();
      if (turnId) await this.request("turn/interrupt", { threadId, turnId });
      else if (state?.queueId) await this.request("thread/queue/delete", { threadId, queuedSubmissionId: state.queueId });
      else throw new CodexAppServerError("CODEX_EXIT_STATE_UNKNOWN", "任务正在提交或无法确认任务 ID，未重复中断或关闭终端，请稍后重试");
      if (state) {
        state.failure = new CodexAppServerError("CODEX_EXIT_REQUESTED", "当前话题已由 Owner 请求中断并退出");
        state.wake?.();
        if (state.waiting) this.active.delete(threadId);
      }
      const deadline = Date.now() + 5000;
      for (;;) {
        if (["idle", "notLoaded"].includes((await read()).status.type)) break;
        if (Date.now() >= deadline) throw new CodexAppServerError("CODEX_EXIT_STATE_UNKNOWN", "已请求中断，但原任务尚未确认停止，未关闭终端");
        await delay(100);
      }
    }
  }
  async threadSettings(threadId: string): Promise<ThreadSettings> {
    await this.connect();
    const fresh = this.freshThreads.has(threadId);
    const result = fresh ? await this.request("thread/read", { threadId, includeTurns: false }) : await this.request("thread/resume", { threadId, excludeTurns: true });
    const cwd = fresh ? result.thread?.cwd : result.cwd;
    if (result.thread?.id !== threadId || typeof cwd !== "string" || !cwd) throw new CodexAppServerError("CODEX_CWD_UNAVAILABLE", "原 Codex 未返回当前线程的真实工作目录，请升级 Codex");
    return { threadId, cwd, busy: result.thread.status?.type !== "idle" };
  }
  async updateThreadCwd(threadId: string, cwd: string): Promise<void> {
    try { await this.request("thread/settings/update", { threadId, cwd }); }
    catch (error) {
      if (error instanceof CodexAppServerError && ["CODEX_RPC_-32601", "CODEX_RPC_-32600"].includes(error.code)) throw new CodexAppServerError("CODEX_CD_UNSUPPORTED", `当前 Codex 不支持原生目录切换，请升级 Codex；原始错误：${error.message}`, { cause: error });
      throw error;
    }
  }
  async startTurn(threadId: string, text: string, signal?: AbortSignal, onMessage?: AgentRequest["onMessage"], timeoutMs = this.timeoutMs, imagePaths: readonly string[] = [], selection?: CodexModelSelection): Promise<TurnReply> {
    signal?.throwIfAborted(); await this.connect();
    const pendingAnswer = this.pendingAnswers.get(threadId);
    if (pendingAnswer) {
      let thread: any;
      try { thread = (await this.request("thread/read", { threadId, includeTurns: true })).thread; }
      catch { /* 历史读取失败仍保留未知状态，不重发答案。 */ }
      signal?.throwIfAborted();
      if (thread?.id !== threadId || !Array.isArray(thread.turns)
        || !thread.turns.some((turn: any) => turn?.id === pendingAnswer.params.turnId && ["completed", "failed", "interrupted"].includes(turn.status))) {
        throw new CodexAppServerError("CODEX_INPUT_STATE_UNKNOWN", "原问题的答案提交结果尚未确认，请在 Codex 核对；本条未重发，也未作为新任务投递");
      }
      this.pendingAnswers.delete(threadId);
      this.threadEvents(threadId);
      const log = this.events.get(threadId)!;
      log.inputs.delete(pendingAnswer.id);
      this.active.get(threadId)?.inputs.delete(pendingAnswer.id);
      log.resolvedInput = true;
    }
    const previous = this.active.get(threadId), log = this.events.get(threadId), input = log?.inputs.values().next().value;
    if (imagePaths.length && (input || previous?.waiting || log?.resolvedInput)) throw new CodexAppServerError("CODEX_IMAGE_WAITING_INPUT", "原会话正在等待文字选择，请先完成选择，再发送图片；图片未投递");
    if (input) {
      let answer: unknown;
      try { answer = interactionAnswer(input, text); }
      catch (error) { return { threadId, turnId: input.params.turnId, status: "waitingForInput", text: `${errorOf(error).message}\n\n${interactionPrompt(input)}` }; }
      log!.resolvedInput = false;
      await this.respondToInput(input, answer);
      log!.inputs.delete(input.id);
      log!.resolvedInput = false;
      return { threadId, turnId: input.params.turnId, status: "submitted", text: "已提交你的选择，Codex 将继续原目标；后续正文返回本话题。" };
    }
    if (log?.resolvedInput && !previous?.inputs.size) {
      log.resolvedInput = false;
      return { threadId, turnId: "", status: "submitted", text: "原问题已在 Codex 处理，本条未作为新任务发送；如有新指令，请重新发送。" };
    }
    if (previous && !previous.waiting) throw new CodexAppServerError("CODEX_BUSY", `Codex 线程 ${threadId} 正在处理另一条消息`);
    const state: ActiveTurn = previous ?? { threadId, clientId: randomUUID(), items: new Map(), toolEvents: [], toolStates: new Map(), precedingClients: new Set(), precedingTurns: new Map(), precedingReplies: [], inputs: new Map(), questionIds: new Set(), progressAt: Date.now() };
    this.active.set(threadId, state); state.waiting = false;
    state.progressAt = Date.now(); let delivered = [...state.items.values()].join("\n\n").slice(0, state.returned ?? 0);
    let resumeQueue = false;
    const abort = () => { state.failure = errorOf(signal?.reason); state.wake?.(); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (previous) {
        if (state.failure) throw state.failure;
        const input = state.inputs.values().next().value;
        if (input) {
          let answer: unknown;
          try { answer = interactionAnswer(input, text); }
          catch (error) {
            state.waiting = true;
            return { threadId, turnId: input.params.turnId, status: "waitingForInput", text: `${errorOf(error).message}\n\n${interactionPrompt(input)}` };
          }
          // 回复原生请求，不把用户选择作为新任务再次投递。
          await this.respondToInput(input, answer);
          state.inputs.delete(input.id);
        }
      } else {
        if (!(await this.loadedThreads()).some(thread => thread.id === threadId)) throw new CodexAppServerError("CODEX_THREAD_OFFLINE", `原 Codex 线程未加载：${threadId}`);
        signal?.throwIfAborted();
        // 空线程尚未落盘，不能 resume；thread/start 已订阅事件，首条入队后会自然落盘。
        if (!this.freshThreads.has(threadId)) {
          // 重载后事件缓存为空，仍需读取真实 Goal 状态，避免把重试排到自动目标之后。
          const goal = await this.goalStatus(threadId);
          if (goal === "active") throw new CodexAppServerError("CODEX_GOAL_ACTIVE", "目标正在自动执行，请等待问题后回答；新任务请先用 /goal pause 暂停目标，并等当前轮结束，避免阻塞原生问题的回复");
          if (log && !["none", "unknown"].includes(goal)) {
            const read = await this.request("thread/read", { threadId, includeTurns: false });
            if (read.thread?.id !== threadId || read.thread.status?.type !== "idle") throw new CodexAppServerError("CODEX_GOAL_BUSY", "当前原生轮次尚未确认结束；暂停目标不代表中断当前轮，请等本轮完成或回答其问题后再发新任务");
          }
          const resumed = await this.request("thread/resume", { threadId, excludeTurns: true, approvalPolicy: "never", sandbox: "danger-full-access" }, 15_000, signal);
          // 只有原生明确报告空闲时才手动恢复队首；状态未知时不冒险抢占活动任务。
          resumeQueue = resumed.thread?.status?.type === "idle";
          await this.observePrecedingTurns(state, resumed.thread?.status?.type === "active");
        }
        if (selection) {
          // 恢复会话后再应用选择；默认配置热更新不会修改会话模型。
          const before = await this.request("thread/read", { threadId, includeTurns: false }, 10_000, signal);
          if (before.thread?.id !== threadId) throw new Error("Codex 模型切换的原线程未确认");
          if (before.thread.modelProvider && before.thread.modelProvider !== selection.provider) throw new Error("Codex 已有线程不能切换服务商，请为新服务商新建话题");
          await this.request("thread/settings/update", { threadId, model: selection.model, ...(selection.effort ? { effort: selection.effort } : {}) }, 10_000, signal);
          const verified = await this.request("thread/read", { threadId, includeTurns: false }, 10_000, signal);
          if (verified.thread?.id !== threadId || verified.thread.model !== selection.model || selection.effort && verified.thread.reasoningEffort !== selection.effort) throw new Error("Codex 原生模型设置未确认生效，本条任务未投递");
        }
        if (state.failure) throw state.failure;
        const queued = await this.request("thread/queue/add", { threadId, input: [{ type: "text", text, textElements: [] }, ...imagePaths.map(path => ({ type: "localImage", path }))], clientUserMessageId: state.clientId }, 15_000, signal);
        state.queueId = queued.queuedSubmission.id;
        // 中断会让 Codex 保留队列但停止自动派发；显式启动队首恢复旧消息，仍按 FIFO 等待本条 clientId。
        if (resumeQueue) await this.startQueuedIfIdle(threadId, signal);
        this.freshThreads.delete(threadId);
      }
      while (true) {
        while (state.toolEvents.length) {
          const { call, textLength } = state.toolEvents.shift()!;
          // 同批通知也按原始边界回传，不能把工具后的文字提前合入进度。
          if (textLength !== undefined) {
            const beforeTool = [...state.items.values()].join("\n\n").slice(0, textLength);
            if (!beforeTool.startsWith(delivered)) throw new CodexAppServerError("CODEX_REPLY_CHANGED", "Codex 改写了已经发送的正文，停止重复转发");
            if (beforeTool.length > delivered.length && onMessage) { await onMessage(beforeTool.slice(delivered.length)); delivered = beforeTool; }
          }
          await onMessage?.(call.summary, { toolCall: call });
        }
        while (state.precedingReplies.length) await onMessage?.(state.precedingReplies.shift()!, { delta: false });
        if (state.failure) throw state.failure;
        const full = [...state.items.values()].join("\n\n");
        if (!full.startsWith(delivered)) throw new CodexAppServerError("CODEX_REPLY_CHANGED", "Codex 改写了已经发送的正文，停止重复转发");
        if (full.length > delivered.length && onMessage) { await onMessage(full.slice(delivered.length)); delivered = full; continue; }
        if (state.status) {
          if (state.status !== "completed") throw new CodexAppServerError("CODEX_TURN_FAILED", `原 Codex 任务状态：${state.status}`);
          if (!full.trim() && !previous) throw new CodexAppServerError("CODEX_EMPTY_REPLY", "原 Codex 任务已完成但没有正文");
          return { threadId, turnId: state.turnId!, text: full.slice(state.returned ?? 0) || "Codex 原任务已完成。", status: state.status };
        }
        const input = state.inputs.values().next().value;
        if (input) {
          state.waiting = true;
          const text = [full.slice(state.returned ?? 0).trim(), input.method === "item/completed" && state.items.has(input.params.item.id) ? "" : interactionPrompt(input)].filter(Boolean).join("\n\n");
          state.returned = full.length;
          if (input.method === "item/completed") this.handoffAsyncTurn(state);
          return { threadId, turnId: input.params.turnId, text, status: "waitingForInput" };
        }
        const remaining = state.progressAt + timeoutMs - Date.now();
        if (remaining <= 0) throw new CodexAppServerError("CODEX_TURN_TIMEOUT", `等待原 Codex 新事件超时（连续 ${timeoutMs} 毫秒无进展），原任务可能仍在执行，任务状态未知`);
        await new Promise<void>(resolve => {
          const wake = () => { clearTimeout(timer); state.wake = undefined; resolve(); };
          const timer = setTimeout(wake, remaining); state.wake = wake;
          if (state.failure || state.status || state.inputs.size || state.toolEvents.length || state.precedingReplies.length) wake();
        });
      }
    } catch (error) {
      // 取消只作用于本次已识别任务，绝不停止原 CMD 或其他 turn。
      if (signal?.aborted && this.connected()) {
        if (state.turnId) await this.request("turn/interrupt", { threadId, turnId: state.turnId }).catch(() => {});
        else if (state.queueId) await this.request("thread/queue/delete", { threadId, queuedSubmissionId: state.queueId }).catch(() => {});
      }
      throw error;
    } finally { signal?.removeEventListener("abort", abort); if (!state.waiting && this.active.get(threadId) === state) this.active.delete(threadId); }
  }
  private async observePrecedingTurns(state: ActiveTurn, busy: boolean): Promise<void> {
    const threadId = state.threadId;
    // 只观察本线程已确认的队列和活动轮次，旧结果单独回传，不冒充本次答案。
    try {
      let cursor: string | undefined;
      do {
        const page = await this.request("thread/queue/list", { threadId, ...(cursor ? { cursor } : {}) });
        for (const item of page?.data ?? []) if (typeof item?.clientUserMessageId === "string") state.precedingClients.add(item.clientUserMessageId);
        cursor = typeof page?.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
      } while (cursor);
    } catch (error) {
      if (!(error instanceof CodexAppServerError) || error.code !== "CODEX_RPC_-32601") throw error;
    }
    if (!busy) return;
    try {
      const result = await this.request("thread/read", { threadId, includeTurns: true });
      for (const turn of result?.thread?.turns ?? []) {
        if (turn?.status !== "inProgress" || typeof turn.id !== "string") continue;
        state.precedingTurns.set(turn.id, new Map((turn.items ?? []).filter((item: any) => item.type === "agentMessage" && typeof item.text === "string").map((item: any) => [item.id, item.text])));
      }
    } catch (error) {
      if (!(error instanceof CodexAppServerError) || error.code !== "CODEX_RPC_-32601") throw error;
    }
  }
  private async startQueuedIfIdle(threadId: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.request("thread/queue/start", { threadId }, 15_000, signal);
    } catch (error) {
      const code = error instanceof CodexAppServerError ? error.code : "";
      // 自动派发已抢先启动、线程仍有活动，或队列已被消费都表示无需重复启动。
      if (!["CODEX_RPC_-32600", "CODEX_RPC_-32000"].includes(code)) throw error;
    }
  }
  close(): void { this.lifecycle.abort(); this.ready = false; this.fail(new CodexAppServerError("CODEX_CLOSED", "Codex 插件连接已关闭，原 CMD 保留")); this.socket?.terminate(); this.socket = undefined; }
  private fail(error: Error): void {
    this.freshThreads.clear();
    this.events.clear();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    for (const state of this.active.values()) { state.failure = error; state.wake?.(); }
  }
}

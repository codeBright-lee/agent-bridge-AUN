import type { AgentRequest, AgentResponse } from "../../agent";
import { abortable } from "../../agent";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";
import type { AgentAttachment } from "../../agent";
import type { Plugin, PluginAbility, PluginContext, PluginHealth } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";
import type { SessionHistoryProvider } from "../../session-history";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { ClaudeRunningSessionBridge, type ClaudeInteractiveSession, type ClaudeProcessPort } from "./running-sessions";
import { ClaudeSessionReader, type ClaudeSdkLoader } from "./session-reader";
import { ClaudeNewSessionStore, launchClaudeTerminal, parseClaudeTopicRoute, type ClaudeTerminalLauncher } from "./new-sessions";

export const manifest: PluginManifest = {
  id: "cc-tunnel", version: "1.0.4", displayName: "Claude Code 通道", type: "agent",
  entry: "dist/src-ts/plugins/cc-tunnel/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

const sessionIdSchema = { type: "string", minLength: 1, maxLength: 512 };
const taskSchema = { type: "string", minLength: 1, maxLength: 20_000 };
const attachmentSchema = { type: "object", required: ["kind", "filename", "contentType", "data"], properties: { kind: { type: "string", enum: ["image", "file"] }, filename: { type: "string", minLength: 1, maxLength: 256 }, contentType: { type: "string", minLength: 3, maxLength: 256 }, data: { type: "string", minLength: 4, maxLength: 45_000_000 } }, additionalProperties: false };
const pageFields = { scope: { type: "string" }, complete: { type: "boolean" }, missingReasons: { type: "array", items: { type: "string" } }, readAt: { type: "string" }, nextCursor: { type: "string", maxLength: 4096 } };
const changeSchema = { type: "object", required: ["sourceId", "blockIndex", "role", "text"], properties: { sourceId: { type: "string", minLength: 1, maxLength: 512 }, blockIndex: { type: "integer", minimum: 0 }, role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string", minLength: 1, maxLength: 60_000 }, time: { type: "string" } }, additionalProperties: false };
const aidPattern = /^[a-z0-9][a-z0-9-]{2,63}(?:\.[a-z0-9-]+)+$/i;
const peerHeader = /^\u001ecc-tunnel-peer:([^\r\n]+)\r?\n/;
const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DEFAULT_REPLY_TIMEOUT_MS = 10 * 60_000;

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

function decodeAttachments(value: unknown): AgentAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) throw new Error("Claude 附件参数无效");
  let total = 0;
  const items = value.map(item => {
    if (!record(item) || typeof item.kind !== "string" || typeof item.filename !== "string" || typeof item.contentType !== "string" || typeof item.data !== "string"
      || item.filename.length > 256 || item.contentType.length > 256 || !item.data.length || item.data.length > 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3)
      || item.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(item.data)) throw new Error("Claude 附件参数无效");
    total += item.data.length / 4 * 3 - (item.data.endsWith("==") ? 2 : item.data.endsWith("=") ? 1 : 0);
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("单条消息附件总大小不能超过 64 MiB");
    return { kind: item.kind as "image" | "file", filename: item.filename, contentType: item.contentType, data: new Uint8Array(Buffer.from(item.data, "base64")) };
  });
  validateAttachments(items);
  return items;
}

export class CcTunnelPlugin implements Plugin {
  readonly manifest = manifest;
  readonly attachmentInput = true;
  readonly abilities: readonly PluginAbility[] = [
    {
      definition: { path: "agent/task/recent", name: "最近 Claude 会话", summary: "只读列出明确配置的 Claude 项目中的用户会话，不启动或切换会话。", contract_revision: "1", params_schema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 }, cursor: { type: "string", minLength: 1, maxLength: 4096 } }, additionalProperties: false }, result_schema: { type: "object", required: ["sessions", "scope", "complete", "missingReasons", "readAt"], properties: { sessions: { type: "array", maxItems: 50, items: { type: "object", required: ["id", "title"], properties: { id: sessionIdSchema, title: { type: "string", maxLength: 4096 }, updatedAt: { type: "string" }, cwd: { type: "string", minLength: 1, maxLength: 4096 } }, additionalProperties: false } }, ...pageFields }, additionalProperties: false }, effects: ["state.read", "data.egress"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["limit", "cursor"]);
        this.assertAllowedPeer(context.callerAid);
        if (args.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor.length || args.cursor.length > 4096)) throw new Error("Claude 历史游标无效");
        context.signal.throwIfAborted();
        const limit = positive(args.limit, 20, 50);
        const port = this.requireProcessPort();
        const active = await port.listActive();
        const counts = new Map<string, number>();
        for (const session of active) counts.set(session.sessionId, (counts.get(session.sessionId) ?? 0) + 1);
        const ambiguous = new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id));
        const verified = await Promise.all(active.filter(session => !ambiguous.has(session.sessionId)).map(session => port.assertCurrent(session)));
        const result = await this.requireReader().listRecentSessions({ limit, ...(args.cursor === undefined ? {} : { cursor: args.cursor as string }) },
          verified.map(session => ({ ...session, title: this.activeSessionTitle(session) })), ambiguous);
        context.signal.throwIfAborted();
        const { supported: _supported, ...page } = result;
        return { ...page, scope: this.requireReader().scope };
      },
    },
    {
      definition: { path: "agent/task/read", name: "读取 Claude 会话", summary: "只读读取精确 Claude 会话中的最近主线程用户与助理文字，游标可向更早历史分页；工具和思考内容不会外发。", contract_revision: "1", params_schema: { type: "object", required: ["sessionId"], properties: { sessionId: sessionIdSchema, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", minLength: 1, maxLength: 4096 } }, additionalProperties: false }, result_schema: { type: "object", required: ["session", "turns", "scope", "complete", "missingReasons", "readAt"], properties: { session: { type: "object", required: ["id", "title"], properties: { id: sessionIdSchema, title: { type: "string", maxLength: 4096 }, updatedAt: { type: "string" }, cwd: { type: "string", minLength: 1, maxLength: 4096 } }, additionalProperties: false }, turns: { type: "array", maxItems: 100, items: { type: "object", required: ["role", "text"], properties: { id: { type: "string" }, role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string", maxLength: 60_000 }, time: { type: "string" } }, additionalProperties: false } }, ...pageFields }, additionalProperties: false }, effects: ["state.read", "data.egress"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["sessionId", "limit", "cursor"]);
        this.assertAllowedPeer(context.callerAid);
        if (typeof args.sessionId !== "string" || !args.sessionId.trim() || /[\u0000-\u001f\u007f]/.test(args.sessionId)) throw new Error("Claude 会话 ID 无效");
        if (args.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor.length || args.cursor.length > 4096)) throw new Error("Claude 历史游标无效");
        context.signal.throwIfAborted();
        const active = await this.historyActiveSession(args.sessionId);
        const result = await this.requireReader().readRecentSession({ sessionId: args.sessionId, limit: positive(args.limit, 20, 100), ...(args.cursor === undefined ? {} : { cursor: args.cursor as string }) }, active && { ...active, title: this.activeSessionTitle(active) });
        if (active) await this.requireProcessPort().assertCurrent(active);
        context.signal.throwIfAborted();
        const { supported: _supported, ...page } = result;
        return { ...page, scope: this.requireReader().scope };
      },
    },
    {
      definition: { path: "agent/session/changes", name: "读取 Claude 会话增量", summary: "按稳定源消息锚点读取已落盘的用户与助理文字增量；历史锚点变化时要求显式重建，不自动重发旧分支。", contract_revision: "1", params_schema: { type: "object", required: ["sessionId"], properties: { sessionId: sessionIdSchema, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", minLength: 1, maxLength: 4096 } }, additionalProperties: false }, result_schema: { type: "object", required: ["session", "changes", "cursor", "hasMore", "resetRequired", "truncatedBefore", "scope", "complete", "missingReasons", "readAt"], properties: { session: { type: "object", required: ["id", "title"], properties: { id: sessionIdSchema, title: { type: "string", maxLength: 4096 }, updatedAt: { type: "string" } }, additionalProperties: false }, changes: { type: "array", maxItems: 100, items: changeSchema }, cursor: { type: "string", maxLength: 4096 }, hasMore: { type: "boolean" }, resetRequired: { type: "boolean" }, truncatedBefore: { type: "boolean" }, scope: { type: "string" }, complete: { type: "boolean" }, missingReasons: { type: "array", items: { type: "string" } }, readAt: { type: "string" } }, additionalProperties: false }, effects: ["state.read", "data.egress"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["sessionId", "limit", "cursor"]);
        this.assertAllowedPeer(context.callerAid);
        if (typeof args.sessionId !== "string" || !args.sessionId.trim() || /[\u0000-\u001f\u007f]/.test(args.sessionId)) throw new Error("Claude 会话 ID 无效");
        context.signal.throwIfAborted();
        const active = await this.historyActiveSession(args.sessionId);
        const result = await this.requireReader().readChanges({ sessionId: args.sessionId, limit: positive(args.limit, 20, 100), ...(args.cursor === undefined ? {} : { cursor: String(args.cursor) }) }, active && { ...active, title: this.activeSessionTitle(active) });
        if (active) await this.requireProcessPort().assertCurrent(active);
        context.signal.throwIfAborted();
        return { ...result, scope: this.requireReader().scope };
      },
    },
    {
      definition: { path: "agent/task/switch", name: "选择 Claude 交互会话", summary: "将当前 AUN 对端的话题精确绑定到一个白名单内仍运行的 Claude 交互会话，不创建或恢复进程。", contract_revision: "1", params_schema: { type: "object", required: ["sessionId"], properties: { sessionId: sessionIdSchema }, additionalProperties: false }, result_schema: { type: "object", required: ["sessionId", "title"], properties: { sessionId: sessionIdSchema, title: { type: "string", maxLength: 256 } }, additionalProperties: false }, effects: ["state.read"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["sessionId"]);
        if (typeof args.sessionId !== "string" || !sessionIdPattern.test(args.sessionId)) throw new Error("Claude 会话 ID 无效");
        this.assertAllowedPeer(context.callerAid);
        context.signal.throwIfAborted();
        const session = await this.requireProcessPort().select(args.sessionId);
        context.signal.throwIfAborted();
        this.selectedSessions.set(this.selectionKey(context.providerAid, context.callerAid!), session);
        return { sessionId: session.sessionId, title: "Claude Code 交互会话" };
      },
    },
    {
      definition: { path: "agent/task/run", name: "向 Claude 交互会话发送消息", summary: "将 AUN 消息和已校验附件投递到已选择的原 Claude Code CMD 进程，并只返回该进程结束回合后写入转录的文字。", contract_revision: "2", params_schema: { type: "object", required: ["task"], properties: { task: taskSchema, attachments: { type: "array", maxItems: 8, items: attachmentSchema } }, additionalProperties: false }, result_schema: { type: "object", required: ["sessionId", "text"], properties: { sessionId: sessionIdSchema, text: { type: "string", minLength: 1, maxLength: 60_000 } }, additionalProperties: false }, effects: ["state.write", "data.egress"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 },
      handler: async (value, context) => {
        const args = input(value, ["task", "attachments"]);
        if (typeof args.task !== "string" || !args.task.trim() || args.task.length > 20_000) throw new Error("Claude 输入必须为 1 至 20,000 个字符的非空文本");
        const attachments = decodeAttachments(args.attachments);
        this.assertAllowedPeer(context.callerAid);
        const key = this.selectionKey(context.providerAid, context.callerAid!);
        const session = this.selectedSessions.get(key);
        this.selectedSessions.delete(key);
        if (!session) throw new Error("尚未为当前 AUN 对端选择 Claude 交互会话");
        const result = await this.runTurn(session, args.task, context.callerAid!, context.signal, undefined, attachments);
        return { sessionId: session.sessionId, text: result.text };
      },
    },
    ...(["status", "exit"] as const).map(action => ({
      definition: { path: `agent/session/${action}`, name: action === "status" ? "读取 Claude 会话状态" : "退出 Claude 会话进程",
        summary: "核对当前话题的原生会话与进程；退出保留历史，忙碌或未知状态需要显式 force。", contract_revision: "1",
        params_schema: { type: "object", required: ["sessionId"], properties: { sessionId: sessionIdSchema, ...(action === "exit" ? { force: { type: "boolean" } } : {}) }, additionalProperties: false },
        result_schema: { type: "object", required: ["sessionId", "text"], properties: { sessionId: sessionIdSchema, text: { type: "string", minLength: 1, maxLength: 60_000 } }, additionalProperties: false },
        effects: action === "exit" ? ["state.write", "system.interact"] : ["state.read"], auth_required: true as const, require_confirm: true as const,
        idempotency: "keyed" as const, allowed_modes: ["explicit"] as ["explicit"], aggregation: "none" as const, dedupe_retention_seconds: 3600 },
      handler: async (value: unknown, context: import("../../plugin").PluginAbilityInvocation) => {
        this.assertAllowedPeer(context.callerAid);
        const args = input(value, ["sessionId", ...(action === "exit" ? ["force"] : [])]);
        if (typeof args.sessionId !== "string" || !sessionIdPattern.test(args.sessionId)
          || args.force !== undefined && typeof args.force !== "boolean") throw new Error("Claude 会话控制参数无效");
        return { sessionId: args.sessionId, text: await this.controlInteractiveSession(args.sessionId, action, args.force === true, context.signal) };
      },
    })),
  ];

  private reader?: ClaudeSessionReader;
  private processPort?: ClaudeProcessPort;
  private newSessions?: ClaudeNewSessionStore;
  private readonly allowedPeers = new Set<string>();
  private readonly selectedSessions = new Map<string, Awaited<ReturnType<ClaudeProcessPort["select"]>>>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly exiting = new Set<string>();
  private readonly turnCancellations = new Map<string, Set<AbortController>>();
  private failure?: string;
  private replyTimeoutMs = DEFAULT_REPLY_TIMEOUT_MS;
  private pollIntervalMs = 500;
  private lifecycle = new AbortController();
  constructor(private readonly loadSdk?: ClaudeSdkLoader, private readonly createProcessPort?: (reader: ClaudeSessionReader) => ClaudeProcessPort,
    private readonly launchTerminal: ClaudeTerminalLauncher = launchClaudeTerminal) {}
  get sessionHistory(): SessionHistoryProvider {
    return this.requireReader();
  }

  async activate(context: PluginContext): Promise<void> {
    this.lifecycle.abort(new Error("Claude 通道正在重新加载"));
    await this.newSessions?.close();
    this.lifecycle = new AbortController();
    this.reader = undefined;
    this.processPort = undefined;
    this.newSessions = undefined;
    this.allowedPeers.clear();
    this.selectedSessions.clear();
    this.failure = undefined;
    try {
      const peers = context.config.allowedPeers;
      if (!Array.isArray(peers) || !peers.length || peers.length > 200 || peers.some(peer => typeof peer !== "string" || !aidPattern.test(peer))) {
        throw new Error("allowedPeers 必须包含 1 至 200 个有效 AUN 对端 AID");
      }
      for (const peer of peers as string[]) this.allowedPeers.add(peer.toLowerCase());
      if (this.allowedPeers.size !== peers.length) throw new Error("allowedPeers 中包含重复 AID");
      this.replyTimeoutMs = positive(context.config.replyTimeoutMs, DEFAULT_REPLY_TIMEOUT_MS, 60 * 60_000);
      if (this.replyTimeoutMs < 1000) throw new Error("replyTimeoutMs 必须为 1,000 至 3,600,000 毫秒");
      this.pollIntervalMs = positive(context.config.pollIntervalMs, 500, 5_000);
      if (this.pollIntervalMs < 50) throw new Error("pollIntervalMs 必须为 50 至 5,000 毫秒");
      this.reader = await ClaudeSessionReader.create(context.config, this.loadSdk);
      this.processPort = this.createProcessPort?.(this.reader)
        ?? new ClaudeRunningSessionBridge(this.reader.configRoot, this.reader.projects);
      const configuredProject = context.config.newSessionProject;
      let newSessionProject: string | undefined;
      if (configuredProject !== undefined) {
        if (typeof configuredProject !== "string" || !isAbsolute(configuredProject) || /[\u0000-\u001f\u007f]/.test(configuredProject)) throw new Error("newSessionProject 必须是项目白名单中的绝对路径");
        newSessionProject = await realpath(configuredProject);
        if (!this.reader.projects.includes(newSessionProject)) throw new Error("newSessionProject 不在 Claude 项目白名单中");
      } else if (this.reader.projects.length === 1) newSessionProject = this.reader.projects[0];
      const startupTimeoutMs = positive(context.config.terminalStartupTimeoutMs, 60_000, 300_000);
      if (startupTimeoutMs < 1000) throw new Error("terminalStartupTimeoutMs 必须为 1,000 至 300,000 毫秒");
      const reader = this.reader;
      this.newSessions = await ClaudeNewSessionStore.open(context.dataDir, this.processPort, async (request, signal) => {
        signal.throwIfAborted();
        const project = await realpath(request.project);
        if (project !== request.project || !reader.projects.includes(project)) throw new Error("新建 Claude 终端前项目白名单已变化，未启动终端");
        signal.throwIfAborted();
        await this.launchTerminal(request, signal);
      }, newSessionProject, startupTimeoutMs, this.pollIntervalMs);
    }
    catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.lifecycle.abort(new Error("Claude 通道已停止"));
    await this.newSessions?.close();
    this.newSessions = undefined;
    this.reader = undefined; this.processPort = undefined; this.selectedSessions.clear();
  }
  async health(): Promise<PluginHealth> {
    return this.reader && this.processPort ? { status: "ready", message: "Claude Code 通道已就绪", details: { scope: this.reader.scope, writable: true, allowedPeers: this.allowedPeers.size } }
      : { status: this.failure ? "failed" : "degraded", message: this.failure ?? "Claude 会话通道尚未启动", details: { writable: false } };
  }
  async handle(request: AgentRequest): Promise<AgentResponse> {
    request.signal?.throwIfAborted();
    const header = request.task.match(peerHeader);
    if (!header || !aidPattern.test(header[1])) throw new Error("AUN 调用者身份缺失，拒绝向 Claude 会话投递");
    this.assertAllowedPeer(header[1]);
    validateAttachments(request.attachments);
    const body = request.task.slice(header[0].length);
    const route = parseClaudeTopicRoute(body, header[1], this.requireReader().scope);
    const text = route?.text ?? body;
    this.rejectNativeCommand(text);
    if (!text.trim() || text.length > 20_000) throw new Error("Claude 输入必须为 1 至 20,000 个字符的非空文本");
    const signal = AbortSignal.any([this.lifecycle.signal, ...(request.signal ? [request.signal] : [])]);
    const store = this.newSessions;
    const newTopic = route?.threadId && store && (request.newSession || store.has(route.sourceKey));
    const session = newTopic
      ? await store.selectOrCreate(route!.sourceKey, signal)
      : await this.requireProcessPort().select(request.newSession || !sessionIdPattern.test(request.sessionId ?? "") ? undefined : request.sessionId);
    if (newTopic && !request.newSession && request.sessionId && request.sessionId !== session.sessionId) throw new Error("AUN 话题与已创建的 Claude 终端不匹配，未投递本次消息");
    signal.throwIfAborted();
    const response = await this.runTurn(session, text, header[1], request.signal, request.timeoutMs, request.attachments);
    return { ...response, sessionId: session.sessionId };
  }
  private async runTurn(session: Awaited<ReturnType<ClaudeProcessPort["select"]>>, text: string, callerAid: string, requestSignal?: AbortSignal, timeoutMs = this.replyTimeoutMs, attachments: readonly AgentAttachment[] = []): Promise<AgentResponse> {
    const reader = this.requireReader();
    const port = this.requireProcessPort();
    const timeout = positive(timeoutMs, this.replyTimeoutMs, 60 * 60_000);
    this.rejectNativeCommand(text);
    if (this.exiting.has(session.sessionId)) throw new Error("当前 Claude 会话正在退出");
    const cancellation = new AbortController();
    const cancellations = this.turnCancellations.get(session.sessionId) ?? new Set<AbortController>();
    cancellations.add(cancellation);
    this.turnCancellations.set(session.sessionId, cancellations);
    const lifecycleSignal = this.lifecycle.signal;
    const signal = AbortSignal.any([lifecycleSignal, cancellation.signal, AbortSignal.timeout(timeout), ...(requestSignal ? [requestSignal] : [])]);
    const previous = this.queues.get(session.sessionId) ?? Promise.resolve();
    // 取消排队请求只结束调用者等待；队列位置仍须等前一回合释放。
    const current = previous.catch(() => undefined).then(async () => {
      signal?.throwIfAborted();
      if (this.exiting.has(session.sessionId)) throw new Error("当前 Claude 会话正在退出");
      const target = await port.assertCurrent(session);
      const requestId = randomUUID();
      let completed = false;
      try {
        await port.deliver(target, requestId, text, callerAid, signal, attachments);
        let anchor: string | undefined;
        while (true) {
          // 调用者停止等待后，原进程仍可能读取附件；队列继续等这个回合结束。
          lifecycleSignal.throwIfAborted();
          await port.assertCurrent(target);
          const result = await reader.readRequestReply(target.sessionId, requestId, target.cwd);
          lifecycleSignal.throwIfAborted();
          if (result.status === "invalid") throw new Error(result.reason);
          if (anchor && anchor !== result.anchor) throw new Error("Claude 会话请求锚点已变化或消失，本次回复停止回传");
          anchor = result.anchor;
          if (result.status === "complete") {
            completed = true;
            await port.assertCurrent(target);
            lifecycleSignal.throwIfAborted();
            return { text: result.text };
          }
          await wait(this.pollIntervalMs, lifecycleSignal);
        }
      } finally {
        // 投递结果或进程状态未知时保留文件，避免删除仍被 Claude 使用的附件。
        if (completed) await port.cleanup?.(target, requestId);
      }
    });
    this.queues.set(session.sessionId, current);
    const release = () => { if (this.queues.get(session.sessionId) === current) this.queues.delete(session.sessionId); };
    void current.then(release, release);
    try { return await abortable(current, signal); }
    catch (error) {
      if (signal.aborted && !requestSignal?.aborted && !this.lifecycle.signal.aborted && !cancellation.signal.aborted) throw new Error(`Claude 交互会话在 ${timeout} 毫秒内没有完成该请求；不会自动重发`);
      throw error;
    } finally {
      cancellations.delete(cancellation);
      if (!cancellations.size && this.turnCancellations.get(session.sessionId) === cancellations) this.turnCancellations.delete(session.sessionId);
    }
  }
  private rejectNativeCommand(text: string): void {
    if (/^\/[a-z][a-z0-9_:-]*(?:\s|$)/i.test(text.trim())) throw new Error("请在当前 AUN 话题使用会话命令；Claude Peer socket 不执行原生斜线命令，请在对应原终端操作，未转发给模型");
  }
  private async controlInteractiveSession(sessionId: string, action: "status" | "exit", force: boolean, requestSignal: AbortSignal): Promise<string> {
    const signal = AbortSignal.any([this.lifecycle.signal, requestSignal]);
    signal.throwIfAborted();
    const port = this.requireProcessPort();
    const matches = (await port.listActive()).filter(item => item.sessionId === sessionId);
    signal.throwIfAborted();
    if (matches.length > 1) throw new Error("Claude 会话对应多个活动进程，拒绝猜测控制目标");
    if (!matches.length) return `Claude 会话：${sessionId}\n未检测到对应活动进程；历史仍保留。`;
    const target = await port.assertCurrent(matches[0]);
    signal.throwIfAborted();
    const busy = Boolean(this.turnCancellations.get(sessionId)?.size);
    const status = busy ? "通道请求处理中" : target.status === "idle" ? "空闲" : target.status === "running" ? "运行中" : `原生状态：${target.status || "未确认"}`;
    if (action === "status") return `Claude 会话：${sessionId}\n状态：${status}\n进程：${target.pid}\n工作目录：${target.cwd}\nClaude 版本：${target.version || "未确认"}`;
    if (this.exiting.has(sessionId)) throw new Error("当前 Claude 会话正在退出");
    if (!force && (busy || target.status !== "idle")) throw new Error("Claude 会话正在执行请求或状态未确认；如需退出请显式使用 /exit force");
    if (!port.close) throw new Error("当前 Claude 进程接口不支持精确退出");
    this.exiting.add(sessionId);
    try {
      await port.close(target, force, signal);
      for (const controller of this.turnCancellations.get(sessionId) ?? []) controller.abort(new Error("Claude 会话已退出，本轮等待停止，未自动重发"));
      return `Claude 会话：${sessionId}\n已退出精确匹配的进程 ${target.pid}；会话历史仍保留。`;
    } finally { this.exiting.delete(sessionId); }
  }
  private selectionKey(providerAid: string, callerAid?: string): string {
    if (!callerAid) throw new Error("缺少 AUN 调用者 AID");
    return JSON.stringify([providerAid, callerAid.toLowerCase()]);
  }
  private activeSessionTitle(session: ClaudeInteractiveSession): string { return `Claude 终端 ${basename(session.cwd)} · ${session.sessionId.slice(0, 8)}`; }
  private async historyActiveSession(sessionId: string): Promise<ClaudeInteractiveSession | undefined> {
    const port = this.requireProcessPort();
    const matches = (await port.listActive()).filter(session => session.sessionId === sessionId);
    if (matches.length > 1) throw new Error("Claude 会话对应多个活动进程，拒绝猜测历史读取目标");
    return matches.length ? port.assertCurrent(matches[0]) : undefined;
  }
  private assertAllowedPeer(callerAid?: string): asserts callerAid is string {
    if (!callerAid || !aidPattern.test(callerAid) || !this.allowedPeers.has(callerAid.toLowerCase())) throw new Error("该 AUN 对端不在 Claude 通道的 allowedPeers 白名单中");
  }
  private requireReader(): ClaudeSessionReader {
    if (!this.reader) throw new Error(this.failure ?? "Claude 会话读取器尚未启动");
    return this.reader;
  }
  private requireProcessPort(): ClaudeProcessPort {
    if (!this.processPort) throw new Error(this.failure ?? "Claude 活动会话桥接器尚未启动");
    return this.processPort;
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(signal?.reason instanceof Error ? signal.reason : new Error("Claude 请求已取消")); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export function createPlugin(): CcTunnelPlugin { return new CcTunnelPlugin(); }
export default CcTunnelPlugin;

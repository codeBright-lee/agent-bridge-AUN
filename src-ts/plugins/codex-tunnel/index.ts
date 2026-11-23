import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import type { Plugin, PluginAbility, PluginAbilityInvocation, PluginContext, PluginDeactivateOptions, PluginHealth } from "../../plugin";
import { AgentTaskAbilities } from "../agent-task-abilities";
import { CodexAppServerClient, CodexAppServerError, type CodexAppServerOptions } from "./app-server-client";
import { chooseLoadedThread } from "./thread-router";
import { openCodexTerminal } from "./terminal";
import type { SessionHistoryReadQuery, SessionHistoryReadPage, SessionHistoryTurn } from "../../session-history";

export const manifest = {
  id: "codex-tunnel", version: "1.0.0-test.20261123.5", displayName: "Codex 进程通道", type: "agent" as const,
  entry: "dist/src-ts/plugins/codex-tunnel/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};
interface Binding { sessionId: string; threadId: string; identity: string; socketPath: string }
function textConfig(config: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = config[key]; return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function timeoutConfig(config: Readonly<Record<string, unknown>>): number {
  const value = config.timeoutMs; return typeof value === "number" && Number.isSafeInteger(value) && value >= 1000 && value <= 2_147_483_647 ? value : 1_200_000;
}
function socketPath(config: Readonly<Record<string, unknown>>): string {
  const configured = textConfig(config, "socketPath"); if (configured) return configured;
  const home = textConfig(config, "codexHome") ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return join(home, "app-server-control", "app-server-control.sock");
}
function visibleTurns(turns: unknown[]): SessionHistoryTurn[] {
  return turns.flatMap((turn: any) => (Array.isArray(turn?.items) ? turn.items : []).flatMap((item: any) => {
    const role = item?.type === "userMessage" ? "user" : item?.type === "agentMessage" ? "assistant" : undefined;
    const text = role === "user" ? (Array.isArray(item.content) ? item.content : []).filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n") : item?.text;
    return role && typeof text === "string" && text.trim() ? [{ role, text, ...(typeof item.id === "string" ? { id: item.id } : {}) }] : [];
  }));
}

export class CodexTunnelPlugin implements Plugin {
  readonly manifest = manifest;
  private client?: CodexAppServerClient;
  private context?: PluginContext;
  private failure?: string;
  private bindings: Binding[] = [];
  private bindingWrite: Promise<void> = Promise.resolve();
  private readonly busyThreads = new Set<string>();
  private readonly taskAbilities: AgentTaskAbilities;
  readonly abilities: readonly PluginAbility[];

  constructor() {
    this.taskAbilities = new AgentTaskAbilities({
      execute: async <T>(context: PluginAbilityInvocation, _action: "run" | "recent" | "read" | "switch" | "new", work: () => Promise<T>) => {
        context.signal.throwIfAborted();
        if (!this.client?.connected()) throw new Error(this.failure ?? "Codex app-server 未连接，请检查原 CMD 进程");
        const result = await work();
        context.signal.throwIfAborted();
        return result;
      },
      scope: () => "Codex app-server 已加载线程",
      recent: limit => this.threadPage(limit),
      read: (query, context) => this.readThread(query, context.signal),
      select: async (sessionId, invocation) => {
        if (!sessionId) {
          invocation.signal.throwIfAborted();
          const config = this.context!.config;
          const thread = await this.client!.startThread({ ...(textConfig(config, "cwd") ? { cwd: textConfig(config, "cwd") } : {}), serviceName: "agent_bridge_codex_tunnel" });
          try {
            invocation.signal.throwIfAborted();
            await openCodexTerminal({ threadId: thread.id, socketPath: socketPath(config), rolloutPath: thread.rolloutPath, cwd: thread.cwd, codexHome: textConfig(config, "codexHome") });
          } catch (error) { throw new Error(`CODEX_TERMINAL_START_FAILED：线程 ${thread.id} 已创建，但终端未能打开：${error instanceof Error ? error.message : String(error)}；可从话题目录选择该线程，不会自动重复创建`, { cause: error }); }
          return { sessionId: thread.id, title: this.threadTitle(thread) };
        }
        const thread = (await this.client!.loadedThreads()).find(item => item.id === sessionId);
        if (!thread) throw new Error(`Codex 线程未加载：${sessionId}`);
        return { sessionId, title: this.threadTitle(thread) };
      },
      run: async (request, selectedId, context) => {
        if (!selectedId) throw new Error("请先在话题目录选择 Codex 会话");
        const key = JSON.stringify(["native-topic", context.providerAid, context.callerAid, selectedId]);
        const response = await this.handleThread({ ...request, sessionId: key, newSession: true }, selectedId);
        return { text: response.text, sessionId: selectedId };
      },
    });
    this.abilities = this.taskAbilities.abilities.map(ability => ability.definition.path !== "agent/task/recent" ? ability : {
      definition: { ...ability.definition, params_schema: { ...ability.definition.params_schema,
        properties: { ...(ability.definition.params_schema.properties as object), cursor: { type: "string", minLength: 1, maxLength: 4096 } } } },
      handler: async (value, context) => {
        const params = value as { limit?: number; cursor?: string };
        if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => !["limit", "cursor"].includes(key))
          || params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 50)
          || params.cursor !== undefined && typeof params.cursor !== "string") throw new Error("Codex 目录分页参数无效");
        context.signal.throwIfAborted();
        if (!this.client?.connected()) throw new Error("Codex app-server 未连接");
        const { supported: _supported, ...page } = await this.threadPage(params.limit ?? 20, params.cursor);
        context.signal.throwIfAborted();
        return { ...page, scope: "Codex app-server 已加载线程" };
      },
    });
  }

  async activate(context: PluginContext): Promise<void> {
    this.context = context; this.failure = undefined;
    try {
      const data: unknown = JSON.parse(await readFile(join(context.dataDir, "bindings.json"), "utf8"));
      if (!Array.isArray(data) || !data.every(v => v && [v.sessionId, v.threadId, v.identity, v.socketPath].every(s => typeof s === "string" && s))) throw new Error("Codex 会话绑定文件无效，拒绝猜测目标");
      this.bindings = data;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.bindings = []; }
    const terminalPid = context.config.terminalPid;
    if (terminalPid !== undefined && (!Number.isSafeInteger(terminalPid) || Number(terminalPid) <= 0)) throw new Error("Codex CMD 进程 PID 必须是正整数");
    const options: CodexAppServerOptions = { socketPath: socketPath(context.config), timeoutMs: timeoutConfig(context.config), clientVersion: manifest.version, ...(terminalPid ? { terminalPid: Number(terminalPid) } : {}) };
    this.client = new CodexAppServerClient(options);
    try { await this.client.connect(); }
    catch (error) { this.failure = error instanceof Error ? error.message : String(error); context.logger.error("Codex 进程通道连接失败", { error: this.failure, socketPath: options.socketPath }); this.client.close(); throw error; }
  }
  async deactivate(_reason: "stop" | "reload" | "uninstall", _options?: PluginDeactivateOptions): Promise<void> {
    this.taskAbilities.reset(); this.client?.close(); this.client = undefined; this.context = undefined;
  }
  async health(): Promise<PluginHealth> {
    return this.client?.connected() ? { status: "ready", details: { transport: "codex-app-server", mode: "existing-process" } } : { status: "failed", message: this.failure ?? "原 Codex socket 已断开，请检查原 CMD 进程", details: { transport: "codex-app-server", mode: "existing-process" } };
  }
  async handle(request: AgentRequest): Promise<AgentResponse> {
    return this.handleThread(request);
  }
  private async handleThread(request: AgentRequest, selectedId?: string): Promise<AgentResponse> {
    const client = this.client, context = this.context;
    if (!client?.connected() || !context) throw new Error(this.failure ?? "Codex app-server 未连接，请检查原 CMD 进程并重载插件");
    if (request.attachments?.length) throw new Error("Codex 进程通道暂不支持附件输入");
    const task = request.task?.trim(); if (!task) throw new Error("Codex 消息内容不能为空");
    let busyThreadId: string | undefined;
    try {
      const key = request.sessionId?.trim() || randomUUID();
      let binding = this.bindings.find(item => item.sessionId === key);
      if (!binding && request.sessionId && !request.newSession) throw new Error("Codex 会话绑定不存在，拒绝将旧会话投递到其他线程");
      const thread = chooseLoadedThread(await client.loadedThreads(), binding?.threadId ?? selectedId, textConfig(context.config, "threadId"), binding || selectedId ? undefined : textConfig(context.config, "cwd"));
      if (this.busyThreads.has(thread.id)) throw new Error(`Codex 线程 ${thread.id} 正在处理另一条消息，请等待本轮完成`);
      this.busyThreads.add(thread.id);
      busyThreadId = thread.id;
      const path = socketPath(context.config), identity = client.getIdentity();
      if (binding && (binding.identity !== identity || binding.socketPath !== path)) throw new Error("Codex 原进程或 socket 已变化，拒绝自动迁移旧会话");
      if (this.bindings.some(item => item.threadId === thread.id && item.sessionId !== key)) throw new Error(`Codex 线程 ${thread.id} 已绑定其他 AUN 会话，拒绝串线`);
      if (!binding) {
        binding = { sessionId: key, threadId: thread.id, identity, socketPath: path };
        await this.saveBinding(binding, context.dataDir);
      }
      if (task === "/cd" || task.startsWith("/cd ") || task.startsWith("/cd\t")) {
        return { text: await this.changeDirectory(thread.id, task.slice(3).trim()), sessionId: binding.sessionId };
      }
      const reply = await client.startTurn(thread.id, task, request.signal, request.onMessage ? text => request.onMessage!(text, { delta: true }) : undefined, request.timeoutMs ?? timeoutConfig(context.config));
      return { text: reply.text, sessionId: binding.sessionId };
    } finally { if (busyThreadId) this.busyThreads.delete(busyThreadId); }
  }

  private async saveBinding(binding: Binding, dataDir: string): Promise<void> {
    // 不同线程可同时回答，绑定文件的写入仍串行，避免后写覆盖其他线程。
    const operation = this.bindingWrite.then(async () => {
      const next = [...this.bindings, binding];
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const file = join(dataDir, "bindings.json"), pending = `${file}.${randomUUID()}.tmp`;
      await writeFile(pending, JSON.stringify(next) + "\n", { mode: 0o600 });
      await rename(pending, file);
      this.bindings = next;
    });
    this.bindingWrite = operation.catch(() => undefined);
    return operation;
  }

  private threadTitle(thread: { id: string; title?: string; cwd?: string }): string {
    return `${thread.title || thread.id}${thread.cwd ? `（${thread.cwd}）` : ""}`;
  }
  private async threadPage(limit: number, cursor?: string) {
    const activity = (thread: { updatedAt?: string }) => {
      const time = Date.parse(thread.updatedAt ?? "");
      return Number.isFinite(time) && time >= 0 ? time : 0;
    };
    const threads = (await this.client!.loadedThreads()).sort((a, b) => activity(b) - activity(a) || a.id.localeCompare(b.id));
    const hash = createHash("sha256").update(JSON.stringify(threads.map(thread => thread.id))).digest("hex");
    const match = cursor?.match(/^codex-list:([a-f0-9]{64}):(\d+)$/), offset = match ? Number(match[2]) : 0;
    if (cursor !== undefined && (!match || match[1] !== hash || !Number.isSafeInteger(offset) || offset >= threads.length)) throw new Error("Codex 已加载目录变化或游标无效，请重新读取");
    const end = Math.min(offset + limit, threads.length);
    const sessions = threads.slice(offset, end).map(thread => ({ id: thread.id, title: this.threadTitle(thread), ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}) }));
    return { supported: true as const, sessions, complete: end === threads.length,
      ...(end < threads.length ? { nextCursor: `codex-list:${hash}:${end}` } : {}), missingReasons: ["仅包含当前 socket 已加载线程"], readAt: new Date().toISOString() };
  }
  private async readThread(query: SessionHistoryReadQuery, signal: AbortSignal): Promise<SessionHistoryReadPage> {
    const thread = (await this.client!.loadedThreads()).find(item => item.id === query.sessionId);
    if (!thread) throw new Error(`Codex 线程未加载：${query.sessionId}`);
    const session = { id: thread.id, title: this.threadTitle(thread) };
    signal.throwIfAborted();
    if (!query.cursor || query.cursor.startsWith("codex-page:")) {
      try {
        return { supported: true, session, ...await this.readNativePages(query, signal), readAt: new Date().toISOString() };
      } catch (error) {
        const unsupported = error instanceof CodexAppServerError && (error.code === "CODEX_RPC_-32601"
          || error.code === "CODEX_RPC_-32600" && /unknown variant [`'"]thread\/turns\/list[`'"]/.test(error.message));
        if (query.cursor || !unsupported) throw error;
      }
    }
    if (query.cursor && !/^codex-recent:[a-f0-9]{64}:\d+$/.test(query.cursor)) throw new Error("Codex 历史游标无效");
    signal.throwIfAborted();
    const result = await this.client!.request("thread/read", { threadId: thread.id, includeTurns: true });
    if (result.thread?.id !== thread.id || !Array.isArray(result.thread.turns)) throw new Error("Codex 返回的历史线程或正文格式无效");
    const turns = visibleTurns(result.thread.turns);
    const hash = createHash("sha256").update(JSON.stringify([thread.id, turns])).digest("hex");
    const match = query.cursor?.match(/^codex-recent:([a-f0-9]{64}):(\d+)$/), end = match ? Number(match[2]) : turns.length;
    if (query.cursor && (!match || match[1] !== hash || !Number.isSafeInteger(end) || end < 1 || end >= turns.length)) throw new Error("Codex 历史已变化或游标无效，请重新读取");
    const start = Math.max(end - query.limit, 0);
    return { supported: true, session, turns: turns.slice(start, end), complete: start === 0,
      ...(start > 0 ? { nextCursor: `codex-recent:${hash}:${start}` } : {}), missingReasons: [], readAt: new Date().toISOString() };
  }

  private async readNativePages(query: SessionHistoryReadQuery, signal: AbortSignal) {
    const fetchPage = async (cursor: string | null) => {
      signal.throwIfAborted();
      const page = await this.client!.request("thread/turns/list", {
        threadId: query.sessionId, limit: 8, sortDirection: "desc", itemsView: "summary", ...(cursor ? { cursor } : {}),
      });
      if (!Array.isArray(page?.data) || page.data.length > 8 || page.nextCursor != null && (typeof page.nextCursor !== "string" || !page.nextCursor || page.nextCursor.length > 2048)) throw new Error("Codex 原生历史分页返回无效");
      const turns = page.data.flatMap((turn: unknown) => visibleTurns([turn]).reverse()) as SessionHistoryTurn[];
      const fingerprint = createHash("sha256").update(JSON.stringify([query.sessionId, turns, page.nextCursor ?? null])).digest("hex");
      return { turns, fingerprint, next: (page.nextCursor ?? null) as string | null };
    };
    const first = await fetchPage(null);
    let cursor: string | null = null, offset = 0, partialHash: string | null = null;
    if (query.cursor) {
      let state: unknown;
      try { state = JSON.parse(Buffer.from(query.cursor.slice("codex-page:".length), "base64url").toString("utf8")); }
      catch { throw new Error("Codex 历史游标无效"); }
      if (!Array.isArray(state) || state.length !== 4 || state[0] !== first.fingerprint
        || state[1] !== null && (typeof state[1] !== "string" || !state[1] || state[1].length > 2048)
        || !Number.isSafeInteger(state[2]) || state[2] < 0 || (state[2] ? typeof state[3] !== "string" : state[3] !== null)) throw new Error("Codex 历史已变化或游标无效，请重新读取");
      [, cursor, offset, partialHash] = state;
    }
    const turns: SessionHistoryTurn[] = [];
    let length = 0;
    const continuation = (next: string | null, skip = 0, hash: string | null = null) => ({
      turns: turns.reverse(), complete: false, missingReasons: [],
      nextCursor: "codex-page:" + Buffer.from(JSON.stringify([first.fingerprint, next, skip, hash])).toString("base64url"),
    });
    const seen = new Set<string | null>();
    for (let count = 0; count < 20; count++) {
      if (seen.has(cursor)) throw new Error("Codex 原生历史分页游标重复");
      seen.add(cursor);
      const page = cursor ? await fetchPage(cursor) : first;
      if (offset && (partialHash !== page.fingerprint || offset >= page.turns.length)) throw new Error("Codex 历史已变化或游标无效，请重新读取");
      for (; offset < page.turns.length; offset++) {
        const turn = page.turns[offset];
        if (turns.length >= query.limit || length + turn.text.length > 60_000) {
          if (!turns.length) throw new Error("Codex 单条历史超过 60,000 字符上限，请在原会话查看");
          return continuation(cursor, offset, offset ? page.fingerprint : null);
        }
        turns.push(turn);
        length += turn.text.length;
      }
      if (!page.next) return { turns: turns.reverse(), complete: true, missingReasons: [] };
      if (turns.length === query.limit) return continuation(page.next);
      cursor = page.next; offset = 0; partialHash = null;
    }
    return continuation(cursor);
  }

  private async changeDirectory(threadId: string, rawPath: string): Promise<string> {
    const current = await this.client!.threadSettings(threadId);
    if (current.busy) throw new Error("CODEX_BUSY：当前 Codex 线程正在执行任务，暂不能切换工作目录");
    if (!rawPath) return `当前 Codex 工作目录：${current.cwd}`;
    const value = rawPath.length >= 2 && ((rawPath.startsWith('"') && rawPath.endsWith('"')) || (rawPath.startsWith("'") && rawPath.endsWith("'"))) ? rawPath.slice(1, -1) : rawPath;
    const expanded = value === "~" || value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
    const candidate = isAbsolute(expanded) ? expanded : resolve(current.cwd, expanded);
    let target: string;
    try {
      if (!(await stat(candidate)).isDirectory()) throw new Error("目标不是目录");
      target = await realpath(candidate);
    } catch (error) { throw new Error(`CODEX_CD_INVALID_PATH：工作目录不存在或不可用：${candidate}（${error instanceof Error ? error.message : String(error)}）`); }
    await this.client!.updateThreadCwd(threadId, target);
    const verified = await this.client!.threadSettings(threadId);
    if (verified.cwd !== target) throw new Error(`CODEX_CD_VERIFY_FAILED：Codex 未确认工作目录已切换（返回：${verified.cwd}）`);
    return `Codex 后续任务工作目录已切换为：${verified.cwd}`;
  }
}
export default CodexTunnelPlugin;

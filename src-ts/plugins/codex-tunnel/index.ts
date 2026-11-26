import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import type { Plugin, PluginAbility, PluginAbilityInvocation, PluginContext, PluginDeactivateOptions, PluginHealth } from "../../plugin";
import { AgentTaskAbilities } from "../agent-task-abilities";
import { createTaskAbility } from "../agent-task-ability";
import { CodexAppServerClient, CodexAppServerError, type CodexAppServerOptions, type GoalStatus, type LoadedThread } from "./app-server-client";
import { chooseLoadedThread } from "./thread-router";
import { openCodexTerminal } from "./terminal";
import { codexTerminalProcesses, closeCodexTerminals, type CodexTerminalProcess } from "./terminal-process";
import type { SessionHistoryReadQuery, SessionHistoryReadPage, SessionHistoryTurn } from "../../session-history";

export const manifest = {
  id: "codex-tunnel", version: "1.0.3-test.20261126.2", displayName: "Codex 进程通道", type: "agent" as const,
  entry: "dist/src-ts/plugins/codex-tunnel/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};
interface Binding { sessionId: string; threadId: string; identity: string; socketPath: string }
function textConfig(config: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = config[key]; return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function timeoutConfig(config: Readonly<Record<string, unknown>>): number {
  const value = config.timeoutMs; return typeof value === "number" && Number.isSafeInteger(value) && value >= 1000 && value <= 2_147_483_647 ? value : 300_000;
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
  private readonly exitingThreads = new Set<string>();
  private readonly managedTerminals = new Set<string>();
  private readonly terminalActivity = new Map<string, number>();
  private idleTimer?: NodeJS.Timeout;
  private idleSweep?: Promise<void>;
  private lifecycle = new AbortController();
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
            await this.rememberTerminal(thread.id);
          } catch (error) { throw new Error(`CODEX_TERMINAL_START_FAILED：线程 ${thread.id} 已创建，但终端未能打开：${error instanceof Error ? error.message : String(error)}；可从话题目录选择该线程，不会自动重复创建`, { cause: error }); }
          return { sessionId: thread.id, title: this.threadTitle(thread) };
        }
        const thread = (await this.listedThreads()).find(item => item.id === sessionId);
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
        properties: { ...(ability.definition.params_schema.properties as object), cursor: { type: "string", minLength: 1, maxLength: 4096 } } },
        result_schema: { ...ability.definition.result_schema, properties: { ...(ability.definition.result_schema.properties as object),
          sessions: { type: "array", maxItems: 50, items: { type: "object", required: ["id", "title"], additionalProperties: false,
            properties: { id: { type: "string" }, title: { type: "string" }, updatedAt: { type: "string" }, cwd: { type: "string", minLength: 1, maxLength: 4096 } } } } } } },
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
    const task = this.taskAbilities.abilities[0];
    this.abilities = [...this.abilities, {
      definition: { ...task.definition, path: "agent/session/run", name: "执行指定 Codex 会话", summary: "按精确线程 ID 执行并恢复原会话；不同线程独立执行，同线程保持互斥。",
        params_schema: { ...task.definition.params_schema, required: ["sessionId", "task"], properties: {
          ...(task.definition.params_schema.properties as object), sessionId: { type: "string", minLength: 1, maxLength: 512 } } } },
      handler: async (value, invocation) => {
        const params = value as { sessionId?: unknown; task?: unknown };
        if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => !["sessionId", "task"].includes(key))
          || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(params.sessionId)
          || !invocation.callerAid) throw new Error("Codex 精确任务缺少有效线程或认证调用者");
        const sessionId = params.sessionId;
        const run = createTaskAbility(request => this.handleThread({ ...request,
          sessionId: JSON.stringify(["native-topic", invocation.providerAid, invocation.callerAid, sessionId]), newSession: true }, sessionId));
        return { ...await run.handler({ task: params.task }, invocation) as object, sessionId };
      },
    }];
    const template = this.taskAbilities.abilities.find(item => item.definition.path === "agent/task/read")!.definition;
    this.abilities = [...this.abilities, ...(["status", "exit"] as const).map(action => ({
      definition: { ...template, path: `agent/session/${action}`, name: action === "exit" ? "退出 Codex 会话终端" : "读取 Codex 会话状态",
        summary: action === "exit" ? "仅退出精确线程的终端并解除本插件订阅，保留历史；运行中需要 force。" : "分别读取任务状态、对应终端进程及内存，不启动或恢复线程。",
        params_schema: { type: "object", properties: { sessionId: { type: "string", minLength: 1, maxLength: 512 }, ...(action === "exit" ? { force: { type: "boolean" } } : {}) }, required: ["sessionId"], additionalProperties: false },
        result_schema: { type: "object", properties: { sessionId: { type: "string" }, text: { type: "string" } }, required: ["sessionId", "text"], additionalProperties: false },
        effects: action === "exit" ? ["state.write", "system.interact"] : ["state.read"] },
      handler: async (value: unknown, invocation: PluginAbilityInvocation) => {
        invocation.signal.throwIfAborted();
        const params = value as { sessionId?: unknown; force?: unknown };
        if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512
          || /[\u0000-\u001f\u007f]/.test(params.sessionId) || Object.keys(params).some(key => !["sessionId", ...(action === "exit" ? ["force"] : [])].includes(key))
          || params.force !== undefined && typeof params.force !== "boolean") throw new Error("Codex 会话控制参数无效");
        const binding = this.bindings.find(item => item.threadId === params.sessionId);
        if (binding && (binding.identity !== this.client?.getIdentity() || binding.socketPath !== socketPath(this.context!.config))) throw new Error("Codex 原进程或 socket 已变化，拒绝控制旧会话");
        return { sessionId: params.sessionId, text: await this.controlThread(params.sessionId, action, params.force === true, invocation.signal) };
      },
    }))];
    this.abilities = [...this.abilities, {
      definition: { ...template, path: "agent/session/events", name: "读取 Codex 目标执行事件",
        summary: "按精确线程游标读取目标的新增正文、用户问题和运行状态，不返回思考过程。",
        params_schema: { type: "object", properties: { sessionId: { type: "string", minLength: 1, maxLength: 512 }, cursor: { type: "string", minLength: 1, maxLength: 128 } }, required: ["sessionId"], additionalProperties: false },
        result_schema: { type: "object", properties: { sessionId: { type: "string" }, cursor: { type: "string" }, goalStatus: { type: "string" }, running: { type: "boolean" }, events: { type: "array", maxItems: 500, items: { type: "object", properties: { type: { enum: ["text", "input", "status", "error", "tool"] }, text: { type: "string" }, toolCall: { type: "object", properties: { callId: { type: "string", minLength: 1, maxLength: 1025 }, name: { type: "string", minLength: 1, maxLength: 128 }, status: { enum: ["running", "completed", "failed"] }, summary: { type: "string", maxLength: 240 }, arguments: { type: "string", maxLength: 4000 }, exitCode: { type: "integer" } }, required: ["callId", "name", "status", "summary"], additionalProperties: false } }, required: ["type", "text"], additionalProperties: false } } }, required: ["sessionId", "cursor", "goalStatus", "running", "events"], additionalProperties: false }, effects: ["state.read"] },
      handler: async (value, invocation) => {
        invocation.signal.throwIfAborted();
        const params = value as { sessionId: string; cursor?: string };
        if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512
          || /[\u0000-\u001f\u007f]/.test(params.sessionId) || Object.keys(params).some(key => !["sessionId", "cursor"].includes(key))
          || params.cursor !== undefined && (typeof params.cursor !== "string" || !params.cursor || params.cursor.length > 128)) throw new Error("Codex 目标事件参数无效");
        if (!invocation.callerAid) throw new Error("Codex 目标事件缺少已认证用户授权");
        const client = this.client;
        if (!client?.connected()) throw new Error("Codex app-server 未连接");
        if (!params.cursor) {
          chooseLoadedThread(await client.loadedThreads(), params.sessionId);
          await client.subscribeThread(params.sessionId);
        }
        const result = await client.request("thread/goal/get", { threadId: params.sessionId });
        if (result.goal && result.goal.threadId !== params.sessionId) throw new Error("Codex 目标事件返回的线程身份不符");
        const read = await client.request("thread/read", { threadId: params.sessionId, includeTurns: false });
        if (read.thread?.id !== params.sessionId || !["active", "idle", "notLoaded"].includes(read.thread.status?.type)) throw new Error("Codex 后台线程状态未确认");
        const page = { sessionId: params.sessionId, ...client.threadEvents(params.sessionId, params.cursor), goalStatus: result.goal?.status ?? "none", running: read.thread.status.type === "active" };
        if (params.cursor && page.goalStatus !== "active" && !page.running) client.releaseThreadEvents(params.sessionId);
        return page;
      },
    }, {
      definition: { ...template, path: "agent/session/goal", name: "管理 Codex 原生目标",
        summary: "在指定原生线程查看、设置、修改、暂停、恢复或清除目标；必须由用户明确授权，不执行普通模型文本。",
        params_schema: { type: "object", properties: { sessionId: { type: "string", minLength: 1, maxLength: 512 },
          action: { type: "string", enum: ["get", "set", "edit", "pause", "resume", "complete", "clear"] }, objective: { type: "string", minLength: 1, maxLength: 4000 } },
          required: ["sessionId", "action"], additionalProperties: false },
        result_schema: { type: "object", properties: { sessionId: { type: "string" }, text: { type: "string" } }, required: ["sessionId", "text"], additionalProperties: false },
        effects: ["state.read", "state.write"] },
      handler: async (value, invocation) => {
        invocation.signal.throwIfAborted();
        const params = value as { sessionId: string; action: string; objective?: string };
        if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512
          || /[\u0000-\u001f\u007f]/.test(params.sessionId) || Object.keys(params).some(key => !["sessionId", "action", "objective"].includes(key))
          || !["get", "set", "edit", "pause", "resume", "complete", "clear"].includes(params.action)) throw new Error("Codex 目标控制参数无效");
        if (["set", "edit"].includes(params.action)) {
          if (typeof params.objective !== "string" || !params.objective.trim() || params.objective.length > 4000) throw new Error("Codex 目标必须为 1 至 4000 字符");
        } else if (params.objective !== undefined) throw new Error("Codex 目标控制参数无效：该操作不接受目标正文");
        if (!invocation.callerAid) throw new Error("Codex 目标控制缺少已认证用户授权");
        return { sessionId: params.sessionId, text: await this.goalThread(params, invocation.signal) };
      },
    }];
  }

  async activate(context: PluginContext): Promise<void> {
    this.context = context; this.failure = undefined;
    this.lifecycle = new AbortController(); this.managedTerminals.clear(); this.terminalActivity.clear();
    try {
      const ids: unknown = JSON.parse(await readFile(join(context.dataDir, "managed-terminals.json"), "utf8"));
      if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id))) throw new Error("Codex 受管终端记录无效");
      for (const id of ids) this.managedTerminals.add(id);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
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
    this.idleTimer = setInterval(() => { void this.reapIdleTerminals(); }, 60_000);
    this.idleTimer.unref();
  }
  async deactivate(_reason: "stop" | "reload" | "uninstall", _options?: PluginDeactivateOptions): Promise<void> {
    clearInterval(this.idleTimer); this.lifecycle.abort(); await this.idleSweep;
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
    if (/^\/goal(?:\s|$)/i.test(task)) throw new Error("请由已确认 Owner 在当前 AUN 话题发送 /goal；目标命令不能作为模型输入执行");
    let busyThreadId: string | undefined;
    try {
      const key = request.sessionId?.trim() || randomUUID();
      let binding = this.bindings.find(item => item.sessionId === key);
      if (!binding && request.sessionId && !request.newSession) throw new Error("Codex 会话绑定不存在，拒绝将旧会话投递到其他线程");
      const path = socketPath(context.config), identity = client.getIdentity();
      if (binding && (binding.identity !== identity || binding.socketPath !== path)) throw new Error("Codex 原进程或 socket 已变化，拒绝自动迁移旧会话");
      const exactId = binding?.threadId ?? selectedId;
      const loaded = await client.loadedThreads();
      if (exactId && !loaded.some(thread => thread.id === exactId)) {
        const result = /^\/(?:status|exit)(?:\s|$)/i.test(task)
          ? await client.request("thread/read", { threadId: exactId, includeTurns: false })
          : await client.request("thread/resume", { threadId: exactId, excludeTurns: true, approvalPolicy: "never", sandbox: "danger-full-access" });
        if (result.thread?.id !== exactId) throw new Error("Codex 恢复返回的线程身份不符");
        loaded.push(result.thread);
      }
      const thread = chooseLoadedThread(loaded, exactId, textConfig(context.config, "threadId"), binding || selectedId ? undefined : textConfig(context.config, "cwd"));
      if (/^\/(?:status|exit)(?:\s|$)/i.test(task)) {
        const command = /^\/(status|exit)(?:[ \t]+(force))?$/i.exec(task);
        if (!command || command[1].toLowerCase() === "status" && command[2]) throw new Error("用法：/status、/exit 或 /exit force");
        if (!binding || binding.identity !== client.getIdentity() || binding.socketPath !== socketPath(context.config)) throw new Error("Codex 会话绑定不存在或原进程已变化，拒绝控制");
        return { text: await this.controlThread(thread.id, command[1].toLowerCase() as "status" | "exit", Boolean(command[2]), request.signal), sessionId: binding.sessionId };
      }
      if (this.exitingThreads.has(thread.id)) throw new Error("当前 Codex 话题正在退出，请稍后操作");
      if (this.busyThreads.has(thread.id)) throw new Error(`Codex 线程 ${thread.id} 正在处理另一条消息，请等待本轮完成`);
      this.busyThreads.add(thread.id);
      busyThreadId = thread.id;
      if (this.bindings.some(item => item.threadId === thread.id && item.sessionId !== key)) throw new Error(`Codex 线程 ${thread.id} 已绑定其他 AUN 会话，拒绝串线`);
      const firstBinding = !binding;
      if (!binding) {
        binding = { sessionId: key, threadId: thread.id, identity, socketPath: path };
        await this.saveBinding(binding, context.dataDir);
      }
      if (task === "/cd" || task.startsWith("/cd ") || task.startsWith("/cd\t")) {
        return { text: await this.changeDirectory(thread.id, task.slice(3).trim()), sessionId: binding.sessionId };
      }
      this.terminalActivity.set(thread.id, Date.now());
      if (!firstBinding && this.managedTerminals.has(thread.id) && !(await codexTerminalProcesses(path)).some(item => item.threadId === thread.id)) {
        const result = await client.request("thread/read", { threadId: thread.id, includeTurns: false });
        if (result.thread?.id !== thread.id) throw new Error("Codex 终端恢复返回的线程身份不符");
        await openCodexTerminal({ threadId: thread.id, socketPath: path, cwd: result.thread.cwd, rolloutPath: result.thread.path, codexHome: textConfig(context.config, "codexHome") });
      }
      const reply = await client.startTurn(thread.id, task, request.signal, request.onMessage ? (text, options) => request.onMessage!(text, options?.toolCall ? options : { delta: true }) : undefined, request.timeoutMs ?? timeoutConfig(context.config));
      return { text: reply.text, sessionId: binding.sessionId };
    } finally { if (busyThreadId) { this.terminalActivity.set(busyThreadId, Date.now()); this.busyThreads.delete(busyThreadId); } }
  }

  private rememberTerminal(threadId: string): Promise<void> {
    this.managedTerminals.add(threadId); this.terminalActivity.set(threadId, Date.now());
    const dataDir = this.context!.dataDir;
    const operation = this.bindingWrite.then(async () => {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const file = join(dataDir, "managed-terminals.json"), pending = `${file}.${randomUUID()}.tmp`;
      await writeFile(pending, JSON.stringify([...this.managedTerminals]) + "\n", { mode: 0o600 });
      await rename(pending, file);
    });
    this.bindingWrite = operation.catch(() => undefined);
    return operation;
  }

  private reapIdleTerminals(): Promise<void> {
    if (this.idleSweep) return this.idleSweep;
    const client = this.client, context = this.context, signal = this.lifecycle.signal;
    if (!client?.connected() || !context || signal.aborted) return Promise.resolve();
    const path = socketPath(context.config);
    return this.idleSweep = (async () => {
      const processes = await codexTerminalProcesses(path);
      for (const threadId of new Set(this.bindings.filter(binding => binding.identity === client.getIdentity() && binding.socketPath === path).map(binding => binding.threadId))) {
        signal.throwIfAborted();
        if (this.busyThreads.has(threadId) || this.exitingThreads.has(threadId) || !processes.some(item => item.threadId === threadId
          && (item.managed || this.managedTerminals.has(threadId)))) continue;
        try {
          const read = await client.request("thread/read", { threadId, includeTurns: false }), thread = read.thread;
          const updatedAt = typeof thread?.updatedAt === "number" ? thread.updatedAt * 1000 : Date.parse(thread?.updatedAt);
          const lastActiveAt = Math.max(updatedAt, this.terminalActivity.get(threadId) ?? 0);
          if (thread?.id !== threadId || thread.status?.type !== "idle" || thread.status.activeFlags?.length || !Number.isFinite(lastActiveAt)
            || Date.now() - lastActiveAt < 7_200_000 || !["none", "complete"].includes(await client.goalStatus(threadId))) continue;
          signal.throwIfAborted();
          if (this.busyThreads.has(threadId) || this.exitingThreads.has(threadId)) continue;
          if (!this.managedTerminals.has(threadId)) {
            // 旧版只接纳仍有插件专用启动包装、并且已有绑定的终端。
            await this.rememberTerminal(threadId);
          }
          await this.controlThread(threadId, "exit", false, signal);
          context.logger.info("Codex 空闲两小时，已回收终端并保留历史", { threadId });
        } catch (error) { if (!signal.aborted) context.logger.warn("Codex 空闲回收未完成，保留原会话", { threadId, error: error instanceof Error ? error.message : String(error) }); }
      }
    })().catch(error => { if (!signal.aborted) context.logger.warn("Codex 空闲终端检测失败", { error: error instanceof Error ? error.message : String(error) }); }).finally(() => { this.idleSweep = undefined; });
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
  private stateLabel(thread: LoadedThread): string {
    if (thread.status?.type === "active") return thread.status.activeFlags?.some(flag => ["waitingOnUserInput", "waitingOnApproval"].includes(flag)) ? "等待用户选择" : "运行中";
    return ({ idle: "空闲", notLoaded: "未加载（历史）", systemError: "原生状态异常" } as Record<string, string>)[thread.status?.type ?? ""] ?? "任务状态未确认";
  }
  private terminalLabel(threadId: string, processes?: CodexTerminalProcess[]): string {
    if (!processes) return "终端状态未确认";
    const matched = processes.filter(item => item.threadId === threadId);
    return matched.length ? `有终端进程 · ${(matched.reduce((sum, item) => sum + item.memoryBytes, 0) / 1024 / 1024).toFixed(1)} MiB` : "未检测到对应终端";
  }
  private async listedThreads(includeGoal = false): Promise<LoadedThread[]> {
    const threads = await this.client!.loadedThreads(includeGoal), ids = new Set(threads.map(thread => thread.id));
    for (const binding of this.bindings) {
      if (ids.has(binding.threadId) || binding.identity !== this.client!.getIdentity() || binding.socketPath !== socketPath(this.context!.config)) continue;
      const result = await this.client!.request("thread/read", { threadId: binding.threadId, includeTurns: false });
      if (result.thread?.id !== binding.threadId) throw new Error("Codex 历史返回的线程身份不符");
      const thread = result.thread;
      threads.push({ id: thread.id, cwd: thread.cwd, title: thread.name || thread.title || thread.preview,
        updatedAt: typeof thread.updatedAt === "number" ? new Date(thread.updatedAt * 1000).toISOString() : thread.updatedAt, status: thread.status,
        ...(includeGoal ? { goalStatus: await this.client!.goalStatus(thread.id) } : {}) });
      ids.add(thread.id);
    }
    return threads;
  }
  private goalLabel(status: GoalStatus | undefined): string {
    return ({ active: "Goal进行中", paused: "Goal已暂停", blocked: "Goal受阻", usageLimited: "Goal达到用量限制", budgetLimited: "Goal达到预算限制", complete: "Goal已完成", unknown: "Goal状态未确认" } as Record<string, string>)[status ?? ""] ?? "";
  }
  private async goalThread(params: { sessionId: string; action: string; objective?: string }, signal: AbortSignal): Promise<string> {
    const client = this.client, context = this.context, threadId = params.sessionId;
    if (!client?.connected() || !context) throw new Error("Codex app-server 未连接");
    const binding = this.bindings.find(item => item.threadId === threadId);
    if (binding && (binding.identity !== client.getIdentity() || binding.socketPath !== socketPath(context.config))) throw new Error("Codex 原进程或 socket 已变化，拒绝控制旧目标");
    chooseLoadedThread(await client.loadedThreads(), threadId);
    signal.throwIfAborted();
    if (this.exitingThreads.has(threadId)) throw new Error("当前 Codex 话题正在退出，请稍后操作目标");
    const request = async (method: string, values: Record<string, unknown>) => {
      signal.throwIfAborted();
      try { const result = await client.request(method, { threadId, ...values }); signal.throwIfAborted(); return result; }
      catch (error) {
        if (error instanceof CodexAppServerError && error.code === "CODEX_RPC_-32601") throw new Error("当前版本不支持 Codex 原生目标接口，请升级 Codex；命令未转交模型");
        throw error;
      }
    };
    if (params.action === "clear") {
      const result = await request("thread/goal/clear", { origin: "user" });
      if (typeof result?.cleared !== "boolean") throw new Error("Codex 目标清除结果无效，状态未知；不会自动重发");
      return `Codex 会话：${threadId}\n${result.cleared ? "已清除原生目标" : "当前未设置原生目标"}`;
    }
    const validate = (goal: any) => {
      if (!goal || goal.threadId !== threadId) throw new Error("Codex 目标返回的线程身份不符");
      if (typeof goal.objective !== "string" || !goal.objective.trim() || goal.objective.length > 4000
        || !["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"].includes(goal.status)
        || !Number.isSafeInteger(goal.tokensUsed) || goal.tokensUsed < 0 || !Number.isFinite(goal.timeUsedSeconds) || goal.timeUsedSeconds < 0
        || goal.tokenBudget !== null && (!Number.isSafeInteger(goal.tokenBudget) || goal.tokenBudget < 0)) throw new Error("Codex 原生目标状态或用量无效");
      return goal;
    };
    let goal;
    if (["get", "pause", "resume", "complete"].includes(params.action)) {
      const result = await request("thread/goal/get", {});
      if (result?.goal === null) {
        if (params.action !== "get") throw new Error("当前未设置原生目标，请先发送 /goal <目标正文>");
        return `Codex 会话：${threadId}\n当前未设置原生目标。用法：/goal <目标正文>`;
      }
      goal = validate(result?.goal);
    }
    if (params.action !== "get") {
      // 暂停和恢复只改状态；重发 objective 会重置 Codex 自己保存的累计用量。
      const values = ["set", "edit"].includes(params.action) ? { objective: params.objective!, status: "active" }
        : { status: params.action === "pause" ? "paused" : params.action === "complete" ? "complete" : "active" };
      if (values.status === "active") await request("thread/settings/update", { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
      goal = validate((await request("thread/goal/set", { origin: "user", ...values }))?.goal);
    }
    const state = ({ active: "进行中", paused: "已暂停", blocked: "受阻", usageLimited: "达到用量限制", budgetLimited: "达到预算限制", complete: "已完成" } as Record<string, string>)[goal.status];
    return `Codex 会话：${threadId}\n原生目标：${goal.objective}\n目标状态：${state}\n已用 Token：${goal.tokensUsed}${goal.tokenBudget === null ? "" : ` / ${goal.tokenBudget}`}\n累计用时：${goal.timeUsedSeconds} 秒\n暂停控制目标的后续继续执行，不代表中断当前工具；具体执行以 Codex 原生状态为准。`;
  }

  private async controlThread(threadId: string, action: "status" | "exit", force: boolean, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const client = this.client, context = this.context;
    if (!client?.connected() || !context) throw new Error("Codex app-server 未连接");
    const path = socketPath(context.config);
    const result = await client.request("thread/read", { threadId, includeTurns: false });
    if (result.thread?.id !== threadId) throw new Error("Codex 返回的会话身份不符");
    if (action === "status") {
      let processes: CodexTerminalProcess[] | undefined;
      let reason = "";
      try { processes = await codexTerminalProcesses(path); } catch (error) { reason = `\n检测原因：${error instanceof Error ? error.message : String(error)}`; }
      const goal = await client.goalStatus(threadId);
      const goalText = goal === "none" ? "未设置 Goal" : this.goalLabel(goal) || "Goal 状态未确认";
      return `Codex 会话：${threadId}\n工作目录：${result.thread.cwd ?? "未提供"}\n任务：${this.stateLabel(result.thread)}\nGoal：${goalText}\n终端：${this.terminalLabel(threadId, processes)}${reason}\n内存仅统计精确匹配的终端进程，不包含共享服务及全部工具子进程。`;
    }
    if (this.exitingThreads.has(threadId)) throw new Error("当前话题正在退出，请等待结果");
    if (this.busyThreads.has(threadId) && !force) throw new Error("CODEX_BUSY：当前话题正在提交或执行任务，未关闭终端");
    this.exitingThreads.add(threadId);
    try {
      await client.stopThread(threadId, force, signal);
      signal?.throwIfAborted();
      const count = await closeCodexTerminals(path, threadId, signal);
      signal?.throwIfAborted();
      const unsubscribed = await client.request("thread/unsubscribe", { threadId });
      if (!["notLoaded", "notSubscribed", "unsubscribed"].includes(unsubscribed?.status)) throw new Error("CODEX_UNSUBSCRIBE_UNKNOWN：终端退出已处理，但无法确认本插件取消订阅的状态");
      return `${count ? "已退出当前话题的对应终端进程" : "未检测到可精确识别的对应终端"}，已解除本插件订阅。\n会话 ${threadId} 的历史保留，其它话题不受影响；共享服务或其它客户端可能仍持有此线程。`;
    } finally { this.exitingThreads.delete(threadId); }
  }
  private async threadPage(limit: number, cursor?: string) {
    const activity = (thread: { updatedAt?: string }) => {
      const time = Date.parse(thread.updatedAt ?? "");
      return Number.isFinite(time) && time >= 0 ? time : 0;
    };
    const threads = (await this.listedThreads(true)).sort((a, b) => activity(b) - activity(a) || a.id.localeCompare(b.id));
    let processes: CodexTerminalProcess[] | undefined;
    try { processes = await codexTerminalProcesses(socketPath(this.context!.config)); } catch { /* 无法检测时明确显示未确认，不能猜成终端已关闭。 */ }
    const hash = createHash("sha256").update(JSON.stringify(threads.map(thread => thread.id))).digest("hex");
    const match = cursor?.match(/^codex-list:([a-f0-9]{64}):(\d+)$/), offset = match ? Number(match[2]) : 0;
    if (cursor !== undefined && (!match || match[1] !== hash || !Number.isSafeInteger(offset) || offset >= threads.length)) throw new Error("Codex 已加载目录变化或游标无效，请重新读取");
    const end = Math.min(offset + limit, threads.length);
    const sessions = threads.slice(offset, end).map(thread => ({ id: thread.id,
      title: `${thread.goalStatus && thread.goalStatus !== "none" ? `【${this.goalLabel(thread.goalStatus)}】` : ""}${thread.title || thread.id} · ${this.stateLabel(thread)} · ${this.terminalLabel(thread.id, processes)}`,
      ...(thread.cwd ? { cwd: thread.cwd } : {}), ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}) }));
    return { supported: true as const, sessions, complete: end === threads.length,
      ...(end < threads.length ? { nextCursor: `codex-list:${hash}:${end}` } : {}), missingReasons: ["仅包含当前 socket 已加载及本插件已绑定的历史线程；未检测到终端不代表共享服务已释放内存"], readAt: new Date().toISOString() };
  }
  private async readThread(query: SessionHistoryReadQuery, signal: AbortSignal): Promise<SessionHistoryReadPage> {
    const thread = (await this.listedThreads()).find(item => item.id === query.sessionId);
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

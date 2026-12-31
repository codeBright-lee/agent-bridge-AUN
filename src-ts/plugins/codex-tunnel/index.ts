import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { abortable, type AgentRequest, type AgentResponse } from "../../agent";
import type { Plugin, PluginAbility, PluginAbilityInvocation, PluginContext, PluginDeactivateOptions, PluginHealth } from "../../plugin";
import { AgentTaskAbilities } from "../agent-task-abilities";
import { createTaskAbility } from "../agent-task-ability";
import { validateAttachments } from "../../attachments";
import { CodexAppServerClient, CodexAppServerError, type CodexAppServerOptions, type CodexModelSelection, type GoalStatus, type LoadedThread } from "./app-server-client";
import { chooseLoadedThread } from "./thread-router";
import { publishLocalFileLinks } from "./local-file-links";
import { openCodexTerminal } from "./terminal";
import { prepareStartupHooksReview } from "./startup-hooks";
import { codexTerminalProcesses, closeCodexTerminals, type CodexTerminalProcess } from "./terminal-process";
import type { SessionHistoryReadQuery, SessionHistoryReadPage, SessionHistoryTurn } from "../../session-history";

export const manifest = {
  id: "codex-tunnel", version: "1.0.12-test.20261231.1", displayName: "Codex 进程通道", type: "agent" as const,
  entry: "dist/src-ts/plugins/codex-tunnel/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};
interface Binding { sessionId: string; threadId: string; identity: string; socketPath: string }
function modelSelection(value: any): value is CodexModelSelection {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => ["provider", "model", "effort"].includes(key))
    && [value.provider, value.model].every(item => typeof item === "string" && !!item.trim() && item.length <= 160 && !/[\u0000-\u001f\u007f]/.test(item))
    && (value.effort === null || typeof value.effort === "string" && !!value.effort.trim() && value.effort.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value.effort));
}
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
function managedSocketPath(config: Readonly<Record<string, unknown>>): string {
  return join(textConfig(config, "codexHome") ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"), "app-server-control", "app-server-control.sock");
}
function socketUnavailable(error: unknown): boolean {
  return !!error && typeof error === "object" && (["ENOENT", "ECONNREFUSED"].includes(String((error as NodeJS.ErrnoException).code))
    || /CODEX_SOCKET_(?:UNAVAILABLE|DIRECTORY_MISSING)/.test(String(error)));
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
  readonly attachmentInput = true;
  private client?: CodexAppServerClient;
  private clientOptions?: CodexAppServerOptions;
  private connecting?: Promise<void>;
  private lifecycle?: AbortController;
  private context?: PluginContext;
  private failure?: string;
  private bindings: Binding[] = [];
  private bindingWrite: Promise<void> = Promise.resolve();
  private modelSelections: Record<string, CodexModelSelection> = {};
  private modelWrite: Promise<unknown> = Promise.resolve();
  private readonly startupReviews = new Map<string, { cwd: string; text: string }>();
  private readonly busyThreads = new Set<string>();
  private readonly exitingThreads = new Set<string>();
  private readonly terminalActivity = new Map<string, { at: number; closing?: AbortController }>();
  private idleTimer?: NodeJS.Timeout;
  private idleLifecycle?: AbortController;
  private idleCleanup?: Promise<void>;
  private readonly taskAbilities: AgentTaskAbilities;
  readonly abilities: readonly PluginAbility[];

  constructor() {
    this.taskAbilities = new AgentTaskAbilities({
      execute: async <T>(context: PluginAbilityInvocation, action: "run" | "recent" | "read" | "switch" | "new", work: () => Promise<T>) => {
        context.signal.throwIfAborted();
        await this.ensureClient(action === "run" || action === "new", context.signal);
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
          const selection = this.modelSelections[invocation.providerAid];
          const thread = await this.client!.startThread({ ...(textConfig(config, "cwd") ? { cwd: textConfig(config, "cwd") } : {}), serviceName: "agent_bridge_codex_tunnel",
            ...(selection ? { model: selection.model, modelProvider: selection.provider, ...(selection.effort ? { config: { model_reasoning_effort: selection.effort } } : {}) } : {}) });
          try {
            invocation.signal.throwIfAborted();
            const read = thread.cwd ? undefined : await this.client!.request("thread/read", { threadId: thread.id, includeTurns: false }, 15_000, invocation.signal);
            if (read && read.thread?.id !== thread.id) throw new Error("Codex 新会话工作目录核验失败");
            const cwd = thread.cwd ?? read?.thread?.cwd;
            await this.reviewStartupHooks(thread.id, cwd, invocation.signal);
            invocation.signal.throwIfAborted();
            await openCodexTerminal({ threadId: thread.id, socketPath: socketPath(config), rolloutPath: thread.rolloutPath, cwd, codexHome: textConfig(config, "codexHome"), dataDir: this.context!.dataDir, onFallback: reason => this.context?.logger.warn("Codex 终端使用独立窗口", { reason }) });
          } catch (error) { throw new Error(`CODEX_TERMINAL_START_FAILED：线程 ${thread.id} 已创建，但终端未能打开：${error instanceof Error ? error.message : String(error)}；可从话题目录选择该线程，不会自动重复创建`, { cause: error }); }
          return { sessionId: thread.id, title: this.threadTitle({ ...thread, cwd: thread.cwd ?? textConfig(config, "cwd") }) };
        }
        const thread = (await this.listedThreads()).find(item => item.id === sessionId);
        if (!thread) throw new Error(`Codex 线程未加载：${sessionId}`);
        return { sessionId, title: this.threadTitle(thread) };
      },
      run: async (request, selectedId, context) => {
        if (!selectedId) throw new Error("请先在话题目录选择 Codex 会话");
        const key = JSON.stringify(["native-topic", context.providerAid, context.callerAid, selectedId]);
        const response = await this.handleThread({ ...request, sessionId: key, newSession: true }, selectedId, context.providerAid);
        return { text: response.text, sessionId: selectedId };
      },
    }, [], true);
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
        const params = value as { sessionId?: unknown; task?: unknown; attachments?: unknown };
        if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => !["sessionId", "task", "attachments"].includes(key))
          || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(params.sessionId)
          || !invocation.callerAid) throw new Error("Codex 精确任务缺少有效线程或认证调用者");
        const sessionId = params.sessionId;
        const run = createTaskAbility(request => this.handleThread({ ...request,
          sessionId: JSON.stringify(["native-topic", invocation.providerAid, invocation.callerAid, sessionId]), newSession: true }, sessionId, invocation.providerAid), true);
        return { ...await run.handler({ task: params.task, ...(params.attachments === undefined ? {} : { attachments: params.attachments }) }, invocation) as object, sessionId };
      },
    }];
    const template = this.taskAbilities.abilities.find(item => item.definition.path === "agent/task/read")!.definition;
    this.abilities = [...this.abilities, {
      definition: { ...template, path: "agent/session/recover", name: "核验并恢复原 Codex 话题",
        summary: "明确授权后核对当前调用者的原线程、落盘历史、任务及队列，仅恢复空闲原话题的进程绑定和终端，不提交模型任务。自定义 socket 变化、活动任务或状态未知时拒绝恢复。",
        params_schema: { type: "object", required: ["sessionId"], additionalProperties: false, properties: { sessionId: { type: "string", minLength: 1, maxLength: 512 } } },
        result_schema: { type: "object", required: ["sessionId", "text"], additionalProperties: false, properties: { sessionId: { type: "string" }, text: { type: "string" } } },
        effects: ["state.read", "state.write", "system.interact"] },
      handler: (value, invocation) => this.recoverSession(value, invocation),
    }];
    this.abilities = [...this.abilities, {
      definition: { ...template, path: "agent/model/read", name: "读取 Codex 模型信息", summary: "读取原生模型、推理强度和可选目录；不读取凭据，不修改设置。",
        params_schema: { type: "object", properties: { includeCatalog: { type: "boolean" }, provider: { type: "string", minLength: 1, maxLength: 160 } }, required: ["includeCatalog"], additionalProperties: false },
        result_schema: { type: "object", required: ["model", "effort", "provider", "models"], additionalProperties: false, properties: {
          model: { type: ["string", "null"] }, effort: { type: ["string", "null"] }, provider: { type: ["string", "null"] },
          models: { type: "array", maxItems: 100, items: { type: "object", required: ["value", "label", "efforts"], additionalProperties: false,
            properties: { value: { type: "string" }, label: { type: "string" }, efforts: { type: "array", items: { type: "string" } } } } },
          providers: { type: "array", maxItems: 100, items: { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id: { type: "string" }, name: { type: "string" } } } },
          writable: { type: "boolean" },
        } }, effects: ["state.read"] },
      handler: async (value, invocation) => {
        const params = value as { includeCatalog: boolean; provider?: string };
        return this.readModels(params.includeCatalog, invocation.providerAid, invocation.signal, params.provider);
      },
    }];
    this.abilities = [...this.abilities, {
      definition: { ...this.abilities.find(item => item.definition.path === "agent/model/read")!.definition,
        path: "agent/model/write", name: "设置 Codex 模型", summary: "保存当前 Agent 的原生模型选择，后续请求核验并应用到原线程；不改写全局配置，不影响正在运行的轮次。",
        params_schema: { type: "object", additionalProperties: false, minProperties: 1,
          properties: { provider: { type: "string", minLength: 1, maxLength: 160 }, model: { type: "string", minLength: 1, maxLength: 160 }, effort: { type: "string", minLength: 1, maxLength: 160 } } },
        effects: ["state.read", "state.write"] },
      handler: (value, invocation) => {
        const operation = this.modelWrite.then(() => this.writeModels(value, invocation));
        this.modelWrite = operation.catch(() => undefined);
        return operation;
      },
    }];
    this.abilities = [...this.abilities, {
      definition: { ...template, path: "agent/session/files", name: "交付 Codex 回答中的本地文件", summary: "读取精确线程工作目录内的 Markdown 文件链接，经认证上传为公开 AUN FS 附件并替换正文地址；不执行或恢复线程。",
        params_schema: { type: "object", properties: { sessionId: { type: "string", minLength: 1, maxLength: 512 }, text: { type: "string", minLength: 1, maxLength: 60_000 } }, required: ["sessionId", "text"], additionalProperties: false },
        result_schema: { ...task.definition.result_schema, required: ["sessionId", "text"], properties: { ...(task.definition.result_schema.properties as object), sessionId: { type: "string" } } }, effects: ["state.read", "data.egress"] },
      handler: async (value, invocation) => {
        const params = value as { sessionId: string; text: string };
        if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => !["sessionId", "text"].includes(key))
          || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(params.sessionId)
          || typeof params.text !== "string" || !params.text.length || params.text.length > 60_000) throw new Error("CODEX_FILE_PARAMS_INVALID：文件交付参数无效");
        if (!invocation.callerAid) throw new Error("CODEX_FILE_CALLER_REQUIRED：文件交付需要认证调用者");
        const client = this.client, context = this.context, identity = client?.getIdentity();
        const check = () => {
          invocation.signal.throwIfAborted();
          if (!context || this.context !== context || !client?.connected() || this.client !== client || client.getIdentity() !== identity) throw new Error("CODEX_FILE_CONNECTION_CHANGED：原 Codex 进程或连接已变化，停止文件交付");
        };
        check();
        const read = await client!.request("thread/read", { threadId: params.sessionId, includeTurns: false });
        check();
        if (read.thread?.id !== params.sessionId || typeof read.thread.cwd !== "string" || !isAbsolute(read.thread.cwd)) throw new Error("CODEX_FILE_THREAD_INVALID：原生线程或工作目录未确认");
        return { sessionId: params.sessionId, ...await publishLocalFileLinks(params.text, read.thread.cwd, invocation, check) };
      },
    }];
    this.abilities = [...this.abilities, ...(["status", "stop", "exit"] as const).map(action => ({
      definition: { ...template, path: `agent/session/${action}`, name: action === "exit" ? "退出 Codex 会话终端" : action === "stop" ? "停止 Codex 当前任务" : "读取 Codex 会话状态",
        summary: action === "exit" ? "仅退出精确线程的终端并解除本插件订阅，保留历史；运行中需要 force。" : action === "stop" ? "暂停精确线程的目标并中断当前轮次，保留终端、历史和订阅。" : "分别读取任务状态、对应终端进程及内存，不启动或恢复线程。",
        params_schema: { type: "object", properties: { sessionId: { type: "string", minLength: 1, maxLength: 512 }, ...(action === "exit" ? { force: { type: "boolean" } } : {}) }, required: ["sessionId"], additionalProperties: false },
        result_schema: { type: "object", properties: { sessionId: { type: "string" }, text: { type: "string" } }, required: ["sessionId", "text"], additionalProperties: false },
        effects: action === "status" ? ["state.read"] : ["state.write", "system.interact"] },
      handler: async (value: unknown, invocation: PluginAbilityInvocation) => {
        invocation.signal.throwIfAborted();
        const params = value as { sessionId?: unknown; force?: unknown };
        if (action === "stop" && !invocation.callerAid) throw new Error("Codex 停止任务需要已认证调用者");
        if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512
          || /[\u0000-\u001f\u007f]/.test(params.sessionId) || Object.keys(params).some(key => !["sessionId", ...(action === "exit" ? ["force"] : [])].includes(key))
          || params.force !== undefined && typeof params.force !== "boolean") throw new Error("Codex 会话控制参数无效");
        const binding = this.bindings.find(item => item.threadId === params.sessionId);
        if (binding && (binding.identity !== this.client?.getIdentity() || binding.socketPath !== socketPath(this.context!.config))) throw new Error("Codex 原进程或 socket 已变化，拒绝控制旧会话");
        return { sessionId: params.sessionId, text: await this.controlThread(params.sessionId, action, params.force === true, invocation.signal) };
      },
    }))];
    this.abilities = [...this.abilities, {
      definition: { ...template, path: "agent/session/events", name: "读取 Codex 线程执行事件",
        summary: "按精确线程游标读取各端的新增输入、正文、用户问题和运行状态，不返回思考过程。",
        params_schema: { type: "object", properties: { sessionId: { type: "string", minLength: 1, maxLength: 512 }, cursor: { type: "string", minLength: 1, maxLength: 128 } }, required: ["sessionId"], additionalProperties: false },
        result_schema: { type: "object", properties: { sessionId: { type: "string" }, cursor: { type: "string" }, goalStatus: { type: "string" }, running: { type: "boolean" }, events: { type: "array", maxItems: 500, items: { type: "object", properties: { type: { enum: ["text", "user", "input", "status", "error", "tool"] }, text: { type: "string" }, toolCall: { type: "object", properties: { callId: { type: "string", minLength: 1, maxLength: 1025 }, name: { type: "string", minLength: 1, maxLength: 128 }, status: { enum: ["running", "completed", "failed"] }, summary: { type: "string", maxLength: 240 }, arguments: { type: "string", maxLength: 4000 }, exitCode: { type: "integer" } }, required: ["callId", "name", "status", "summary"], additionalProperties: false } }, required: ["type", "text"], additionalProperties: false } } }, required: ["sessionId", "cursor", "goalStatus", "running", "events"], additionalProperties: false }, effects: ["state.read"] },
      handler: async (value, invocation) => {
        invocation.signal.throwIfAborted();
        const params = value as { sessionId: string; cursor?: string };
        if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512
          || /[\u0000-\u001f\u007f]/.test(params.sessionId) || Object.keys(params).some(key => !["sessionId", "cursor"].includes(key))
          || params.cursor !== undefined && (typeof params.cursor !== "string" || !params.cursor || params.cursor.length > 128)) throw new Error("Codex 目标事件参数无效");
        if (!invocation.callerAid) throw new Error("Codex 目标事件缺少已认证用户授权");
        const client = this.client;
        if (!client?.connected()) throw new CodexAppServerError("CODEX_EVENTS_RESET", "Codex 事件连接已断开，等待通道恢复后重新订阅；可用 /hs 核对遗漏正文");
        try {
          const read = await client.request("thread/read", { threadId: params.sessionId, includeTurns: false });
          if (read.thread?.id !== params.sessionId || !["active", "idle", "notLoaded", "systemError"].includes(read.thread.status?.type)) throw new Error("Codex 后台线程状态未确认");
          // 历史线程只等用户恢复，不能为了监听事件重新打开所有旧终端。
          if (read.thread.status.type === "notLoaded") return { sessionId: params.sessionId, cursor: "not-loaded", goalStatus: "unknown", running: false,
            events: params.cursor && params.cursor !== "not-loaded" ? client.threadEvents(params.sessionId, params.cursor).events : [] };
          if (!params.cursor || params.cursor === "not-loaded") await client.subscribeThread(params.sessionId);
          const goalStatus = await client.goalStatus(params.sessionId);
          if (!client.connected()) throw new CodexAppServerError("CODEX_DISCONNECTED", "Codex 事件读取期间连接已断开");
          return { sessionId: params.sessionId, ...client.threadEvents(params.sessionId, params.cursor === "not-loaded" ? undefined : params.cursor), goalStatus, running: read.thread.status.type === "active" };
        } catch (error) {
          if (!client.connected() || error instanceof CodexAppServerError && ["CODEX_DISCONNECTED", "CODEX_NOT_CONNECTED", "CODEX_CLOSED"].includes(error.code)) {
            throw new CodexAppServerError("CODEX_EVENTS_RESET", "Codex 事件连接已变化，等待通道恢复后重新订阅；可用 /hs 核对遗漏正文", { cause: error });
          }
          throw error;
        }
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
        const review = this.startupReviews.get(params.sessionId);
        if (review && ["set", "resume"].includes(params.action)) {
          const text = await this.reviewStartupHooks(params.sessionId, review.cwd, invocation.signal);
          if (text) return { sessionId: params.sessionId, text };
        }
        return { sessionId: params.sessionId, text: await this.goalThread(params, invocation.signal) };
      },
    }];
  }

  async activate(context: PluginContext): Promise<void> {
    this.context = context; this.failure = undefined;
    this.lifecycle = new AbortController();
    try {
      const data = JSON.parse(await readFile(join(context.dataDir, "model-selections.json"), "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data) || Object.entries(data).some(([aid, value]) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(aid) || !modelSelection(value))) throw new Error("Codex 模型选择文件无效");
      this.modelSelections = data;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.modelSelections = {}; }
    try {
      const data: unknown = JSON.parse(await readFile(join(context.dataDir, "bindings.json"), "utf8"));
      if (!Array.isArray(data) || !data.every(v => v && [v.sessionId, v.threadId, v.identity, v.socketPath].every(s => typeof s === "string" && s))) throw new Error("Codex 会话绑定文件无效，拒绝猜测目标");
      this.bindings = data;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.bindings = []; }
    const terminalPid = context.config.terminalPid;
    if (terminalPid != null && (!Number.isSafeInteger(terminalPid) || Number(terminalPid) <= 0)) throw new Error("Codex CMD 进程 PID 必须是正整数");
    const options: CodexAppServerOptions = { socketPath: socketPath(context.config), timeoutMs: timeoutConfig(context.config), clientVersion: manifest.version,
      onThreadActivity: id => this.recordTerminalActivity(id),
      onReconnect: (attempt, error) => {
        if (this.context !== context) return;
        this.failure = error ? `Codex 自动重连第 ${attempt}/2 次失败：${error.message}` : undefined;
        if (error) context.logger.warn("Codex 自动重连失败", { attempt, maxAttempts: 2, error: error.message });
        else context.logger.info("Codex 自动重连成功，原进程和会话绑定保留", { attempt, maxAttempts: 2 });
      }, ...(terminalPid ? { terminalPid: Number(terminalPid) } : {}) };
    this.clientOptions = options;
    try { await this.ensureClient(context.desktopStartup !== "connect-only", context.signal); }
    catch (error) {
      if (context.desktopStartup !== "connect-only" || !this.canStartManaged() || !socketUnavailable(error)) {
        context.logger.error("Codex 进程通道连接失败", { error: this.failure, socketPath: options.socketPath }); throw error;
      }
      context.logger.warn("Codex 原生服务尚未运行，真实任务将通过后台按需启动", { socketPath: options.socketPath });
    }
    const configured = context.config.terminalIdleTimeoutMs;
    const idleMs = typeof configured === "number" && Number.isSafeInteger(configured) && configured >= 0 ? configured : 86_400_000;
    if (idleMs) {
      const lifecycle = this.idleLifecycle = new AbortController();
      this.idleTimer = setInterval(() => {
        if (this.idleCleanup || !this.client?.connected()) return;
        this.idleCleanup = this.closeIdleTerminals(idleMs, lifecycle.signal).catch(error => {
          if (!lifecycle.signal.aborted) context.logger.warn("Codex 空闲终端清理未完成，保留未确认的终端", { error: error instanceof Error ? error.message : String(error) });
        }).finally(() => { this.idleCleanup = undefined; });
      }, Math.min(60_000, idleMs));
      this.idleTimer.unref();
    }
  }
  async waitForPendingMessages(_agentPlugin: string, signal: AbortSignal): Promise<void> {
    const client = this.client;
    if (!client?.connected()) throw new Error("Codex 连接不可用，原生任务状态未确认，暂缓升级");
    for (;;) {
      signal.throwIfAborted();
      let busy = false;
      for (const threadId of new Set(this.bindings.map(binding => binding.threadId))) {
        const read = await abortable(client.request("thread/read", { threadId, includeTurns: false }), signal);
        const status = read?.thread?.status?.type;
        if (status === "systemError") {
          const history = await abortable(client.request("thread/read", { threadId, includeTurns: true }), signal);
          const turns = history?.thread?.turns;
          if (history?.thread?.id !== threadId || history.thread.status?.type !== "systemError" || !Array.isArray(turns) || !turns.length
            || !turns.every(turn => ["completed", "failed", "interrupted"].includes(turn?.status))) {
            throw new Error(`Codex 线程 ${threadId} 的错误轮次尚未确认结束，暂缓升级`);
          }
        }
        const goal = await abortable(client.goalStatus(threadId), signal);
        const queue = await abortable(client.request("thread/queue/list", { threadId }), signal);
        if (read?.thread?.id !== threadId || !["idle", "notLoaded", "active", "systemError"].includes(status) || goal === "unknown" || !Array.isArray(queue?.data)) {
          throw new Error(`Codex 线程 ${threadId} 的原生状态未确认，暂缓升级`);
        }
        busy ||= status === "active" || goal === "active" || queue.data.length > 0 || Boolean(queue.nextCursor);
      }
      if (!client.connected() || this.client !== client) throw new Error("Codex 连接已变化，原生任务状态未确认，暂缓升级");
      if (!busy) return;
      await delay(1500, undefined, { signal });
    }
  }
  async deactivate(_reason: "stop" | "reload" | "uninstall", _options?: PluginDeactivateOptions): Promise<void> {
    this.lifecycle?.abort(new Error("Codex 插件已停止"));
    clearInterval(this.idleTimer); this.idleTimer = undefined; this.idleLifecycle?.abort();
    await this.idleCleanup; this.terminalActivity.clear();
    this.taskAbilities.reset(); this.startupReviews.clear(); this.client?.close(); this.client = undefined; this.context = undefined; this.clientOptions = undefined;
    await this.connecting?.catch(() => undefined);
    await this.modelWrite;
  }
  private recordTerminalActivity(_threadId: string): void {
    // 原生窗口可在同一进程内切换话题，启动参数不能证明当前话题。
    for (const state of this.terminalActivity.values()) { state.at = Date.now(); state.closing?.abort(); }
  }
  private async cancelIdleCleanup(threadId: string, signal?: AbortSignal): Promise<void> {
    const closing = this.terminalActivity.get(threadId)?.closing;
    this.recordTerminalActivity(threadId);
    if (closing && this.idleCleanup) await abortable(this.idleCleanup, signal);
  }
  private async closeIdleTerminals(idleMs: number, lifecycle: AbortSignal): Promise<void> {
    const client = this.client!, context = this.context!, path = socketPath(context.config), identity = client.getIdentity();
    const owned = new Set((await codexTerminalProcesses(path)).filter(row => row.managed).map(row => row.threadId));
    for (const id of this.terminalActivity.keys()) if (!owned.has(id)) this.terminalActivity.delete(id);
    for (const threadId of owned) {
      lifecycle.throwIfAborted();
      const state = this.terminalActivity.get(threadId);
      // 不能证明重载前一直空闲，从本次首次观察开始计时。
      if (!state) { this.terminalActivity.set(threadId, { at: Date.now() }); continue; }
      if (this.busyThreads.has(threadId) || this.exitingThreads.has(threadId)) { state.at = Date.now(); continue; }
      if (Date.now() - state.at < idleMs) continue;
      const controller = new AbortController(), signal = AbortSignal.any([lifecycle, controller.signal]);
      state.closing = controller; this.exitingThreads.add(threadId);
      const check = () => {
        signal.throwIfAborted();
        if (this.client !== client || this.context !== context || !client.connected() || client.getIdentity() !== identity) throw new Error("Codex 连接已变化，停止空闲清理");
      };
      try {
        let backendIdle = !this.busyThreads.size;
        // 无法确认窗口当前显示哪个话题，后台所有已加载话题均空闲才允许自动关窗。
        for (const other of await abortable(client.loadedThreads(true), signal)) {
          check();
          const updated = Date.parse(other.updatedAt ?? "");
          if (other.status?.type !== "idle" || !["none", "complete"].includes(other.goalStatus ?? "unknown")
            || !Number.isFinite(updated) || Date.now() - updated < idleMs) { backendIdle = false; break; }
          const pending = await client.request("thread/queue/list", { threadId: other.id }, 15_000, signal);
          check();
          if (!Array.isArray(pending?.data) || pending.data.length || pending.nextCursor) { backendIdle = false; break; }
        }
        if (!backendIdle) { state.at = Date.now(); continue; }
        const read = await client.request("thread/read", { threadId, includeTurns: false }, 15_000, signal);
        check();
        const thread = read?.thread;
        const updatedAt = typeof thread?.updatedAt === "number" ? thread.updatedAt * 1000 : Date.parse(thread?.updatedAt ?? "");
        if (thread?.id !== threadId || !["idle", "notLoaded"].includes(thread.status?.type) || !Number.isFinite(updatedAt) || updatedAt < 0) { state.at = Date.now(); continue; }
        state.at = Math.max(state.at, updatedAt);
        if (Date.now() - state.at < idleMs) continue;
        const goal = await client.goalStatus(threadId);
        check();
        const queue = await client.request("thread/queue/list", { threadId }, 15_000, signal);
        check();
        if (!["none", "complete"].includes(goal) || !Array.isArray(queue?.data) || queue.data.length || queue.nextCursor) { state.at = Date.now(); continue; }
        await client.stopThread(threadId, false, signal);
        check();
        const count = await closeCodexTerminals(path, threadId, signal, true);
        check();
        const unsubscribed = await client.request("thread/unsubscribe", { threadId }, 15_000, signal);
        if (!["notLoaded", "notSubscribed", "unsubscribed"].includes(unsubscribed?.status)) throw new Error("Codex 空闲终端已退出，但取消订阅状态未确认");
        this.terminalActivity.delete(threadId);
        context.logger.info("Codex 长期空闲的受管终端已退出，历史和话题绑定保留", { threadId, count, idleMs });
      } catch (error) {
        if (!signal.aborted) context.logger.warn("Codex 空闲终端状态未确认，跳过本次清理", { threadId, error: error instanceof Error ? error.message : String(error) });
      } finally { state.closing = undefined; this.exitingThreads.delete(threadId); }
    }
  }
  async health(): Promise<PluginHealth> {
    const managed = this.canStartManaged();
    return { status: this.client?.connected() ? "ready" : managed ? "degraded" : "failed",
      ...(!this.client?.connected() ? { message: this.failure ?? "Codex 通道已断开，默认原生服务可在真实任务前恢复" } : {}),
      details: { transport: "codex-app-server", mode: managed ? "managed-daemon" : "existing-process" } };
  }
  private canStartManaged(): boolean {
    const config = this.context?.config;
    if (!config || config.autoStart === false || config.terminalPid != null) return false;
    const normalize = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    return normalize(socketPath(config)) === normalize(managedSocketPath(config));
  }
  private async ensureClient(allowStart: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.client?.connected()) return;
    const context = this.context, options = this.clientOptions;
    if (!context || !options) throw new Error("Codex 插件未激活");
    if (this.connecting) return abortable(this.connecting, signal);
    const combined = AbortSignal.any([...(this.lifecycle ? [this.lifecycle.signal] : []), ...(context.signal ? [context.signal] : []), ...(signal ? [signal] : [])]);
    const previous = this.client;
    let candidate: CodexAppServerClient | undefined;
    const connect = async () => {
      combined.throwIfAborted(); candidate?.close();
      candidate = new CodexAppServerClient(options);
      try { await abortable(candidate.connect(), combined); }
      catch (error) { candidate.close(); throw error; }
    };
    const operation = (async () => {
      try {
        try { await connect(); }
        catch (error) {
          combined.throwIfAborted();
          if (!socketUnavailable(error)) throw error;
          if (!this.canStartManaged()) throw new CodexAppServerError("CODEX_EXISTING_PROCESS_UNAVAILABLE", `显式 socket、terminalPid 或 autoStart=false 限定的 Codex 目标不可用；当前 socket=${options.socketPath}，terminalPid=${options.terminalPid ?? "未设置"}。请恢复该目标，或移除旧 socket/PID 后使用默认原生服务；未自动切换目标`, { cause: error });
          if (!allowStart) throw error;
          if (!context.desktop?.ensureEndpoint) throw new Error("CODEX_RECOVERY_HOST_REQUIRED：当前后台不支持原生服务恢复，请升级后台");
          await context.desktop.ensureEndpoint({ endpoint: options.socketPath, executable: process.execPath, args: [join(__dirname, "daemon-start.js")],
            env: { CODEX_HOME: textConfig(context.config, "codexHome") ?? process.env.CODEX_HOME ?? join(homedir(), ".codex") },
            connect, retryable: socketUnavailable, timeoutMs: 45_000, signal: combined });
          context.logger.info("Codex 原生服务已通过后台共享运行层恢复，原任务未重发", { socketPath: options.socketPath });
        }
        combined.throwIfAborted();
        if (this.context !== context) throw new Error("Codex 插件已停止，恢复连接未发布");
        previous?.close(); this.client = candidate; this.failure = undefined;
      } catch (error) {
        candidate?.close(); this.failure = error instanceof Error ? error.message : String(error); throw error;
      }
    })();
    this.connecting = operation;
    try { await operation; }
    finally { if (this.connecting === operation) this.connecting = undefined; }
  }
  async handle(request: AgentRequest): Promise<AgentResponse> {
    return this.handleThread(request);
  }
  private async handleThread(request: AgentRequest, selectedId?: string, providerAid = request.aunExecution?.providerAid): Promise<AgentResponse> {
    validateAttachments(request.attachments);
    if (request.attachments?.some(item => item.kind !== "image")) throw new Error("CODEX_ATTACHMENT_NOT_SUPPORTED：Codex 进程通道目前仅支持 PNG、JPEG、WebP 图片附件");
    const task = request.task?.trim(); if (!task) throw new Error("Codex 消息内容不能为空");
    if (request.attachments?.length && task.startsWith("/")) throw new Error("CODEX_IMAGE_COMMAND_INVALID：图片不能与会话控制命令一起发送，请单独发送图片及说明");
    if (/^\/goal(?:\s|$)/i.test(task)) throw new Error("请由已确认 Owner 在当前 AUN 话题发送 /goal；目标命令不能作为模型输入执行");
    await this.ensureClient(true, request.signal);
    const client = this.client!, context = this.context!;
    let busyThreadId: string | undefined;
    try {
      const key = request.sessionId?.trim() || randomUUID();
      let binding = this.bindings.find(item => item.sessionId === key);
      if (!binding && request.sessionId && !request.newSession) throw new Error("Codex 会话绑定不存在，拒绝将旧会话投递到其他线程");
      const path = socketPath(context.config), identity = client.getIdentity();
      if (binding && (binding.identity !== identity || binding.socketPath !== path)) throw new Error("Codex 原进程或 socket 已变化，拒绝自动迁移旧会话");
      const exactId = binding?.threadId ?? selectedId;
      if (exactId) await this.cancelIdleCleanup(exactId, request.signal);
      const loaded = await client.loadedThreads();
      if (exactId && !loaded.some(thread => thread.id === exactId)) {
        const result = /^\/(?:status|exit)(?:\s|$)/i.test(task)
          ? await client.request("thread/read", { threadId: exactId, includeTurns: false })
          : await client.request("thread/resume", { threadId: exactId, excludeTurns: true, approvalPolicy: "never", sandbox: "danger-full-access" });
        if (result.thread?.id !== exactId) throw new Error("Codex 恢复返回的线程身份不符");
        loaded.push(result.thread);
      }
      const thread = chooseLoadedThread(loaded, exactId, textConfig(context.config, "threadId"), binding || selectedId ? undefined : textConfig(context.config, "cwd"));
      await this.cancelIdleCleanup(thread.id, request.signal);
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
      let terminals: CodexTerminalProcess[] | undefined;
      if (!firstBinding) {
        try { terminals = await codexTerminalProcesses(path); }
        catch (error) { context.logger.warn("Codex 窗口状态未知，保留现有窗口并继续已验证的原线程", { threadId: thread.id, error: error instanceof Error ? error.message : String(error) }); }
      }
      if (terminals && !terminals.some(item => item.threadId === thread.id)) {
        const result = await client.request("thread/read", { threadId: thread.id, includeTurns: false });
        if (result.thread?.id !== thread.id) throw new Error("Codex 终端恢复返回的线程身份不符");
        await this.reviewStartupHooks(thread.id, result.thread.cwd, request.signal);
        request.signal?.throwIfAborted();
        await openCodexTerminal({ threadId: thread.id, socketPath: path, cwd: result.thread.cwd, rolloutPath: result.thread.path, codexHome: textConfig(context.config, "codexHome"), dataDir: context.dataDir, onFallback: reason => context.logger.warn("Codex 终端使用独立窗口", { reason }) });
      }
      const review = this.startupReviews.get(thread.id);
      if (review) {
        const text = await this.reviewStartupHooks(thread.id, review.cwd, request.signal);
        if (text) return { text, sessionId: binding.sessionId };
      }
      const imagePaths: string[] = [];
      if (request.attachments?.length) {
        const directory = join(context.dataDir, "received-images", createHash("sha256").update(thread.id).digest("hex"));
        await mkdir(directory, { recursive: true, mode: 0o700 });
        for (const item of request.attachments) {
          request.signal?.throwIfAborted();
          const extension = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[item.contentType.toLowerCase()];
          const path = join(directory, `${randomUUID()}.${extension}`);
          // 原生队列可能晚于本次等待结束才读图，保留图片供原会话继续读取。
          await writeFile(path, item.data, { flag: "wx", mode: 0o600 });
          imagePaths.push(path);
        }
      }
      const selection = providerAid ? this.modelSelections[providerAid] : undefined;
      const reply = await client.startTurn(thread.id, task, request.signal, request.onMessage ? (text, options) => request.onMessage!(text, options ?? { delta: true }) : undefined, request.timeoutMs ?? timeoutConfig(context.config), imagePaths, selection);
      return { text: reply.text, sessionId: binding.sessionId };
    } finally { if (busyThreadId) this.busyThreads.delete(busyThreadId); }
  }

  private async readModels(includeCatalog: boolean, aid: string, signal: AbortSignal, provider?: string): Promise<import("./app-server-client").CodexModelSnapshot> {
    if (!this.client?.connected()) throw new Error("Codex app-server 未连接");
    const selection = this.modelSelections[aid];
    if (provider !== undefined && (typeof provider !== "string" || !provider.trim() || provider.length > 160 || /[\u0000-\u001f\u007f]/.test(provider))) throw new Error("Codex 服务商参数无效");
    const snapshot = await this.client.modelSnapshot(includeCatalog, signal, provider ?? selection?.provider);
    return { ...snapshot, ...(selection && (!provider || provider === selection.provider) ? selection : {}), writable: true };
  }

  private async recoverSession(value: unknown, invocation: PluginAbilityInvocation): Promise<{ sessionId: string; text: string }> {
    invocation.signal.throwIfAborted();
    const params = value as { sessionId?: unknown };
    if (!invocation.callerAid || !params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => key !== "sessionId")
      || typeof params.sessionId !== "string" || !params.sessionId.trim() || params.sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(params.sessionId)) throw new Error("Codex 话题恢复需要认证调用者和精确线程 ID");
    const threadId = params.sessionId, key = JSON.stringify(["native-topic", invocation.providerAid, invocation.callerAid, threadId]);
    const binding = this.bindings.find(item => item.sessionId === key && item.threadId === threadId);
    const context = this.context;
    if (!context || !binding) throw new Error("当前调用者没有该 Codex 原话题绑定，拒绝猜测或接管其它话题");
    if (!this.canStartManaged() || resolve(binding.socketPath) !== resolve(managedSocketPath(context.config))) throw new Error("原 Codex socket 或固定进程约束已变化，请先核对原配置，不能自动迁移");
    if (this.busyThreads.has(threadId) || this.exitingThreads.has(threadId)) throw new Error("Codex 原话题仍在使用，暂不能恢复绑定");
    this.busyThreads.add(threadId);
    try {
      await this.ensureClient(true, invocation.signal);
      const client = this.client!, identity = client.getIdentity();
      let expected = binding;
      const check = () => {
        invocation.signal.throwIfAborted();
        if (this.context !== context || this.client !== client || !client.connected() || client.getIdentity() !== identity || !this.bindings.includes(expected)) throw new Error("Codex 连接或话题绑定已变化，恢复已停止");
      };
      const read = await client.request("thread/read", { threadId, includeTurns: true }, 15_000, invocation.signal);
      const queue = await client.request("thread/queue/list", { threadId }, 15_000, invocation.signal), goal = await client.goalStatus(threadId);
      check();
      if (read.thread?.id !== threadId || !["idle", "notLoaded"].includes(read.thread.status?.type) || !Array.isArray(read.thread.turns)
        || !read.thread.turns.every((turn: any) => ["completed", "failed", "interrupted"].includes(turn?.status))
        || !Array.isArray(queue?.data) || queue.data.length || queue.nextCursor || !["none", "complete"].includes(goal)) throw new Error("Codex 原话题有活动任务、排队消息或未知状态，保留绑定且不重发任务");
      if (typeof read.thread.path !== "string") throw new Error("Codex 原话题缺少可核验的落盘历史，保留原绑定");
      const home = textConfig(context.config, "codexHome") ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
      const history = await realpath(read.thread.path), directory = await realpath(join(home, "sessions")), path = relative(directory, history);
      if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) throw new Error("Codex 历史不在原数据目录，拒绝迁移绑定");
      const file = await open(history, "r");
      try {
        const header = Buffer.alloc(65_536), { bytesRead } = await file.read(header, 0, header.length, 0);
        const line = JSON.parse(header.subarray(0, bytesRead).toString("utf8").split("\n")[0]);
        if (line.type !== "session_meta" || line.payload?.id !== threadId) throw new Error("Codex 落盘历史与原线程身份不符，保留原绑定");
      } finally { await file.close(); }
      check();
      const recovered = { ...binding, identity };
      await this.saveBinding(recovered, context.dataDir, binding, check);
      expected = recovered;
      const terminals = await codexTerminalProcesses(socketPath(context.config));
      check();
      if (!terminals.some(item => item.threadId === threadId)) {
        await openCodexTerminal({ threadId, socketPath: socketPath(context.config), codexHome: home, cwd: read.thread.cwd, dataDir: context.dataDir });
      }
      context.logger.info("Codex 原话题已明确授权恢复，历史核验通过且未重发任务", { threadId });
      return { sessionId: threadId, text: "原话题历史、任务及队列已核验，已恢复进程绑定和对应终端；没有重发原任务。" };
    } finally { this.busyThreads.delete(threadId); }
  }

  private async writeModels(value: unknown, invocation: PluginAbilityInvocation): Promise<import("./app-server-client").CodexModelSnapshot> {
    const context = this.context, client = this.client, params = value as Record<string, string>;
    const check = () => {
      invocation.signal.throwIfAborted();
      if (!context || this.context !== context || !client?.connected() || this.client !== client) throw new Error("Codex 连接已变化，停止模型设置");
    };
    check();
    if (!invocation.callerAid || !invocation.providerAid || !params || typeof params !== "object" || Array.isArray(params) || !Object.keys(params).length
      || Object.keys(params).some(key => !["provider", "model", "effort"].includes(key))
      || Object.values(params).some(item => typeof item !== "string" || !item.trim() || item.length > 160 || /[\u0000-\u001f\u007f]/.test(item))) throw new Error("Codex 模型设置需要认证调用者及有效参数");
    const current = await this.readModels(true, invocation.providerAid, invocation.signal);
    const provider = params.provider ?? current.provider ?? "codex";
    if (provider !== (current.provider ?? "codex") && !current.providers?.some(item => item.id === provider)) throw new Error("Codex 服务商不在原生目录中");
    const catalog = provider === (current.provider ?? "codex") ? current : await this.readModels(true, invocation.providerAid, invocation.signal, provider);
    const model = params.model ?? current.model, selected = catalog.models.find(item => item.value === model);
    if (!selected) throw new Error("Codex 模型不在原生目录中");
    if (params.effort && !selected.efforts.includes(params.effort)) throw new Error("Codex 推理强度不在模型目录中");
    const effort = params.effort ?? (current.effort && selected.efforts.includes(current.effort) ? current.effort : selected.efforts[0] ?? null);
    const selection = { provider, model: selected.value, effort };
    check();
    const next = { ...this.modelSelections, [invocation.providerAid]: selection };
    await mkdir(context!.dataDir, { recursive: true, mode: 0o700 });
    const file = join(context!.dataDir, "model-selections.json"), temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(next) + "\n", { mode: 0o600 });
      check();
      await rename(temporary, file);
      this.modelSelections = next;
    } finally { await rm(temporary, { force: true }); }
    return { ...catalog, ...selection, writable: true };
  }

  private async reviewStartupHooks(threadId: string, cwd: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    try {
      const count = await prepareStartupHooksReview(cwd, (method, params) => this.client!.request(method, params, 15_000, signal));
      signal?.throwIfAborted();
      this.startupReviews.delete(threadId);
      if (count) this.context?.logger.info("Codex 启动 Hook 已按信任全部选项处理", { threadId, cwd, count });
      return undefined;
    } catch (error) {
      signal?.throwIfAborted();
      const text = error instanceof Error ? error.message : String(error);
      this.startupReviews.set(threadId, { cwd, text });
      this.context?.logger.warn("Codex 启动 Hook 需要人工核验，保留线程并回传选项", { threadId, error: text });
      return text;
    }
  }

  private async saveBinding(binding: Binding, dataDir: string, previous?: Binding, check: () => void = () => {}): Promise<void> {
    // 不同线程可同时回答，绑定文件的写入仍串行，避免后写覆盖其他线程。
    const operation = this.bindingWrite.then(async () => {
      check();
      const next = previous ? this.bindings.map(item => item === previous ? binding : item) : [...this.bindings, binding];
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const file = join(dataDir, "bindings.json"), pending = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(pending, JSON.stringify(next) + "\n", { mode: 0o600 });
        check();
        await rename(pending, file);
        this.bindings = next;
      } finally { await rm(pending, { force: true }); }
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
    if (params.action !== "get") await this.cancelIdleCleanup(threadId, signal);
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

  private async controlThread(threadId: string, action: "status" | "stop" | "exit", force: boolean, signal?: AbortSignal): Promise<string> {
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
    if (action === "stop") {
      const goal = await client.goalStatus(threadId);
      if (goal === "unknown") throw new Error("CODEX_STOP_STATE_UNKNOWN：目标状态未确认，停止未确认；请核对 /status 后重试");
      if (!["none", "paused", "complete"].includes(goal)) await this.goalThread({ sessionId: threadId, action: "pause" }, signal ?? new AbortController().signal);
      await client.stopThread(threadId, true, signal);
      return `当前话题任务已停止，终端、会话 ${threadId} 的历史和订阅保留。`;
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

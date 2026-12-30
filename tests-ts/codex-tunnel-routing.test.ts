import assert from "node:assert/strict";
import test from "node:test";
import { chooseLoadedThread, type LoadedThread } from "../src-ts/plugins/codex-tunnel/thread-router";

test("只有一个加载线程时才自动绑定", () => {
  const thread: LoadedThread = { id: "thread-1", cwd: "C:/work" };
  assert.deepEqual(chooseLoadedThread([thread], undefined, undefined), thread);
});

test("多个加载线程时拒绝猜测", () => {
  assert.throws(() => chooseLoadedThread([
    { id: "thread-1", cwd: "C:/one" },
    { id: "thread-2", cwd: "C:/two" },
  ], undefined, undefined), /多个/);
});

test("已绑定线程必须精确存在", () => {
  assert.deepEqual(chooseLoadedThread([{ id: "thread-2", cwd: "C:/two" }], "thread-2", undefined).id, "thread-2");
  assert.throws(() => chooseLoadedThread([{ id: "thread-2", cwd: "C:/two" }], "thread-1", undefined), /未加载/);
});

test("目录切换后已绑定线程不再受初始 cwd 筛选", () => {
  const threads = [{ id: "thread-1", cwd: "/new" }];
  assert.equal(chooseLoadedThread(threads, "thread-1", undefined, "/old").id, "thread-1");
});

import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient, CodexAppServerError } from "../src-ts/plugins/codex-tunnel/app-server-client";
import * as terminal from "../src-ts/plugins/codex-tunnel/terminal";
import * as terminalProcess from "../src-ts/plugins/codex-tunnel/terminal-process";
import type { PluginContext } from "../src-ts/plugin";

test("Codex 两种任务入口将校验后的图片落盘并传入原生线程，非法附件不投递", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-images-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "image-thread", status: { type: "idle" } }]);
  t.mock.method(terminalProcess, "codexTerminalProcesses", async () => [{ threadId: "image-thread" }]);
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const seen: string[][] = [];
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string, task: string, _signal: unknown, _onMessage: unknown, _timeout: unknown, paths: string[]) => {
    assert.equal(id, "image-thread"); assert.equal(task, "请看图片");
    assert.equal(paths.length, 1);
    assert.deepEqual(await readFile(paths[0]), image);
    assert.ok(paths[0].startsWith(directory));
    seen.push(paths);
    return { threadId: id, turnId: "image-turn", text: "看到图片", status: "completed" };
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/task/run", signal: new AbortController().signal };
  await plugin.abilities.find(item => item.definition.path === "agent/task/switch")!.handler({ sessionId: "image-thread" }, invocation);
  const attachment = { kind: "image", filename: "样图.png", contentType: "image/png", data: image.toString("base64") };
  for (const path of ["agent/task/run", "agent/session/run"]) {
    const run = plugin.abilities.find(item => item.definition.path === path)!;
    assert.ok((run.definition.params_schema.properties as any).attachments);
    const params = { task: "请看图片", ...(path === "agent/session/run" ? { sessionId: "image-thread" } : {}), attachments: [attachment] };
    assert.equal((await run.handler(params, invocation) as any).text, "看到图片");
    for (const invalid of [{ ...attachment, data: "$$==" }, { ...attachment, contentType: "image/jpeg" }, { ...attachment, kind: "file", contentType: "text/plain" }]) {
      await assert.rejects(run.handler({ ...params, attachments: [invalid] }, invocation), /附件|图片/);
    }
  }
  assert.equal(seen.length, 2);
  assert.equal((plugin as any).attachmentInput, true);
});

test("精确线程任务可并发且不使用共享选择，未加载的历史恢复原线程", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-direct-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [], resumed: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "one", status: { type: "idle" } }]);
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    if (method === "hooks/list") return { data: [{ cwd: directory, hooks: [], warnings: [], errors: [] }] };
    if (method === "thread/read") return { thread: { id: params.threadId, cwd: directory, status: { type: "notLoaded" } } };
    assert.equal(method, "thread/resume"); resumed.push(params.threadId);
    return { thread: { id: params.threadId, cwd: directory, status: { type: "idle" } } };
  });
  t.mock.method(terminalProcess, "codexTerminalProcesses", async () => []);
  t.mock.method(terminal, "openCodexTerminal", async (options: terminal.CodexTerminalOptions) => {
    assert.equal(options.dataDir, directory, "恢复窗口必须沿用插件状态目录，避免混入其它实例");
  });
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => {
    started.push(id); if (id === "one") await gate;
    return { threadId: id, turnId: "turn", text: "完成", status: "completed" };
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const run = plugin.abilities.find(item => item.definition.path === "agent/session/run");
  assert.ok(run, "缺少精确会话执行能力");
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/session/run", signal: new AbortController().signal };
  const one = run.handler({ sessionId: "one", task: "慢任务" }, invocation);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await run.handler({ sessionId: "two", task: "快任务" }, invocation) as any).sessionId, "two");
    assert.deepEqual(started, ["one", "two"]);
    assert.deepEqual(resumed, ["two"]);
  } finally { release(); await one; }
});

test("目标控制使用精确原生线程和用户来源，暂停恢复保留用量，不进入模型", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-goal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls: Array<{ method: string; params: any }> = [];
  let goal: any = null, failure: Error | undefined, mismatch = false;
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "exact-thread", status: { type: "active" } }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async () => { throw new Error("目标命令不得进入模型"); });
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    calls.push({ method, params });
    if (failure) throw failure;
    assert.equal(params.threadId, "exact-thread");
    if (method === "thread/settings/update") { assert.equal(params.approvalPolicy, "never"); assert.deepEqual(params.sandboxPolicy, { type: "dangerFullAccess" }); return {}; }
    if (method === "thread/goal/get") return { goal };
    assert.equal(params.origin, "user");
    if (method === "thread/goal/clear") { const cleared = goal !== null; goal = null; return { cleared }; }
    assert.equal(method, "thread/goal/set");
    goal = { threadId: "exact-thread", objective: "原目标", status: "active", tokenBudget: null, tokensUsed: 91, timeUsedSeconds: 2, createdAt: 1, updatedAt: 2, ...goal,
      ...(params.objective === undefined ? {} : { objective: params.objective, tokensUsed: 0 }), ...(params.status ? { status: params.status } : {}) };
    return { goal: { ...goal, ...(mismatch ? { threadId: "other-thread" } : {}) } };
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const ability = plugin.abilities.find(item => item.definition.path === "agent/session/goal");
  assert.ok(ability, "必须声明目标控制能力");
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/session/goal", signal: new AbortController().signal };
  const invoke = (action: string, objective?: string) => ability.handler({ sessionId: "exact-thread", action, ...(objective === undefined ? {} : { objective }) }, invocation) as Promise<any>;
  assert.match((await invoke("get")).text, /未设置/);
  assert.match((await invoke("set", "完成迁移")).text, /完成迁移/);
  assert.deepEqual(calls.at(-1), { method: "thread/goal/set", params: { threadId: "exact-thread", origin: "user", objective: "完成迁移", status: "active" } });
  goal.tokensUsed = 91;
  assert.match((await invoke("pause")).text, /已暂停/);
  assert.deepEqual(calls.at(-1)?.params, { threadId: "exact-thread", origin: "user", status: "paused" });
  assert.equal(goal.tokensUsed, 91);
  assert.match((await invoke("resume")).text, /进行中/);
  assert.equal(goal.tokensUsed, 91);
  assert.match((await invoke("edit", "新目标")).text, /新目标/);
  assert.equal(goal.tokensUsed, 0);
  assert.match((await invoke("clear")).text, /已清除/);
  assert.match((await invoke("clear")).text, /未设置/);
  await assert.rejects(invoke("resume"), /未设置/);
  const before = calls.length;
  await assert.rejects(invoke("shell"), /参数/);
  await assert.rejects(invoke("set", "x".repeat(4001)), /4000/);
  await assert.rejects(invoke("pause", "不应重置"), /参数/);
  assert.equal(calls.length, before);
  failure = new CodexAppServerError("CODEX_RPC_-32601", "Method not found");
  await assert.rejects(invoke("get"), /升级 Codex/);
  failure = new CodexAppServerError("CODEX_RPC_TIMEOUT", "目标写入状态未知，不会自动重发");
  const start = calls.length;
  await assert.rejects(invoke("set", "不重试"), /状态未知/);
  assert.equal(calls.length - start, 1);
  failure = undefined; mismatch = true;
  await assert.rejects(invoke("set", "身份核验"), /身份/);
  await assert.rejects(plugin.handle({ task: "/goal 不能伪装用户指令", newSession: true }), /Owner/);
});

test("Codex 状态显示任务和终端内存，退出不归档且保留历史目录和读取", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-status-exit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let status = "active", terminalExists = true, loaded = true, modelCalls = 0;
  const requests: string[] = [];
  const thread = () => ({ id: "exact-thread", cwd: directory, title: "验收会话", status: { type: status } });
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => loaded ? [thread()] : []);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async () => { modelCalls++; return { threadId: "exact-thread", turnId: "one", text: "回答", status: "completed" }; });
  t.mock.method(CodexAppServerClient.prototype, "stopThread", async (id: string, force: boolean) => {
    assert.equal(id, "exact-thread"); if (!force) throw new Error("CODEX_BUSY：需要 /exit force"); status = "idle";
  });
  t.mock.method(terminalProcess, "codexTerminalProcesses", async () => terminalExists ? [{ pid: 123, start: "verified", threadId: "exact-thread", memoryBytes: 25 * 1024 * 1024 }] : []);
  t.mock.method(terminalProcess, "closeCodexTerminals", async (_socket: string, id: string) => { assert.equal(id, "exact-thread"); terminalExists = false; return 1; });
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    requests.push(method);
    assert.equal(params.threadId, "exact-thread");
    if (method === "thread/read") return { thread: thread() };
    if (method === "thread/unsubscribe") { loaded = false; status = "notLoaded"; return { status: "unsubscribed" }; }
    if (method === "thread/turns/list") return { data: [{ items: [{ type: "agentMessage", text: "保留的历史" }] }], nextCursor: null };
    throw new Error(`不允许的调用：${method}`);
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  await plugin.handle({ task: "建立绑定", sessionId: "host", newSession: true });
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/session/status", signal: new AbortController().signal };
  const ability = (path: string) => plugin.abilities.find(item => item.definition.path === path)!;
  const state = await ability("agent/session/status").handler({ sessionId: "exact-thread" }, invocation) as any;
  assert.match(state.text, /运行中/); assert.match(state.text, /有终端进程 · 25.0 MiB/);
  const stop = ability("agent/session/stop");
  assert.ok(stop, "需要独立的停止能力，不能将停止伪装为退出终端");
  t.mock.method(CodexAppServerClient.prototype, "goalStatus", async () => "none" as const);
  const stopped = await stop.handler({ sessionId: "exact-thread" }, invocation) as any;
  assert.match(stopped.text, /已停止/);
  assert.equal(terminalExists, true);
  assert.equal(loaded, true);
  assert.equal(requests.includes("thread/unsubscribe"), false);
  status = "active";
  await assert.rejects(ability("agent/session/exit").handler({ sessionId: "exact-thread" }, invocation), /CODEX_BUSY/);
  assert.equal(terminalExists, true);
  const result = await ability("agent/session/exit").handler({ sessionId: "exact-thread", force: true }, invocation) as any;
  assert.match(result.text, /历史保留/);
  const page = await ability("agent/task/recent").handler({ limit: 20 }, invocation) as any;
  assert.equal(page.sessions.length, 1); assert.match(page.sessions[0].title, /未加载（历史）.*未检测到对应终端/);
  const history = await ability("agent/task/read").handler({ sessionId: "exact-thread", limit: 20 }, invocation) as any;
  assert.equal(history.turns[0].text, "保留的历史");
  assert.equal(modelCalls, 1); assert.equal(requests.some(method => ["thread/archive", "thread/resume"].includes(method)), false);
});

test("宿主首轮 newSession 绑定原线程，续聊和插件重载仍保留同一会话", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-binding-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original-process");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-1" }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => { calls.push(id); return { threadId: id, turnId: "turn", text: "真实回复", status: "completed" }; });
  t.mock.method(terminalProcess, "codexTerminalProcesses", async () => [{ pid: 123, start: "verified", threadId: "thread-1", memoryBytes: 1024 }]);
  const context = { dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext;
  const plugin = new CodexTunnelPlugin(); await plugin.activate(context);
  const first = await plugin.handle({ sessionId: "host-session", newSession: true, task: "首次" });
  assert.equal(first.sessionId, "host-session");
  await plugin.handle({ sessionId: first.sessionId, task: "续聊" });
  await plugin.deactivate("reload"); await plugin.activate(context);
  await plugin.handle({ sessionId: first.sessionId, task: "重载续聊" });
  await assert.rejects(plugin.handle({ sessionId: "another-peer", newSession: true, task: "不能串会话" }), /其他 AUN 会话/);
  assert.deepEqual(calls, ["thread-1", "thread-1", "thread-1"]);
});

test("原 Codex 进程身份改变后拒绝把旧会话发给新进程", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let identity = "original", sent = 0;
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => identity);
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-1" }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async () => { sent++; return { threadId: "thread-1", turnId: "turn", text: "回复", status: "completed" }; });
  const context = { dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext;
  const plugin = new CodexTunnelPlugin(); await plugin.activate(context);
  await plugin.handle({ sessionId: "host-session", newSession: true, task: "首次" });
  await plugin.deactivate("reload"); identity = "replacement"; await plugin.activate(context);
  await assert.rejects(plugin.handle({ sessionId: "host-session", task: "续聊" }), /原进程或 socket 已变化/);
  assert.equal(sent, 1);
});

test("/cd 在原线程查询与切换，校验路径且不把命令交给模型", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-cd-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, "含空格 dir"); await mkdir(target);
  let cwd = directory, busy = false, sent = 0;
  const updated: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-1", cwd }]);
  t.mock.method(CodexAppServerClient.prototype, "threadSettings", async () => ({ threadId: "thread-1", cwd, busy }));
  t.mock.method(CodexAppServerClient.prototype, "updateThreadCwd", async (_id: string, value: string) => { updated.push(value); cwd = value; });
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async () => { sent++; return { threadId: "thread-1", turnId: "turn", text: "正常回复", status: "completed" }; });
  t.mock.method(terminalProcess, "codexTerminalProcesses", async () => [{ pid: 123, start: "verified", threadId: "thread-1", memoryBytes: 1024 }]);
  const context = { dataDir: directory, config: { cwd: directory }, logger: { error() {} } } as unknown as PluginContext;
  const plugin = new CodexTunnelPlugin(); await plugin.activate(context);
  assert.match((await plugin.handle({ sessionId: "host", newSession: true, task: "/cd" })).text, new RegExp(directory));
  const changed = await plugin.handle({ sessionId: "host", task: '/cd "含空格 dir"' });
  assert.equal(changed.sessionId, "host"); assert.ok(changed.text.includes(target));
  await assert.rejects(plugin.handle({ sessionId: "host", task: "/cd missing" }), /CODEX_CD_INVALID_PATH/);
  await assert.rejects(plugin.handle({ sessionId: "host", task: "/cd bindings.json" }), /CODEX_CD_INVALID_PATH/);
  busy = true;
  await assert.rejects(plugin.handle({ sessionId: "host", task: "/cd .." }), /CODEX_BUSY/);
  busy = false;
  await plugin.handle({ sessionId: "host", task: "/cd ~" });
  assert.equal(cwd, homedir()); assert.deepEqual(updated, [target, homedir()]); assert.equal(sent, 0);
  await plugin.deactivate("reload"); await plugin.activate(context);
  assert.equal((await plugin.handle({ sessionId: "host", task: "续聊" })).text, "正常回复");
  assert.equal(sent, 1);
});

test("多线程话题目录只读列出全部加载线程，选择后只向精确线程发消息", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-topics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sent: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-1", cwd: "/one", title: "第一个" }, { id: "thread-2", cwd: "/two", title: "第二个" }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => { sent.push(id); return { threadId: id, turnId: "turn", text: "精确回复", status: "completed" }; });
  const plugin = new CodexTunnelPlugin(); await plugin.activate({ dataDir: directory, config: { cwd: "/one" }, logger: { error() {} } } as unknown as PluginContext);
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/task/recent", signal: new AbortController().signal };
  const ability = (path: string) => { const item = plugin.abilities.find(a => a.definition.path === path); assert.ok(item, `缺少 ${path}`); return item; };
  const page = await ability("agent/task/recent").handler({ limit: 50 }, invocation) as any;
  assert.deepEqual(page.sessions.map((s: any) => s.id), ["thread-1", "thread-2"]); assert.deepEqual(sent, []);
  assert.ok(page.sessions[1].title.includes("第二个"));
  assert.equal(page.sessions[1].cwd, "/two");
  assert.ok(page.sessions[1].title.startsWith("第二个"), "状态不应挡在话题正文前面");
  assert.equal((ability("agent/task/recent").definition.result_schema as any).properties.sessions.items.properties.cwd.type, "string");
  const firstPage = await ability("agent/task/recent").handler({ limit: 1 }, invocation) as any;
  const secondPage = await ability("agent/task/recent").handler({ limit: 1, cursor: firstPage.nextCursor }, invocation) as any;
  assert.deepEqual([...firstPage.sessions, ...secondPage.sessions].map((s: any) => s.id), ["thread-1", "thread-2"]);
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string) => {
    if (method === "thread/turns/list") throw new CodexAppServerError("CODEX_RPC_-32600", "Invalid request: unknown variant `thread/turns/list`");
    return { thread: { id: "thread-2", turns: [{ items: [
    { id: "u1", type: "userMessage", content: [{ type: "text", text: "问题" }] },
    { id: "a1", type: "agentMessage", text: "回答" },
    { id: "tool1", type: "commandExecution", command: "内部工具内容" },
    ] }] } };
  });
  const read = await ability("agent/task/read").handler({ sessionId: "thread-2", limit: 1 }, invocation) as any;
  const nextRead = await ability("agent/task/read").handler({ sessionId: "thread-2", limit: 1, cursor: read.nextCursor }, invocation) as any;
  assert.deepEqual(read.turns.map((turn: any) => turn.text), ["回答"]);
  assert.deepEqual(nextRead.turns.map((turn: any) => turn.text), ["问题"]);
  await ability("agent/task/switch").handler({ sessionId: "thread-2" }, invocation);
  const response = await ability("agent/task/run").handler({ task: "测试" }, invocation) as any;
  assert.equal(response.sessionId, "thread-2"); assert.equal(response.text, "精确回复"); assert.deepEqual(sent, ["thread-2"]);
  await ability("agent/task/switch").handler({ sessionId: "thread-2" }, { ...invocation, callerAid: "other.agentid.cn" });
  await assert.rejects(ability("agent/task/run").handler({ task: "不能串线" }, { ...invocation, callerAid: "other.agentid.cn" }), /已绑定其他 AUN 会话/);
});

test("话题目录标题显示 Goal 状态，普通话题和未确认状态不误标记", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-goal-topics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [
    { id: "goal-thread", title: "目标话题", goalStatus: "active" },
    { id: "plain-thread", title: "普通话题", goalStatus: "none" },
    { id: "unknown-thread", title: "旧版话题", goalStatus: "unknown" },
  ]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const recent = plugin.abilities.find(item => item.definition.path === "agent/task/recent")!;
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/task/recent", signal: new AbortController().signal };
  const page = await recent.handler({ limit: 20 }, invocation) as any;
  const titles = Object.fromEntries(page.sessions.map((session: any) => [session.id, session.title]));
  assert.match(titles["goal-thread"], /^【Goal进行中】目标话题/);
  assert.equal(titles["plain-thread"].startsWith("普通话题"), true);
  assert.match(titles["unknown-thread"], /^【Goal状态未确认】旧版话题/);
});

test("话题目录按活动时间倒序分页，时间缺失置后且活动变化使旧游标失效", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-topics-order-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const threads = [
    { id: "a-old", updatedAt: "2026-11-22T01:00:00Z" },
    { id: "b-invalid", updatedAt: "无效时间" },
    { id: "z-new", updatedAt: "2026-11-23T01:00:00Z" },
    { id: "c-missing" },
    { id: "y-new", updatedAt: "2026-11-23T01:00:00Z" },
  ];
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => threads);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const recent = plugin.abilities.find(item => item.definition.path === "agent/task/recent")!;
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/task/recent", signal: new AbortController().signal };
  const first = await recent.handler({ limit: 2 }, invocation) as any;
  assert.deepEqual(first.sessions.map((item: any) => item.id), ["y-new", "z-new"]);
  const next = await recent.handler({ limit: 3, cursor: first.nextCursor }, invocation) as any;
  assert.deepEqual(next.sessions.map((item: any) => item.id), ["a-old", "b-invalid", "c-missing"]);
  threads.find(item => item.id === "a-old")!.updatedAt = "2026-11-24T01:00:00Z";
  await assert.rejects(recent.handler({ limit: 2, cursor: first.nextCursor }, invocation), /目录变化|游标/);
  assert.equal(((await recent.handler({ limit: 1 }, invocation)) as any).sessions[0].id, "a-old");
});

test("Codex 历史从最近消息向前分页，过滤工具并拒绝失效游标", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-history-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-history" }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  const items = [
    { id: "u1", type: "userMessage", content: [{ type: "text", text: "最早问题" }] },
    { id: "a1", type: "agentMessage", text: "较早回答" },
    { id: "tool", type: "commandExecution", text: "不显示的工具内容" },
    { id: "u2", type: "userMessage", content: [{ type: "text", text: "最近问题" }] },
    { id: "a2", type: "agentMessage", text: "最近回答" },
  ];
  const requests: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string) => {
    requests.push(method);
    if (method === "thread/turns/list") throw new CodexAppServerError("CODEX_RPC_-32601", "接口未支持");
    return { thread: { id: "thread-history", turns: [{ items }] } };
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const read = plugin.abilities.find(item => item.definition.path === "agent/task/read")!;
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/task/read", signal: new AbortController().signal };
  const page = await read.handler({ sessionId: "thread-history", limit: 2 }, invocation) as any;
  assert.deepEqual(page.turns.map((turn: any) => turn.text), ["最近问题", "最近回答"]);
  assert.equal(page.complete, false);
  const older = await read.handler({ sessionId: "thread-history", limit: 2, cursor: page.nextCursor }, invocation) as any;
  assert.deepEqual(older.turns.map((turn: any) => turn.text), ["最早问题", "较早回答"]);
  assert.equal(older.complete, true);
  assert.equal(older.nextCursor, undefined);
  await assert.rejects(read.handler({ sessionId: "thread-history", limit: 2, cursor: "eyJraW5kIjoicmVhZCJ9" }, invocation), /游标/);
  await assert.rejects(read.handler({ sessionId: "thread-history", limit: 2, cursor: page.nextCursor.replace("codex-recent:", "codex:") }, invocation), /游标/);
  await assert.rejects(read.handler({ sessionId: "thread-history", limit: 2, cursor: page.nextCursor.replace(/:\d+$/, ":999") }, invocation), /游标/);
  items.push({ id: "a3", type: "agentMessage", text: "新增回答" });
  await assert.rejects(read.handler({ sessionId: "thread-history", limit: 2, cursor: page.nextCursor }, invocation), /历史已变化|游标/);
  items.length = 0;
  const empty = await read.handler({ sessionId: "thread-history", limit: 20 }, invocation) as any;
  assert.deepEqual(empty.turns, []);
  assert.equal(empty.complete, true);
  assert.ok(requests.every(method => ["thread/read", "thread/turns/list"].includes(method)));
});

test("长历史使用原生小页读取最近消息，不请求整段线程正文", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-history-paged-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "long-thread" }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  const calls: string[] = [];
  let changed = false;
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    calls.push(method);
    assert.equal(method, "thread/turns/list", "不得读取超过上限的整段历史");
    assert.equal(params.threadId, "long-thread");
    assert.equal(params.itemsView, "summary");
    assert.equal(params.sortDirection, "desc");
    assert.ok(params.limit <= 10);
    const n = params.cursor ? 1 : 2;
    return { data: [{ id: `t${n}`, items: [
      { id: `u${n}`, type: "userMessage", content: [{ type: "text", text: `问题${n}` }] },
      { id: "tool", type: "commandExecution", output: "不显示的工具结果" },
      { id: `a${n}`, type: "agentMessage", text: changed ? "新回答" : `回答${n}` },
    ] }], nextCursor: params.cursor ? null : "older" };
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const read = plugin.abilities.find(item => item.definition.path === "agent/task/read")!;
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/task/read", signal: new AbortController().signal };
  const page = await read.handler({ sessionId: "long-thread", limit: 2 }, invocation) as any;
  assert.deepEqual(page.turns.map((item: any) => item.text), ["问题2", "回答2"]);
  assert.equal(page.complete, false);
  const half = await read.handler({ sessionId: "long-thread", limit: 1 }, invocation) as any;
  const rest = await read.handler({ sessionId: "long-thread", limit: 1, cursor: half.nextCursor }, invocation) as any;
  assert.deepEqual([half.turns[0].text, rest.turns[0].text], ["回答2", "问题2"]);
  const older = await read.handler({ sessionId: "long-thread", limit: 2, cursor: page.nextCursor }, invocation) as any;
  assert.deepEqual(older.turns.map((item: any) => item.text), ["问题1", "回答1"]);
  assert.equal(older.complete, true);
  changed = true;
  await assert.rejects(read.handler({ sessionId: "long-thread", limit: 2, cursor: page.nextCursor }, invocation), /历史已变化|游标/);
  assert.ok(calls.every(method => method === "thread/turns/list"));
});

test("新建任务创建新线程并打开对应 Codex 终端，不要求先有原线程", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-new-topic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started: terminal.CodexTerminalOptions[] = [];
  const hooksCalls: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => []);
  t.mock.method(CodexAppServerClient.prototype, "startThread", async (options: { cwd?: string }) => {
    assert.equal(options.cwd, directory);
    return { id: "thread-new", cwd: directory, title: "新话题" };
  });
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string) => {
    hooksCalls.push(method);
    if (method === "hooks/list") return { data: [{ cwd: directory, hooks: [
      { key: "hook-one", trustStatus: hooksCalls.filter(item => item === "hooks/list").length === 1 ? "modified" : "trusted", currentHash: "sha256:current" },
    ], warnings: [], errors: [] }] };
    assert.equal(method, "config/batchWrite");
    return { status: "ok" };
  });
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => ({ threadId: id, turnId: "turn", text: "新线程回复", status: "completed" }));
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(terminal, "openCodexTerminal", async (options: terminal.CodexTerminalOptions) => {
    assert.deepEqual(hooksCalls, ["hooks/list", "config/batchWrite", "hooks/list"], "启动终端前须先自动通过已核验 Hook");
    started.push(options);
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: { cwd: directory }, logger: { info() {}, error() {} } } as unknown as PluginContext);
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "devproj.agentid.cn", path: "agent/task/new", signal: new AbortController().signal };
  const ability = (path: string) => { const item = plugin.abilities.find(a => a.definition.path === path); assert.ok(item, `缺少 ${path}`); return item; };
  const created = await ability("agent/task/new").handler({}, invocation) as any;
  assert.equal(created.sessionId, "thread-new");
  assert.equal(created.title, `新话题（${directory}）`);
  assert.equal(started.length, 1);
  assert.equal(started[0].threadId, "thread-new");
  assert.equal(started[0].cwd, directory);
  assert.equal(started[0].dataDir, directory, "新窗口必须使用插件状态目录隔离目录组");
  assert.equal((started[0].socketPath as string).length > 0, true);
  await plugin.deactivate("stop");
});

test("Codex 插件保留工具元数据与正文 delta 的区别", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-tool-routing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, handler] of Object.entries({ connect: async () => {}, connected: () => true, getIdentity: () => "socket",
    loadedThreads: async () => [{ id: "tools", status: { type: "idle" } }], close: () => {},
    startTurn: async (_id: string, _text: string, _signal: AbortSignal, onMessage: any) => {
      await onMessage("执行命令", { toolCall: { callId: "t:1", name: "shell", status: "running", summary: "执行命令" } });
      await onMessage("原会话此前任务结果", { delta: false });
      await onMessage("完整正文");
      return { threadId: "tools", turnId: "t", text: "完整正文", status: "completed" };
    },
  })) t.mock.method(CodexAppServerClient.prototype as any, name, handler);
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const seen: any[] = [];
  assert.equal((await plugin.handle({ task: "检查", onMessage: async (text, options) => { seen.push({ text, options }); } })).text, "完整正文");
  assert.equal(seen[0].options.toolCall.callId, "t:1");
  assert.equal(seen[0].options.delta, undefined);
  assert.deepEqual(seen[1], { text: "原会话此前任务结果", options: { delta: false } });
  assert.deepEqual(seen[2], { text: "完整正文", options: { delta: true } });
});

test("窗口进程查询失败时仍投递已验证原线程，不把未知状态当成窗口已关闭", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-window-unknown-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let submitted = 0, opened = 0;
  const warnings: string[] = [];
  for (const [name, handler] of Object.entries({ connect: async () => {}, connected: () => true, getIdentity: () => "socket", close: () => {},
    loadedThreads: async () => [{ id: "exact", status: { type: "idle" } }],
    startTurn: async (id: string) => { assert.equal(id, "exact"); submitted++; return { threadId: id, turnId: "turn", text: "已收到", status: "completed" }; },
  })) t.mock.method(CodexAppServerClient.prototype as any, name, handler);
  t.mock.method(terminalProcess, "codexTerminalProcesses", async () => { throw new Error("Windows 进程查询超时"); });
  t.mock.method(terminal, "openCodexTerminal", async () => { opened++; });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { error() {}, warn(text: string) { warnings.push(text); } } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const first = await plugin.handle({ task: "创建绑定" });
  assert.equal((await plugin.handle({ task: "继续原任务", sessionId: first.sessionId })).text, "已收到");
  assert.equal(submitted, 2);
  assert.equal(opened, 0);
  assert.equal(warnings.length, 1);
});

test("持续事件订阅等待未加载历史，原线程恢复后继续回传且不主动恢复终端", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-offline-events-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let loaded = false, subscribed = 0;
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => loaded ? [{ id: "saved", status: { type: "idle" } }] : []);
  t.mock.method(CodexAppServerClient.prototype, "subscribeThread", async (id: string) => { assert.equal(id, "saved"); assert.equal(loaded, true); subscribed++; });
  t.mock.method(CodexAppServerClient.prototype, "goalStatus", async () => "none" as const);
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    assert.equal(method, "thread/read");
    return { thread: { id: params.threadId, status: { type: loaded ? "idle" : "notLoaded" } } };
  });
  t.mock.method(CodexAppServerClient.prototype, "threadEvents", (id: string, cursor?: string) => {
    assert.equal(id, "saved");
    assert.ok(cursor === undefined || cursor === "live:0");
    return { cursor: "live:0", events: cursor ? [{ type: "text" as const, text: "原终端的新回复" }] : [] };
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: {}, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const events = plugin.abilities.find(item => item.definition.path === "agent/session/events")!;
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/session/events", signal: new AbortController().signal };
  let page = await events.handler({ sessionId: "saved" }, invocation) as any;
  assert.equal(subscribed, 0); assert.deepEqual(page.events, []); assert.equal(page.running, false); assert.equal(page.goalStatus, "unknown");
  page = await events.handler({ sessionId: "saved", cursor: page.cursor }, invocation) as any;
  assert.equal(subscribed, 0);
  loaded = true;
  page = await events.handler({ sessionId: "saved", cursor: page.cursor }, invocation) as any;
  assert.equal(subscribed, 1);
  page = await events.handler({ sessionId: "saved", cursor: page.cursor }, invocation) as any;
  assert.equal(subscribed, 1); assert.equal(page.events[0].text, "原终端的新回复");
});


test("启动 Hook 无法自动核验时保留新线程，普通消息与 Goal 都回传完整选项", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-hook-fallback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let created = 0, turns = 0, opened = 0;
  const calls: string[] = [];
  for (const [name, handler] of Object.entries({ connect: async () => {}, connected: () => true, getIdentity: () => "original", close: () => {},
    loadedThreads: async () => [{ id: "hook-thread", cwd: directory, status: { type: "idle" } }],
    startThread: async () => { created++; return { id: "hook-thread", cwd: directory }; },
    startTurn: async () => { turns++; throw new Error("未处理启动菜单不得发送模型任务"); },
    request: async (method: string) => {
      calls.push(method);
      assert.equal(method, "hooks/list");
      return { data: [{ cwd: directory, hooks: [], warnings: ["清单不可读"], errors: [] }] };
    },
  })) t.mock.method(CodexAppServerClient.prototype as any, name, handler);
  t.mock.method(terminal, "openCodexTerminal", async () => { opened++; });
  t.mock.method(terminalProcess, "codexTerminalProcesses", async () => [{ threadId: "hook-thread" }]);
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: directory, config: { cwd: directory }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("reload"));
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "devproj.agentid.cn", path: "agent/task/new", signal: new AbortController().signal };
  const ability = (path: string) => plugin.abilities.find(a => a.definition.path === path)!;
  const selected = await ability("agent/task/new").handler({}, invocation) as any;
  assert.equal(selected.sessionId, "hook-thread");
  for (const [path, params] of [
    ["agent/session/run", { sessionId: selected.sessionId, task: "继续" }],
    ["agent/session/goal", { sessionId: selected.sessionId, action: "set", objective: "验收目标" }],
  ] as const) {
    const result = await ability(path).handler(params, invocation) as any;
    assert.equal(result.sessionId, selected.sessionId);
    assert.match(result.text, /CODEX_HOOK_REVIEW_REQUIRED/);
    assert.match(result.text, /1\. 检查 Hooks[\s\S]*2\. 信任全部并继续[\s\S]*3\. 不信任继续/);
  }
  assert.equal(created, 1); assert.equal(opened, 1); assert.equal(turns, 0);
  assert.ok(calls.every(method => method === "hooks/list"));
});

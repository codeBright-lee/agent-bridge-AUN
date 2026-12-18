import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import * as processes from "../src-ts/plugins/codex-tunnel/terminal-process";
import * as terminal from "../src-ts/plugins/codex-tunnel/terminal";
import type { PluginContext } from "../src-ts/plugin";

const HOUR = 60 * 60 * 1000;
async function idleFixture(t: any, config: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "codex-idle-")), socketPath = join(root, "socket"), now = Date.now();
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const state = { status: "idle", goal: "none", updatedAt: now / 1000, queue: { data: [] } as any,
    processes: [{ pid: 10, start: "1", threadId: "owned", memoryBytes: 100, managed: true }] as processes.CodexTerminalProcess[],
    closed: [] as string[], requests: [] as string[], disconnected: false, activity: undefined as ((id: string) => void) | undefined,
    beforeClose: undefined as (() => Promise<void>) | undefined };
  t.mock.method(CodexAppServerClient.prototype, "connect", async function(this: any) { state.activity = this.options.onThreadActivity; });
  t.mock.method(CodexAppServerClient.prototype, "connected", () => !state.disconnected);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "goalStatus", async () => state.goal);
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "owned", updatedAt: new Date(state.updatedAt * 1000).toISOString(), status: { type: state.status }, goalStatus: state.goal }]);
  t.mock.method(CodexAppServerClient.prototype, "stopThread", async (_id: string, force: boolean) => { assert.equal(force, false); await state.beforeClose?.(); });
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    state.requests.push(method);
    if (method === "thread/queue/list") return state.queue;
    if (method === "thread/unsubscribe") return { status: "unsubscribed" };
    assert.equal(method, "thread/read");
    return { thread: { id: params.threadId, updatedAt: state.updatedAt, status: { type: state.status } } };
  });
  t.mock.method(processes, "codexTerminalProcesses", async () => state.processes);
  t.mock.method(processes, "closeCodexTerminals", async (_socket: string, id: string, signal: AbortSignal, managedOnly: boolean) => {
    signal.throwIfAborted(); assert.equal(managedOnly, true, "自动清理必须只关闭受管进程");
    state.closed.push(id); state.processes = state.processes.filter(row => row.threadId !== id || !row.managed); return 1;
  });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: root, config: { socketPath, ...config }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const tick = async (ms: number) => { t.mock.timers.tick(ms); for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
  return { state, plugin, tick };
}

test("默认观察满 24 小时才清理 Tunnel 终端，未绑定的新终端也能清理", async t => {
  const { state, tick } = await idleFixture(t);
  await tick(60_000);
  await tick(24 * HOUR - 60_000);
  assert.deepEqual(state.closed, []);
  await tick(60_000);
  assert.deepEqual(state.closed, ["owned"]);
  assert.ok(state.requests.includes("thread/unsubscribe"));
  assert.ok(!state.requests.some(method => ["thread/archive", "thread/start", "thread/resume"].includes(method)));
});

test("自定义时长与同线程手动终端隔离，用户自建和归属未知的终端保留", async t => {
  const { state, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
  state.processes.push({ pid: 11, start: "1", threadId: "owned", memoryBytes: 100 }, { pid: 12, start: "1", threadId: "manual", memoryBytes: 100 });
  await tick(1000); await tick(1000);
  assert.deepEqual(state.closed, ["owned"]);
  assert.deepEqual(state.processes.map(row => row.pid), [11, 12]);
});

for (const timeout of [0, -1, 0.5, "1000", NaN, Infinity]) {
  test(`清理配置 ${timeout} 不会意外缩短默认期限`, async t => {
    const { state, tick } = await idleFixture(t, { terminalIdleTimeoutMs: timeout });
    await tick(1000); await tick(1000);
    assert.deepEqual(state.closed, []);
    if (timeout === 0) { await tick(48 * HOUR); assert.deepEqual(state.requests, []); }
  });
}

for (const condition of ["active", "systemError", "goal", "unknownGoal", "pausedGoal", "queued", "queueCursor", "invalidQueue", "recent", "invalidTime", "disconnected"]) {
  test(`自动清理保留仍有活动或状态未确认的终端：${condition}`, async t => {
    const { state, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
    await tick(1000);
    if (["active", "systemError"].includes(condition)) state.status = condition;
    if (condition === "goal") state.goal = "active";
    if (condition === "unknownGoal") state.goal = "unknown";
    if (condition === "pausedGoal") state.goal = "paused";
    if (condition === "queued") state.queue = { data: [{ id: "queued" }] };
    if (condition === "queueCursor") state.queue = { data: [], nextCursor: "more" };
    if (condition === "invalidQueue") state.queue = {};
    if (condition === "recent") state.updatedAt = (Date.now() + 500) / 1000;
    if (condition === "invalidTime") state.updatedAt = NaN;
    if (condition === "disconnected") state.disconnected = true;
    await tick(1000);
    assert.deepEqual(state.closed, []);
  });
}

test("本地输入或工具事件重置空闲计时", async t => {
  const { state, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
  await tick(1000); await tick(500);
  assert.equal(typeof state.activity, "function"); state.activity!("owned");
  await tick(500); assert.deepEqual(state.closed, []);
  await tick(1000); assert.deepEqual(state.closed, ["owned"]);
});

test("退出前收到新活动会中止清理", async t => {
  const { state, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
  state.beforeClose = async () => { state.activity!("owned"); };
  await tick(1000); await tick(1000);
  assert.deepEqual(state.closed, []);
});

test("原生切到其它话题后的活动也会阻止旧启动线程触发关窗", async t => {
  const { state, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
  await tick(1000); await tick(500); state.activity!("switched-thread");
  await tick(500); assert.deepEqual(state.closed, []);
  await tick(1000); assert.deepEqual(state.closed, ["owned"]);
});

for (const condition of ["active", "goal", "queue", "recent", "unknown"]) {
  test(`切换后其它话题仍有任务或状态未知时保留受管窗口：${condition}`, async t => {
    const { state, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
    await tick(1000);
    t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "switched-thread", updatedAt: new Date(state.updatedAt * 1000 + (condition === "recent" ? 1500 : 0)).toISOString(), status: { type: condition === "active" ? "active" : "idle" }, goalStatus: condition === "goal" ? "active" : condition === "unknown" ? "unknown" : "none" }]);
    if (condition === "queue") state.queue = { data: [{ id: "pending" }] };
    await tick(1000); assert.deepEqual(state.closed, []);
  });
}

test("清理过程中收到新消息会等待取消后投递，显式退出仍保持互斥", async t => {
  const { state, plugin, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
  const original = CodexAppServerClient.prototype.request;
  let entered = false, delivered = 0;
  t.mock.method(CodexAppServerClient.prototype, "request", async function(this: CodexAppServerClient, method: string, params: any, timeout?: number, signal?: AbortSignal): Promise<any> {
    if (method === "thread/read" && signal) {
      entered = true;
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return original.call(this, method, params, timeout, signal);
  });
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async () => { delivered++; return { text: "已继续" }; });
  (plugin as any).bindings = [{ sessionId: "host", threadId: "owned", identity: "original", socketPath: (plugin as any).context.config.socketPath }];
  await tick(1000); await tick(1000); assert.ok(entered);
  assert.equal((await plugin.handle({ sessionId: "host", task: "继续" })).text, "已继续");
  assert.equal(delivered, 1); assert.deepEqual(state.closed, []);
  (plugin as any).exitingThreads.add("owned");
  await assert.rejects(plugin.handle({ sessionId: "host", task: "再继续" }), /正在退出/);
});

test("卸载插件停止定时清理", async t => {
  const { state, plugin, tick } = await idleFixture(t, { terminalIdleTimeoutMs: 1000 });
  await tick(1000); await plugin.deactivate("reload"); await tick(2000);
  assert.deepEqual(state.closed, []);
});

for (const previousRecord of [false, true]) for (const initiallyLoaded of [false, true]) {
  test(`手动关窗后恢复原线程且不重复开窗：受管记录 ${previousRecord}，线程已加载 ${initiallyLoaded}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "codex-idle-resume-")), socketPath = join(root, "socket");
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "bindings.json"), JSON.stringify([{ sessionId: "host", threadId: "owned", identity: "original", socketPath }]));
    if (previousRecord) await writeFile(join(root, "managed-terminals.json"), JSON.stringify(["owned"]));
    let resumed = 0, opened = 0, loaded = initiallyLoaded, terminalExists = false;
    t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
    t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
    t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
    t.mock.method(CodexAppServerClient.prototype, "close", () => {});
    t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => loaded ? [{ id: "owned", cwd: root, status: { type: "idle" } }] : []);
    t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
      if (method === "hooks/list") return { data: [{ cwd: root, hooks: [], warnings: [], errors: [] }] };
      assert.equal(params.threadId, "owned");
      assert.ok(["thread/resume", "thread/read"].includes(method));
      if (method === "thread/resume") { resumed++; loaded = true; }
      return { thread: { id: "owned", cwd: root, status: { type: "idle" } } };
    });
    t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => {
      assert.equal(id, "owned"); return { threadId: id, turnId: "continued", status: "completed", text: "原会话续聊" };
    });
    t.mock.method(processes, "codexTerminalProcesses", async () => terminalExists ? [{ pid: 10, start: "1", threadId: "owned", memoryBytes: 100 }] : []);
    t.mock.method(terminal, "openCodexTerminal", async (options: Parameters<typeof terminal.openCodexTerminal>[0]) => {
      assert.equal(options.threadId, "owned"); assert.equal(options.socketPath, socketPath);
      assert.equal(options.dataDir, root); assert.equal(options.cwd, root);
      opened++; terminalExists = true;
    });
    const plugin = new CodexTunnelPlugin();
    await plugin.activate({ dataDir: root, config: { socketPath }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
    t.after(() => plugin.deactivate("stop"));
    assert.equal((await plugin.handle({ sessionId: "host", task: "继续" })).text, "原会话续聊");
    assert.equal(resumed, initiallyLoaded ? 0 : 1); assert.equal(opened, 1);
    assert.equal((await plugin.handle({ sessionId: "host", task: "再聊一句" })).text, "原会话续聊");
    assert.equal(resumed, initiallyLoaded ? 0 : 1); assert.equal(opened, 1);
  });

}

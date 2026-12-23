import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { abortable, type AgentRequest } from "../src-ts/agent";
import { PluginManager } from "../src-ts/plugin-manager";
import { VersionManager } from "../src-ts/version-manager";
import { AunNativeTopics } from "../src-ts/plugins/aun/native-topics";
import { AunPlugin } from "../src-ts/plugins/aun/index";

const TWO_HOURS = 2 * 60 * 60 * 1000;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) { if (check()) return; await flush(); }
  assert.ok(check(), "等待预期状态超时");
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function cancelled(task: Promise<unknown>, pattern = /PLUGIN_UPGRADE_WAIT_TIMEOUT/) {
  const checked = assert.rejects(task, pattern);
  void checked.catch(() => undefined);
  return checked;
}

async function fixture(t: TestContext, run: (f: {
  manager: PluginManager; gate: ReturnType<typeof deferred>; cleanup: ReturnType<typeof deferred>;
  state: any; upgrade: (id?: string) => Promise<unknown>; add: (id: string, type?: string) => Promise<void>;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mab-upgrade-deadline-"));
  const key = `upgrade-${randomUUID()}`;
  const gate = deferred(); const cleanup = deferred();
  const state: any = { contexts: {}, signals: [], stopping: [], cleanupOptions: [], fail: false, holdCleanup: false, ignoreSignal: false };
  state.run = async (request: AgentRequest) => {
    state.signals.push(request.signal);
    state.request = request;
    await (state.ignoreSignal ? gate.promise : abortable(gate.promise, request.signal));
    await request.onMessage?.("旧任务的迟到回复");
    return { text: "旧任务完成" };
  };
  (globalThis as any)[key] = state;
  const stateDir = join(root, "state");
  await mkdir(join(stateDir, "npm"), { recursive: true });
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir,
    versions: new VersionManager({ stateDir, npm: async () => '"1.0.1"' }), publisherResolver: async () => "m2lihui" });
  const log = manager.log.bind(manager);
  manager.log = (level, message, fields, source) => {
    if (message.startsWith("插件升级等待旧任务结束：")) state.waiting = true;
    log(level, message, fields, source);
  };
  const pending: Promise<unknown>[] = [];
  const add = async (id: string, type = "agent") => {
    for (const [dir, version] of [[join(root, "plugins", id), "1.0.0"], [join(stateDir, "downloads", (id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`), "1.0.1", "node_modules", (id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`)), "1.0.1"]]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: (id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`), version, agentBridge: { id, plugin: "./plugin.json" } }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version, entry: "index.js", apiVersion: "1", capabilities: type === "channel" ? ["channel"] : id === "personal-assistant" ? ["chat", "management"] : ["chat", "model-provider", ...(id === "doubao" ? ["desktop-layouts"] : [])] }));
      await writeFile(join(dir, "index.js"), `
const state=globalThis[${JSON.stringify(key)}];
module.exports=class {
  constructor(){this.pending=new Set();this.modelProvider={complete:r=>this.handle({task:r.prompt,...r})}}
  get sessionOperations(){return ['new']}
  async controlSession(r){return {...await this.handle({...r,task:'/new'}),sessionId:r.sessionId}}
  async activate(c){this.context=c;state.contexts[${JSON.stringify(id)}]=${JSON.stringify(type)}==='channel'?{...c,ingress:{publish:async m=>{const task=c.ingress.publish(m);this.pending.add(task);try{return await task}finally{this.pending.delete(task)}}}}:c;this.dispose=c.http.register('GET','/${id}/deadline',(_q,r)=>r.end('${version}'));if('${version}'==='1.0.1'&&state.fail)throw Error('新版启动失败')}
  async deactivate(reason,options){state.stopping.push('${id}@${version}');state.cleanupOptions.push(options);await Promise.allSettled([...this.pending]);if('${version}'==='1.0.0'&&state.failCleanup){state.failCleanup=false;throw Error('旧插件清理失败')}if('${version}'==='1.0.0'&&state.holdCleanup)await state.cleanup;this.dispose();this.context.http.unregister()}
  async health(){return {status:'ready'}}
  async handle(r){if('${version}'!=='1.0.0')return {text:'新版完成'};const task=state.run(r);this.pending.add(task);try{return await task}finally{this.pending.delete(task)}}
};`);
    }
    await manager.discover(); await manager.start(id);
  };
  state.cleanup = cleanup.promise;
  const upgrade = (id = "demo") => {
    state.waiting = false;
    const promise = manager.upgradePackage(id, (id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`), "1.0.1");
    pending.push(promise); void promise.catch(() => undefined);
    return promise;
  };
  try {
    await add("demo");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await run({ manager, gate, cleanup, state, upgrade, add });
  } finally {
    gate.resolve(); cleanup.resolve();
    t.mock.timers.reset();
    await Promise.allSettled(pending);
    for (const plugin of manager.list()) if (manager.get(plugin.id)?.instance) await manager.stop(plugin.id);
    await manager.logs.flush();
    delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
  }
}

test("插件升级等待满两小时暂缓升级，当前任务与实例继续运行", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const task = manager.handle("demo", { task: "长任务" });
    await until(() => state.signals.length === 1);
    const instance = manager.get("demo")!.instance;
    const updated = upgrade();
    const timeout = cancelled(updated, /PLUGIN_UPGRADE_WAIT_TIMEOUT.*当前任务继续执行/);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS - 1); await flush();
    assert.equal(state.signals[0].aborted, false);
    t.mock.timers.tick(1); await flush();
    await timeout;
    assert.equal(state.signals[0].aborted, false);
    assert.equal(manager.get("demo")!.instance, instance);
    assert.equal(manager.get("demo")!.record.status, "ready");
    assert.equal(manager.get("demo")!.record.version, "1.0.0");
    assert.deepEqual(state.stopping, []);
    gate.resolve();
    assert.equal((await task).text, "旧任务完成");
    await manager.logs.flush();
    assert.ok((await manager.logs.page()).logs.some(log => log.fields?.code === "PLUGIN_UPGRADE_WAIT_TIMEOUT"));
  });
});


for (const finish of ["自然完成", "超过两小时"] as const) test(`Ability 升级等待${finish}前保留原调用和实时输出`, async t => {
  await fixture(t, async ({ manager, state, gate, add, upgrade }) => {
    await add("aun", "channel");
    await manager.saveConfig("aun", { bindings: { "codex-test.agentid.cn": "demo" } });
    const cleanupCount = state.cleanupOptions.length;
    const instance = manager.get("demo")!.instance!;
    (instance as any).abilities = [{
      definition: { path: "agent/session/run", name: "执行原会话", summary: "等待原会话执行完成", params_schema: { type: "object" }, result_schema: { type: "object" },
        effects: ["system.interact"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 86400 },
      handler: async (_params: unknown, invocation: any) => {
        state.invocation = invocation;
        await abortable(gate.promise, invocation.signal);
        return { text: "原会话执行完成" };
      },
    }];
    const messages: unknown[] = [];
    const task = state.contexts.aun.callPluginAbility("demo", "agent/session/run", {}, {
      providerAid: "codex-test.agentid.cn", callerAid: "devproj.agentid.cn",
      onMessage: async (text: string, options: unknown) => { messages.push({ text, options }); },
    });
    void task.catch(() => undefined);
    await until(() => !!state.invocation);
    const updated = upgrade();
    const timeout = finish === "超过两小时" ? cancelled(updated, /当前任务继续执行/) : undefined;
    await until(() => state.waiting);
    await flush();
    assert.equal(state.invocation.signal.aborted, false, "不能在等待开始时撤销原生任务");
    const tool = { callId: "shell-1", name: "shell", status: "running", summary: "执行命令", arguments: '{"command":"node --version"}' };
    await state.invocation.onMessage("执行命令", { toolCall: tool });
    assert.deepEqual(messages, [{ text: "执行命令", options: { toolCall: tool } }]);
    t.mock.timers.tick(TWO_HOURS - 1); await flush();
    assert.equal(state.invocation.signal.aborted, false);
    assert.equal(manager.get("demo")!.instance, instance);
    if (finish === "自然完成") {
      gate.resolve();
      assert.deepEqual(await task, { text: "原会话执行完成" });
    } else {
      t.mock.timers.tick(1); await flush();
      await timeout;
      assert.equal(state.invocation.signal.aborted, false);
      await state.invocation.onMessage("升级暂缓后仍能回传", {});
      gate.resolve();
      assert.deepEqual(await task, { text: "原会话执行完成" });
    }
    if (!timeout) await updated;
    assert.equal(manager.get("demo")!.record.version, timeout ? "1.0.0" : "1.0.1");
    assert.deepEqual(state.cleanupOptions.slice(cleanupCount), timeout ? [] : [{ preserveDesktop: true }]);
  });
});

test("升级等待真实 AUN 原生任务的异步核验及最终回包", async t => {
  await fixture(t, async ({ manager, state, gate, add, upgrade }) => {
    await add("codex-tunnel"); await add("aun", "channel");
    const provider = "codex-test.agentid.cn";
    await manager.saveConfig("aun", { bindings: { [provider]: "codex-tunnel" } });
    const tracker = new AunPlugin();
    (tracker as any).bindings = { [provider]: "codex-tunnel" };
    manager.get("aun")!.instance!.waitForPendingMessages = tracker.waitForPendingMessages.bind(tracker);
    (manager.get("codex-tunnel")!.instance as any).abilities = [{
      definition: { path: "agent/session/run", name: "执行原会话", summary: "等待原会话执行完成", params_schema: { type: "object" }, result_schema: { type: "object" },
        effects: ["system.interact"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 86400 },
      handler: async () => { state.nativeStarted = true; await gate.promise; return { sessionId: "native-session", text: "完整最终答案" }; },
    }];
    const topics = new AunNativeTopics(state.contexts.aun);
    const guard = async () => { await flush(); assert.equal(manager.get("codex-tunnel")!.record.status, "ready"); };
    const delivered = deferred();
    const task = (async () => {
      const result = await topics.run({ agentPlugin: "codex-tunnel", providerAid: provider, callerAid: "devproj.agentid.cn", association: "test" },
        "native-session", "继续原任务", new AbortController().signal, guard);
      state.delivering = true;
      await delivered.promise;
      await guard();
      state.finalAnswer = result.text;
    })();
    const key = JSON.stringify([provider, "devproj.agentid.cn", "test-thread"]);
    (tracker as any).pendingMessages.set(key, task);
    void task.finally(() => (tracker as any).pendingMessages.delete(key)).catch(() => undefined);
    try {
      await until(() => !!state.nativeStarted);
      const updated = upgrade("codex-tunnel");
      await until(() => state.waiting);
      gate.resolve(); await until(() => state.delivering);
      assert.equal(manager.get("codex-tunnel")!.record.version, "1.0.0");
      delivered.resolve(); await task; await updated;
      assert.equal(state.finalAnswer, "完整最终答案");
      assert.equal(manager.get("codex-tunnel")!.record.version, "1.0.1");
    } finally { delivered.resolve(); }
  });
});

for (const finish of ["自然完成", "超时暂缓"] as const) test(`AUN 回包等待${finish}不影响其它 Agent`, async t => {
  await fixture(t, async ({ manager, state, gate, add, upgrade }) => {
    await add("aun", "channel");
    const tracker = new AunPlugin();
    manager.get("aun")!.instance!.waitForPendingMessages = tracker.waitForPendingMessages.bind(tracker);
    (tracker as any).bindings = { "codex-test.agentid.cn": "demo", "other-test.agentid.cn": "other" };
    const pending = new Map<string, Promise<void>>();
    (tracker as any).pendingMessages = pending;
    const key = JSON.stringify(["codex-test.agentid.cn", "devproj.agentid.cn", "test-thread"]);
    const unrelated = JSON.stringify(["other-test.agentid.cn", "devproj.agentid.cn", "other-thread"]);
    pending.set(key, gate.promise);
    pending.set(unrelated, new Promise<void>(() => undefined));
    void gate.promise.then(() => pending.delete(key));
    const updated = upgrade();
    const timeout = finish === "超时暂缓" ? cancelled(updated) : undefined;
    await until(() => state.waiting); await flush();
    assert.equal(manager.get("demo")!.record.status, "ready");
    if (timeout) {
      t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
      assert.equal(manager.get("demo")!.record.version, "1.0.0");
      assert.equal(manager.get("demo")!.record.status, "ready");
    } else { gate.resolve(); await updated; assert.equal(manager.get("demo")!.record.version, "1.0.1"); }
    assert.equal(pending.get(unrelated) instanceof Promise, true);
  });
});

for (const target of ["aun", "demo"] as const) test(`升级 ${target} 时保留活动 Goal 及待回传工具`, async t => {
  await fixture(t, async ({ manager, state, gate, add, upgrade }) => {
    await add("aun", "channel");
    const tracker = new AunPlugin();
    (tracker as any).bindings = { "codex-test.agentid.cn": "demo" };
    manager.get("aun")!.instance!.waitForPendingMessages = tracker.waitForPendingMessages.bind(tracker);
    const key = JSON.stringify(["codex-test.agentid.cn", "devproj.agentid.cn", "goal-thread"]);
    (tracker as any).codexGoalWatches.set(key, { done: gate.promise });
    const tool = deferred();
    (tracker as any).toolDeliveries.add(tool.promise);
    void gate.promise.then(() => (tracker as any).codexGoalWatches.delete(key));
    void tool.promise.then(() => (tracker as any).toolDeliveries.delete(tool.promise));
    try {
      const updated = upgrade(target);
      await until(() => state.waiting); await flush();
      assert.equal(manager.get(target)!.record.status, "ready");
      gate.resolve(); await flush();
      assert.equal(manager.get(target)!.record.version, "1.0.0");
      tool.resolve(); await updated;
      assert.equal(manager.get(target)!.record.version, "1.0.1");
    } finally { tool.resolve(); }
  });
});

test("升级等 AUN 回包期间手动停止仍立即生效", async t => {
  await fixture(t, async ({ manager, state, add, upgrade }) => {
    await add("aun", "channel");
    const tracker = new AunPlugin();
    (tracker as any).bindings = { "codex-test.agentid.cn": "demo" };
    (tracker as any).pendingMessages.set(JSON.stringify(["codex-test.agentid.cn", "devproj.agentid.cn", "pending"]), new Promise<void>(() => undefined));
    manager.get("aun")!.instance!.waitForPendingMessages = tracker.waitForPendingMessages.bind(tracker);
    const updated = upgrade();
    await until(() => state.waiting); await flush();
    const stopped = manager.stop("demo");
    await stopped; await updated;
    assert.equal(manager.get("demo")!.record.status, "disabled");
    assert.equal(manager.get("demo")!.record.version, "1.0.1");
  });
});

for (const target of ["demo", "aun"] as const) test(`升级 ${target} 必须等待 Agent 原生空闲检查完成`, async t => {
  await fixture(t, async ({ manager, state, gate, add, upgrade }) => {
    if (target === "aun") await add("aun", "channel");
    manager.get("demo")!.instance!.waitForPendingMessages = async (id, signal) => {
      assert.equal(id, "demo"); state.nativeChecked = true;
      await abortable(gate.promise, signal);
    };
    const updated = upgrade(target);
    await until(() => state.nativeChecked);
    assert.equal(manager.get(target)!.record.status, "ready");
    assert.equal(manager.get(target)!.record.version, "1.0.0");
    gate.resolve(); await updated;
    assert.equal(manager.get(target)!.record.version, "1.0.1");
  });
});

test("升级等待期间新到任务也能完整结束", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const next = deferred();
    const run = state.run;
    state.run = async (request: AgentRequest) => {
      if (request.task !== "后到任务") return run(request);
      state.nextSignal = request.signal;
      await abortable(next.promise, request.signal);
      return { text: "后到任务完成" };
    };
    try {
      const first = manager.handle("demo", { task: "先到任务" });
      await until(() => state.signals.length === 1);
      const updated = upgrade();
      await until(() => state.waiting);
      const second = manager.handle("demo", { task: "后到任务" });
      await until(() => !!state.nextSignal);
      gate.resolve(); await first; await flush();
      assert.equal(state.nextSignal.aborted, false);
      assert.equal(manager.get("demo")!.record.status, "ready");
      assert.equal(manager.get("demo")!.record.version, "1.0.0");
      next.resolve();
      assert.equal((await second).text, "后到任务完成");
      await updated;
      assert.equal(manager.get("demo")!.record.version, "1.0.1");
    } finally { next.resolve(); }
  });
});

test("旧任务及时完成则正常升级且清除强制取消定时器", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const task = manager.handle("demo", { task: "短任务" });
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    await until(() => state.waiting);
    gate.resolve();
    assert.equal((await task).text, "旧任务完成");
    await updated;
    t.mock.timers.tick(TWO_HOURS); await flush();
    await manager.logs.flush();
    assert.ok(!(await manager.logs.page()).logs.some(log => log.fields?.code === "PLUGIN_UPGRADE_WAIT_TIMEOUT"));
    assert.equal((await manager.handle("demo", { task: "新任务" })).text, "新版完成");
  });
});

test("桌面升级等待期间手动停止立即取消任务且新版保持停止", async t => {
  await fixture(t, async ({ manager, state, add, upgrade }) => {
    await add("doubao");
    const task = manager.handle("doubao", { task: "等待手动停止" });
    const failure = cancelled(task, /插件已停止/);
    await until(() => state.signals.length === 1);
    const updated = upgrade("doubao");
    await until(() => state.waiting);
    const stopping = manager.stop("doubao");
    await failure;
    await Promise.all([updated, stopping]);
    assert.equal(manager.get("doubao")!.record.version, "1.0.1");
    assert.equal(manager.get("doubao")!.record.status, "disabled");
    assert.equal(manager.get("doubao")!.instance, undefined);
    assert.deepEqual(state.cleanupOptions, [undefined]);
  });
});

test("不响应取消的旧任务只暂缓升级，保留旧路由和后续回传", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    state.ignoreSignal = true;
    const replies: string[] = [];
    const task = manager.handle("demo", { task: "挂起任务", onMessage: async text => { replies.push(text); } });
    await until(() => state.signals.length === 1);
    const updated = upgrade(); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    let reply = "";
    assert.equal(await manager.dispatchHttp({ method: "GET", url: "/demo/deadline" } as any, { end: (text: string) => { reply = text; } } as any), true);
    assert.equal(reply, "1.0.0");
    gate.resolve(); await task;
    assert.deepEqual(replies, ["旧任务的迟到回复"]);
  });
});


test("模型来源升级超时不取消正在运行的模型请求", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const task = manager.completeModelProvider("demo", { prompt: "模型任务", sessionId: "model-session", timeoutMs: 120_000, signal: new AbortController().signal });
    await until(() => state.signals.length === 1);
    const updated = upgrade(); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    assert.equal(state.signals[0].aborted, false);
    gate.resolve(); assert.equal((await task).text, "旧任务完成");
  });
});


test("通道升级超时保留来源与目标任务及原会话记录", async t => {
  await fixture(t, async ({ manager, state, add, gate, upgrade }) => {
    await add("aun", "channel");
    const replies: string[] = [];
    const task = state.contexts.aun.ingress.publish({ channel: "aun", peerId: "peer.agentid.cn", agentPlugin: "demo", text: "长任务", reply: async (text: string) => { replies.push(text); } });
    await until(() => state.signals.length === 1);
    const updated = upgrade("aun"); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    assert.equal(state.signals[0].aborted, false);
    assert.equal(manager.get("demo")!.record.status, "ready");
    gate.resolve(); await task;
    assert.ok(replies.includes("旧任务完成"));
    assert.equal(manager.sessions.isBusy('["aun","","","peer.agentid.cn",""]'), false);
  });
});


test("插件间调用在来源升级超时后仍能继续，不影响其它实例", async t => {
  await fixture(t, async ({ manager, state, add, gate, upgrade }) => {
    await add("parent");
    const original = state.run;
    state.run = (request: AgentRequest) => request.task === "父任务"
      ? state.contexts.parent.callPlugin("demo", { task: "子任务" }) : original(request);
    const task = manager.handle("parent", { task: "父任务" });
    await until(() => state.signals.length === 1);
    const updated = upgrade("parent"); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    assert.equal(state.signals[0].aborted, false);
    gate.resolve(); assert.equal((await task).text, "旧任务完成");
    assert.equal(manager.get("demo")!.record.status, "ready");
  });
});


test("新版启动失败能回滚，重试升级超时仍保留任务", async t => {
  await fixture(t, async ({ manager, state, add, gate, upgrade }) => {
    state.fail = true;
    await assert.rejects(upgrade(), /新版启动失败/);
    assert.equal(manager.get("demo")!.record.version, "1.0.0");
    assert.equal(manager.get("demo")!.record.status, "ready");
    assert.deepEqual(state.cleanupOptions, [{ preserveDesktop: true }, { preserveDesktop: true }]);
    state.fail = false; await add("demo");
    const task = manager.handle("demo", { task: "回滚后任务" });
    await until(() => state.signals.length === 1);
    const retried = upgrade(); const timeout = cancelled(retried);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    assert.equal(state.signals[0].aborted, false);
    gate.resolve(); await task;
  });
});


test("旧插件清理失败时恢复旧版本并清除升级期限", async t => {
  await fixture(t, async ({ manager, state, upgrade }) => {
    state.failCleanup = true;
    await assert.rejects(upgrade(), /旧插件清理失败/);
    assert.equal(manager.get("demo")!.record.version, "1.0.0");
    assert.equal(manager.get("demo")!.record.status, "ready");
    t.mock.timers.tick(TWO_HOURS); await flush();
    await manager.logs.flush();
    assert.ok(!(await manager.logs.page()).logs.some(log => log.fields?.code === "PLUGIN_UPGRADE_WAIT_TIMEOUT"));
  });
});

test("普通停止不套用升级的两小时强制取消期限", async t => {
  await fixture(t, async ({ manager, state, gate }) => {
    const task = manager.handle("demo", { task: "普通任务" });
    await until(() => state.signals.length === 1);
    const stopping = manager.stop("demo");
    await until(() => state.stopping.length === 1);
    t.mock.timers.tick(TWO_HOURS + 5_000); await flush();
    assert.equal(state.signals[0].aborted, false);
    gate.resolve(); await task; await stopping;
    assert.deepEqual(state.cleanupOptions, [undefined]);
    assert.equal(manager.get("demo")!.record.status, "disabled");
  });
});

test("个人助理升级超时不取消管理能力启动的子 Agent", async t => {
  await fixture(t, async ({ manager, state, add, gate, upgrade }) => {
    await add("personal-assistant"); await add("aun", "channel");
    await manager.saveConfig("personal-assistant", { allowedPeers: ["*"], allowedAgents: ["demo"] });
    const original = state.run;
    state.run = (request: AgentRequest) => request.task === "助理任务" ? request.management!.callAgent("demo", "子任务") : original(request);
    const task = state.contexts.aun.ingress.publish({ channel: "aun", peerId: "peer.agentid.cn", agentPlugin: "personal-assistant", text: "助理任务", reply: async () => undefined });
    await until(() => state.signals.length === 1);
    const updated = upgrade("personal-assistant"); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    assert.equal(state.signals[0].aborted, false);
    gate.resolve(); await task;
  });
});


test("升级暂缓不取消正在新建的会话，也不重复创建", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const task = manager.controlSession("demo", { operation: "new", sessionId: "new-session" });
    await until(() => state.signals.length === 1);
    const updated = upgrade(); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    assert.equal(state.signals[0].aborted, false);
    gate.resolve(); assert.equal((await task).sessionId, "new-session");
    assert.equal(state.signals.length, 1);
  });
});


for (const delivery of ["文本", "附件"] as const) test(`升级超时保留挂起的${delivery}回传，完成后归档`, async t => {
  await fixture(t, async ({ manager, state, add, gate, upgrade }) => {
    await add("aun", "channel");
    await manager.sessionManagement.saveConfig({ enabled: true, grants: [] });
    state.run = async () => ({ text: "回传结果", ...(delivery === "附件" ? { attachments: [{ kind: "file", data: new Uint8Array([42]), filename: "结果.txt", contentType: "text/plain" }] } : {}) });
    let delivering = false;
    const deliver = async () => { delivering = true; await gate.promise; };
    const task = state.contexts.aun.ingress.publish({ channel: "aun", peerId: "peer.agentid.cn", agentPlugin: "demo", text: "生成文件", reply: deliver, replyAttachments: deliver });
    await until(() => delivering);
    const updated = upgrade("aun"); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    gate.resolve(); await task;
    assert.ok(manager.recentMessages().some(item => item.direction === "reply"));
    assert.equal((await manager.sessionManagement.archive.snapshotSessions()).sessions.length, 1);
  });
});

test("升级等待旧任务时的外部启动共享升级结果，不重新激活旧实例", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const task = manager.handle("demo", { task: "旧任务" });
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    await until(() => state.waiting);
    const started = manager.start("demo");
    const results = Promise.allSettled([task, updated, started]);
    gate.resolve();
    const finished = await results;
    assert.deepEqual(finished.map(item => item.status), ["fulfilled", "fulfilled", "fulfilled"]);
    assert.equal(manager.get("demo")!.record.version, "1.0.1");
    let text = "";
    assert.equal(await manager.dispatchHttp({ method: "GET", url: "/demo/deadline" } as any, { end: (value: string) => { text = value; } } as any), true);
    assert.equal(text, "1.0.1");
  });
});

test("旧版正在启动但失败时仍可切换到可用新版", async t => {
  await fixture(t, async ({ manager, state, upgrade }) => {
    await manager.stop("demo");
    const load = (manager as any).load.bind(manager);
    let entered = false; const activation = deferred();
    (manager as any).load = async (record: any) => {
      const plugin = await load(record);
      if (record.version === "1.0.0") plugin.activate = async () => { entered = true; await activation.promise; throw Error("旧版激活失败"); };
      return plugin;
    };
    const started = manager.start("demo"); const rejected = assert.rejects(started, /旧版激活失败/);
    await until(() => entered);
    let waiting = false; const log = manager.log.bind(manager);
    manager.log = (level, message, fields, source) => { if (message.includes("插件升级等待旧任务结束")) waiting = true; log(level, message, fields, source); };
    const updated = upgrade();
    await until(() => waiting);
    activation.resolve();
    await rejected; await updated;
    assert.equal(manager.get("demo")!.record.version, "1.0.1");
    assert.equal(manager.get("demo")!.record.status, "ready");
  });
});

test("旧版激活超过升级期限时暂缓换包，原激活仍可完成", async t => {
  await fixture(t, async ({ manager, state, upgrade }) => {
    await manager.stop("demo");
    const load = (manager as any).load.bind(manager);
    const activation = deferred(); let entered = false; let activations = 0;
    (manager as any).load = async (record: any) => {
      const plugin = await load(record); const activate = plugin.activate.bind(plugin);
      plugin.activate = async (context: any) => { activations++; entered = true; await activation.promise; await activate(context); };
      return plugin;
    };
    const started = manager.start("demo");
    await until(() => entered);
    const updated = upgrade(); const timeout = cancelled(updated);
    await until(() => state.waiting);
    t.mock.timers.tick(TWO_HOURS); await flush(); await timeout;
    activation.resolve(); await started;
    assert.equal(manager.get("demo")!.record.version, "1.0.0");
    assert.equal(manager.get("demo")!.record.status, "ready");
    assert.equal(activations, 1);
  });
});

for (const fails of [false, true]) {
  test(`桌面插件自动升级${fails ? "失败回滚" : "成功"}时只连接已有桌面`, async t => {
    await fixture(t, async ({ manager, state, add, upgrade }) => {
      await add("workbuddy");
      assert.equal(state.contexts.workbuddy.desktopStartup, undefined);
      state.fail = fails;
      if (fails) await assert.rejects(upgrade("workbuddy"), /新版启动失败/);
      else await upgrade("workbuddy");
      assert.equal(state.contexts.workbuddy.desktopStartup, "connect-only");
      assert.equal(manager.get("workbuddy")!.record.version, fails ? "1.0.0" : "1.0.1");
    });
  });
}

for (const id of ["demo", "aun"]) for (const timeout of [false, true]) test(`${id} 升级${timeout ? "暂缓" : "完成"}前保留桌面布局和 AUN 端口`, async t => {
  await fixture(t, async ({ manager, state, gate, add, upgrade }) => {
    if (id === "aun") await add("aun", "channel");
    let revoked = 0, invalidated = 0;
    manager.get(id)!.revokeDesktopLayouts = () => { revoked++; };
    t.mock.method(manager.desktopLayouts, "invalidatePort", () => { invalidated++; });
    const task = manager.handle("demo", { task: "等待用户确认并回传视频", onMessage: async () => {
      assert.equal(revoked, 0, "旧任务最终回包前布局仍有效");
      assert.equal(invalidated, 0, "旧任务最终回包前 AUN 端口仍有效");
    } });
    void task.catch(() => undefined);
    if (id === "aun") manager.get("demo")!.instance!.waitForPendingMessages = async () => { await task; };
    await until(() => state.signals.length === 1);
    const updated = upgrade(id);
    const rejected = timeout ? cancelled(updated, /当前任务继续执行/) : undefined;
    await until(() => state.waiting);
    await flush();
    assert.equal(revoked, 0, "升级等待不能撤销正在使用的布局");
    assert.equal(invalidated, 0, "升级等待不能撤销正在使用的 AUN 端口");
    if (timeout) {
      t.mock.timers.tick(TWO_HOURS); await rejected;
      assert.equal(revoked, 0, "暂缓升级后旧布局必须继续有效");
      assert.equal(invalidated, 0);
    }
    gate.resolve();
    assert.equal((await task).text, "旧任务完成");
    if (!timeout) {
      await updated;
      assert.equal(revoked, 1);
      assert.equal(invalidated, id === "aun" ? 1 : 0);
    }
  });
});

for (const finish of ["正常完成", "超时暂缓"] as const) test(`豆包授权及 AUN 回包${finish}前保留旧桌面布局上下文`, async t => {
  await fixture(t, async ({ manager, state, gate, add, upgrade }) => {
    await add("doubao"); await add("aun", "channel");
    const provider = "doubao-test.agentid.cn", caller = "devproj.agentid.cn";
    await manager.saveConfig("aun", { bindings: { [provider]: "doubao" } });
    const tracker = new AunPlugin();
    (tracker as any).bindings = { [provider]: "doubao" };
    manager.get("aun")!.instance!.waitForPendingMessages = tracker.waitForPendingMessages.bind(tracker);
    const layouts = state.contexts.doubao.desktopLayouts;
    assert.ok(layouts);
    const interaction = { interactionId: "terminal.sandbox_auth", revision: "download-one", sessionId: "video-session",
      prompt: "允许下载 MP4 到本地吗？", options: [{ optionId: "allow", label: "允许一次" }, { optionId: "reject", label: "拒绝" }] };
    const choice = deferred(), delivered = deferred();
    let waiting = false, answered = 0, finalAnswer = "";
    const definition = { name: "原任务", summary: "验证授权和升级等待", params_schema: { type: "object" }, result_schema: { type: "object" },
      effects: ["system.interact"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 86400 };
    (manager.get("doubao")!.instance as any).abilities = [
      { definition: { ...definition, path: "agent/task/switch" }, handler: async () => ({ sessionId: "video-session", title: "独立授权验收" }) },
      { definition: { ...definition, path: "agent/task/run" }, handler: async (params: any) => {
        assert.equal(params.interactionMode, "task-bound"); state.nativeStarted = true;
        await gate.promise;
        await layouts.enabled();
        return { sessionId: "video-session", text: "等待下载授权", interaction };
      } },
      { definition: { ...definition, path: "agent/session/interaction/respond" }, handler: async (params: any) => {
        assert.equal(params.optionId, "allow"); answered++;
        await layouts.enabled();
        return { sessionId: "video-session", text: "原任务已完成" };
      } },
    ];
    const topics = new AunNativeTopics(state.contexts.aun);
    const task = (async () => {
      const result = await topics.run({ agentPlugin: "doubao", providerAid: provider, callerAid: caller, association: "test", onInteraction: async result => {
        assert.deepEqual(result.interaction, interaction); waiting = true;
        await choice.promise;
        return { requestId: "original", interactionId: interaction.interactionId, revision: interaction.revision,
          sessionId: interaction.sessionId, optionId: "allow", responseId: "choice-one" };
      } }, "video-session", "继续独立授权验收", new AbortController().signal);
      await delivered.promise;
      await layouts.enabled(); finalAnswer = result.text;
    })();
    const key = JSON.stringify([provider, caller, "test-thread"]);
    (tracker as any).pendingMessages.set(key, task);
    void task.finally(() => (tracker as any).pendingMessages.delete(key)).catch(() => undefined);
    try {
      await until(() => !!state.nativeStarted);
      const updated = upgrade("doubao");
      const timeout = finish === "超时暂缓" ? cancelled(updated) : undefined;
      await until(() => state.waiting); await flush();
      await assert.doesNotReject(layouts.enabled(), "等待旧任务时不能提前撤销布局");
      gate.resolve(); await until(() => waiting);
      assert.equal(answered, 0, "不能自动批准下载");
      assert.equal(manager.get("doubao")!.record.version, "1.0.0");
      if (timeout) { t.mock.timers.tick(TWO_HOURS); await timeout; await layouts.enabled(); }
      choice.resolve(); await until(() => answered === 1); await flush();
      assert.equal(manager.get("doubao")!.record.version, "1.0.0", "最终回包前不能重载");
      delivered.resolve(); await task;
      assert.equal(finalAnswer, "原任务已完成");
      if (timeout) { await layouts.enabled(); assert.equal(manager.get("doubao")!.record.version, "1.0.0"); }
      else { await updated; await assert.rejects(layouts.enabled(), /旧桌面布局调用已失效/); }
    } finally { gate.resolve(); choice.resolve(); delivered.resolve(); await task.catch(() => undefined); }
  });
});

test("主动停止豆包仍撤销旧桌面布局上下文", async t => {
  await fixture(t, async ({ manager, state, add }) => {
    await add("doubao");
    const layouts = state.contexts.doubao.desktopLayouts;
    await layouts.enabled(); await manager.stop("doubao");
    await assert.rejects(layouts.enabled(), /旧桌面布局调用已失效/);
  });
});

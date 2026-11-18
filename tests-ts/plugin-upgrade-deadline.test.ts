import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { abortable, type AgentRequest } from "../src-ts/agent";
import { PluginManager } from "../src-ts/plugin-manager";
import { VersionManager } from "../src-ts/version-manager";

const TWO_HOURS = 2 * 60 * 60 * 1000;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 2_000; i++) { if (check()) return; await flush(); }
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
  const pending: Promise<unknown>[] = [];
  const add = async (id: string, type = "agent") => {
    for (const [dir, version] of [[join(root, "plugins", id), "1.0.0"], [join(stateDir, "downloads", `agent-bridge-${id}`, "1.0.1", "node_modules", `agent-bridge-${id}`), "1.0.1"]]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: `agent-bridge-${id}`, version, agentBridge: { plugin: "./plugin.json" } }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version, entry: "index.js", apiVersion: "1", capabilities: type === "channel" ? ["channel"] : id === "personal-assistant" ? ["chat", "management"] : ["chat", "model-provider"] }));
      await writeFile(join(dir, "index.js"), `
const state=globalThis[${JSON.stringify(key)}];
module.exports=class {
  constructor(){this.pending=new Set();this.modelProvider={complete:r=>this.handle({task:r.prompt,...r})}}
  get sessionOperations(){return ['new']}
  async controlSession(r){return {...await this.handle({task:'/new'}),sessionId:r.sessionId}}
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
    const promise = manager.upgradePackage(id, `agent-bridge-${id}`, "1.0.1");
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

test("插件升级等待满两小时才取消旧任务并继续安装", async t => {
  await fixture(t, async ({ manager, state, upgrade }) => {
    const task = manager.handle("demo", { task: "长任务" });
    const failure = cancelled(task, /PLUGIN_UPGRADE_WAIT_TIMEOUT.*两小时/);
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    await until(() => manager.get("demo")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS - 1); await flush();
    assert.equal(Boolean(state.signals[0]?.aborted), false);
    assert.equal(manager.get("demo")!.record.version, "1.0.0");
    assert.deepEqual(state.stopping, [], "两小时内不能提前调用可能取消任务的 deactivate");
    t.mock.timers.tick(1); await flush();
    assert.equal(state.signals[0]?.aborted, true);
    await failure; await updated;
    assert.deepEqual(state.cleanupOptions, [{ preserveDesktop: true }]);
    assert.equal((await manager.handle("demo", { task: "新任务" })).text, "新版完成");
    await manager.logs.flush();
    const logs = (await manager.logs.page()).logs;
    assert.ok(logs.some(log => log.fields?.waitMs === TWO_HOURS && typeof log.fields?.deadline === "string"));
    assert.ok(logs.some(log => log.fields?.code === "PLUGIN_UPGRADE_WAIT_TIMEOUT"));
  });
});

test("旧任务及时完成则正常升级且清除强制取消定时器", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const task = manager.handle("demo", { task: "短任务" });
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    await until(() => manager.get("demo")!.record.status === "stopping");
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
    await until(() => manager.get("doubao")!.record.status === "stopping");
    const stopping = manager.stop("doubao");
    await failure;
    await Promise.all([updated, stopping]);
    assert.equal(manager.get("doubao")!.record.version, "1.0.1");
    assert.equal(manager.get("doubao")!.record.status, "disabled");
    assert.equal(manager.get("doubao")!.instance, undefined);
    assert.deepEqual(state.cleanupOptions, [undefined]);
  });
});

test("不响应取消的旧任务不能继续阻塞升级、发送迟到回复或注销新版路由", async t => {
  await fixture(t, async ({ manager, state, cleanup, gate, upgrade, add }) => {
    await add("other");
    state.ignoreSignal = true; state.holdCleanup = true;
    const replies: string[] = [];
    const task = manager.handle("demo", { task: "挂起任务", onMessage: async text => { replies.push(text); } });
    const failure = cancelled(task);
    await until(() => state.signals.length === 1);
    const oldContext = state.contexts.demo;
    const updated = upgrade();
    await until(() => manager.get("demo")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    assert.equal(state.signals[0]?.aborted, true);
    t.mock.timers.tick(5_000); await flush();
    await failure; await updated;
    let reply = "";
    const readRoute = () => manager.dispatchHttp({ method: "GET", url: "/demo/deadline" } as any, { end: (text: string) => { reply = text; } } as any);
    assert.equal(await readRoute(), true);
    assert.equal(reply, "1.0.1");
    gate.resolve(); cleanup.resolve(); await flush(); await flush();
    assert.deepEqual(replies, []);
    assert.equal(await readRoute(), true);
    assert.equal(reply, "1.0.1");
    assert.throws(() => oldContext.http.register("GET", "/stale", () => undefined), /停止|取消|结束/);
    await assert.rejects(oldContext.callPlugin("other", { task: "过期调用" }), /停止|取消|结束|PLUGIN_UPGRADE_WAIT_TIMEOUT/);
  });
});

test("模型来源任务也在插件升级等待两小时后取消", async t => {
  await fixture(t, async ({ manager, state, upgrade }) => {
    const task = manager.completeModelProvider("demo", { prompt: "模型任务", sessionId: "model-session", timeoutMs: 120_000, signal: new AbortController().signal });
    const failure = cancelled(task);
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    await until(() => manager.get("demo")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    assert.equal(state.signals[0]?.aborted, true);
    await failure; await updated;
  });
});

test("通道升级期限取消来源任务并传递到目标 Agent，保留原会话记录", async t => {
  await fixture(t, async ({ manager, state, add, upgrade }) => {
    await add("aun", "channel");
    const source = state.contexts.aun;
    const task = source.ingress.publish({ channel: "aun", peerId: "peer.agentid.cn", agentPlugin: "demo", text: "长任务", reply: async () => undefined });
    const failure = cancelled(task);
    await until(() => state.signals.length === 1);
    const updated = upgrade("aun");
    await until(() => manager.get("aun")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    assert.equal(state.signals[0]?.aborted, true);
    await failure; await updated;
    assert.equal(manager.get("demo")!.record.status, "ready");
    assert.equal(manager.sessions.isBusy('["aun","","","peer.agentid.cn",""]'), false);
  });
});

test("插件间调用随来源插件的升级期限取消，不取消无关插件实例", async t => {
  await fixture(t, async ({ manager, state, add, upgrade }) => {
    await add("parent");
    const original = state.run;
    state.run = (request: AgentRequest) => request.task === "父任务"
      ? state.contexts.parent.callPlugin("demo", { task: "子任务" })
      : original(request);
    const task = manager.handle("parent", { task: "父任务" });
    const failure = cancelled(task);
    await until(() => state.signals.length === 1);
    const updated = upgrade("parent");
    await until(() => manager.get("parent")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    assert.equal(state.signals[0]?.aborted, true);
    await failure; await updated;
    assert.equal(manager.get("demo")!.record.status, "ready");
  });
});

test("强制取消后新版启动失败能回滚，下一次升级重新等待两小时", async t => {
  await fixture(t, async ({ manager, state, add, upgrade }) => {
    state.fail = true;
    const first = cancelled(manager.handle("demo", { task: "第一项任务" }));
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    const rollback = assert.rejects(updated, /新版启动失败/);
    await until(() => manager.get("demo")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    await first; await rollback;
    assert.equal(manager.get("demo")!.record.version, "1.0.0");
    assert.equal(manager.get("demo")!.record.status, "ready");
    assert.deepEqual(state.cleanupOptions, [{ preserveDesktop: true }, { preserveDesktop: true }]);
    state.fail = false;
    await add("demo");
    const second = cancelled(manager.handle("demo", { task: "第二项任务" }));
    await until(() => state.signals.length === 2);
    assert.equal(state.signals[1].aborted, false);
    const retried = upgrade();
    await until(() => manager.get("demo")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS - 1); await flush();
    assert.equal(state.signals[1].aborted, false);
    t.mock.timers.tick(1); await flush();
    await second; await retried;
    assert.equal(manager.get("demo")!.record.version, "1.0.1");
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

test("个人助理升级期限传递到管理能力启动的子 Agent 任务", async t => {
  await fixture(t, async ({ manager, state, add, upgrade }) => {
    await add("personal-assistant"); await add("aun", "channel");
    await manager.saveConfig("personal-assistant", { allowedPeers: ["*"], allowedAgents: ["demo"] });
    const original = state.run;
    state.run = (request: AgentRequest) => request.task === "助理任务"
      ? request.management!.callAgent("demo", "子任务")
      : original(request);
    const failure = cancelled(state.contexts.aun.ingress.publish({ channel: "aun", peerId: "peer.agentid.cn", agentPlugin: "personal-assistant", text: "助理任务", reply: async () => undefined }));
    await until(() => state.signals.length === 1);
    const updated = upgrade("personal-assistant");
    await until(() => manager.get("personal-assistant")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    assert.equal(state.signals[0]?.aborted, true, "助理取消不能留下仍在执行的桥接子任务");
    await failure; await updated;
    assert.equal(manager.get("demo")!.record.status, "ready");
  });
});

test("挂起的新建会话操作同样受插件升级期限约束", async t => {
  await fixture(t, async ({ manager, state, upgrade }) => {
    let rejected = false;
    const task = manager.controlSession("demo", { operation: "new", sessionId: "new-session" }).catch(error => { rejected = true; throw error; });
    const failure = cancelled(task);
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    await until(() => manager.get("demo")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    assert.equal(rejected, true);
    t.mock.timers.tick(5_000); await flush();
    await failure; await updated;
    assert.equal(manager.get("demo")!.record.version, "1.0.1");
  });
});

for (const delivery of ["文本", "附件"] as const) test(`升级取消挂起的${delivery}回传后释放来源忙碌状态并记录具体错误`, async t => {
  await fixture(t, async ({ manager, state, add, gate, upgrade }) => {
    await add("aun", "channel");
    await manager.sessionManagement.saveConfig({ enabled: true, grants: [] });
    state.run = async () => ({ text: "回传结果", ...(delivery === "附件" ? { attachments: [{ kind: "file", data: new Uint8Array([42]), filename: "结果.txt", contentType: "text/plain" }] } : {}) });
    let delivering = false;
    const deliver = async () => { delivering = true; await gate.promise; };
    const message = { channel: "aun", peerId: "peer.agentid.cn", agentPlugin: "demo", text: "生成文件", reply: deliver, replyAttachments: deliver };
    const failure = cancelled(state.contexts.aun.ingress.publish(message));
    await until(() => delivering);
    const binding = await manager.sessions.current(message, "demo");
    const updated = upgrade("aun");
    await until(() => manager.get("aun")!.record.status === "stopping");
    t.mock.timers.tick(TWO_HOURS); await flush();
    t.mock.timers.tick(5_000); await flush();
    await failure; await updated;
    const sessions = await manager.sessionManagement.command("/sessions list", { source: binding.source, sessionId: "另一个管理会话" });
    assert.match(sessions!, new RegExp(binding.logicalSessionId));
    assert.doesNotMatch(sessions!, /正在运行/);
    assert.ok(manager.recentMessages().some(item => item.direction === "error" && item.text.includes("PLUGIN_UPGRADE_WAIT_TIMEOUT")));
    gate.resolve(); await flush();
    assert.ok(!manager.recentMessages().some(item => item.direction === "reply"));
    assert.equal((await manager.sessionManagement.archive.snapshotSessions()).sessions.length, 0);
  });
});

test("升级等待旧任务时的外部启动共享升级结果，不重新激活旧实例", async t => {
  await fixture(t, async ({ manager, state, gate, upgrade }) => {
    const task = manager.handle("demo", { task: "旧任务" });
    await until(() => state.signals.length === 1);
    const updated = upgrade();
    await until(() => manager.get("demo")!.record.status === "stopping");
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

test("旧版激活挂起超过升级期限时拒绝换包，迟到激活不能恢复已取消实例", async t => {
  await fixture(t, async ({ manager, upgrade }) => {
    await manager.stop("demo");
    const load = (manager as any).load.bind(manager);
    const activation = deferred(); let entered = false; let activations = 0;
    (manager as any).load = async (record: any) => {
      const plugin = await load(record); const activate = plugin.activate.bind(plugin);
      plugin.activate = async (context: any) => { activations++; entered = true; await activation.promise; await activate(context); };
      return plugin;
    };
    const started = manager.start("demo"); const startFailed = assert.rejects(started, /PLUGIN_UPGRADE_WAIT_TIMEOUT|取消|停止/);
    await until(() => entered);
    let waiting = false; const log = manager.log.bind(manager);
    manager.log = (level, message, fields, source) => { if (message.includes("插件升级等待旧任务结束")) waiting = true; log(level, message, fields, source); };
    const updated = upgrade(); const failure = cancelled(updated);
    await until(() => waiting);
    t.mock.timers.tick(TWO_HOURS); await flush();
    activation.resolve();
    await failure; await startFailed;
    assert.equal(manager.get("demo")!.record.version, "1.0.0");
    assert.equal(manager.get("demo")!.instance, undefined);
    assert.equal(activations, 1);
    assert.equal(await manager.dispatchHttp({ method: "GET", url: "/demo/deadline" } as any, {} as any), false);
  });
});

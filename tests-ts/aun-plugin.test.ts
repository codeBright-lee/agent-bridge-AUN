import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { ChannelMessage } from "../src-ts/channel";

test("AUN 页面按关联状态、来源和最近关联时间排列已连接身份", async () => {
  const node = (): any => ({ children: [], elements: new Proxy({}, { get: () => ({ value: "", replaceChildren() {} }) }), append(...items: any[]) { this.children.push(...items); }, replaceChildren(...items: any[]) { this.children = items; }, setAttribute() {} });
  const elements = new Map<string, any>();
  const identities = {
    groups: { muAgentBridge: ["offline-order.agentid.cn", "old.agentid.cn", "new.agentid.cn", "unknown.agentid.cn"], local: ["external.agentid.cn"] },
    bindings: { "old.agentid.cn": "dsh", "new.agentid.cn": "doubao", "unknown.agentid.cn": "workbuddy" },
    bindingTimes: { "old.agentid.cn": "2026-10-09T00:00:00.000Z", "new.agentid.cn": "2026-10-10T00:00:00.000Z", "external.agentid.cn": "2026-10-11T00:00:00.000Z" },
  };
  const agents = [{ id: "qwenwork", type: "agent" }];
  runInNewContext(await readFile(join(__dirname, "../src-ts/plugins/aun/public/app.js"), "utf8"), {
    document: { querySelector(selector: string) { if (!elements.has(selector)) elements.set(selector, node()); return elements.get(selector); }, createElement: node },
    Option: function () { return node(); }, localStorage: { getItem() { return null; } }, setInterval() {},
    fetch: async (path: string) => ({ ok: true, json: async () => path.endsWith("/identities") ? identities : path === "/api/plugins" ? { plugins: agents } : path.includes("qwenwork") ? { aid: "external.agentid.cn" } : {} }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(elements.get("#identities").children.map((row: any) => row.children[0].textContent), ["new.agentid.cn", "old.agentid.cn", "unknown.agentid.cn", "external.agentid.cn", "offline-order.agentid.cn"]);
});

test("AUN 设置页及身份接口由插件注册并随停用注销", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-management-"));
  const routes = new Map<string, any>();
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: "external.agentid.cn" }] } }; } close() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { owner_aid: "owner.agentid.cn", bindings: { "external.agentid.cn": "qwenwork" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
      register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {},
    } });
    assert.ok(routes.has("GET /abweb/channels/aun"));
    assert.ok(routes.has("GET /api/plugins/aun/identities"));
    assert.ok(routes.has("POST /api/plugins/aun/bind"));
    assert.ok(routes.has("POST /api/plugins/aun/settings"));
    const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
    await routes.get("GET /abweb/channels/aun")({ url: "/abweb/channels/aun" }, response);
    assert.equal(response.statusCode, 200);
    assert.match(String(response.body), /AUN 身份/);
    await routes.get("GET /api/plugins/aun/identities")({}, response);
    assert.deepEqual(JSON.parse(response.body).groups.local, ["external.agentid.cn"]);
    assert.deepEqual(JSON.parse(response.body).groups.evolcore, []);
    assert.deepEqual(JSON.parse(response.body).bindingTimes, {});
    await routes.get("POST /api/plugins/aun/settings")((async function* () { yield Buffer.from(JSON.stringify({ agent_plugin: "dsh", allow_from: "peer.agentid.cn", aun_path: "" })); })(), response);
    const saved = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
    assert.equal(saved.owner_aid, "owner.agentid.cn");
    assert.deepEqual(saved.bindings, { "external.agentid.cn": "qwenwork" });
    assert.equal(saved.agent_plugin, "dsh");
    await plugin.deactivate("stop");
    assert.equal(routes.size, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("密钥库中的 AID 自动连接且本机 AID 始终可见", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-origin-"));
  const dataDir = join(root, "aun"); await mkdir(dataDir);
  const storeIds = ["doubao-lih.agentid.cn", "dshlihui.agentid.cn", "external.agentid.cn"];
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: storeIds.map((aid) => ({ aid })) } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} async call() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    // 全部 AID 自动连接，归入本工程分组；本机 AID 分组仍然完整可见
    assert.deepEqual(await plugin.identity.list(), { evolcore: [], muAgentBridge: ["doubao-lih.agentid.cn", "dshlihui.agentid.cn", "external.agentid.cn"], localMuAgentBridge: [], local: ["doubao-lih.agentid.cn", "dshlihui.agentid.cn", "external.agentid.cn"] });
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("默认密钥库指向共享 AUN 目录并自动连接其中全部 AID", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-keystore-"));
  const dataDir = join(root, "aun"); await mkdir(dataDir);
  const storeIds = ["devwin.agentid.cn", "qwenwork.agentid.cn"];
  const clients: unknown[] = [];
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: storeIds.map((aid) => ({ aid })) } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class { constructor() { clients.push(this); } on() { return { unsubscribe() {} }; } async connect() {} async close() {} async call() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    // 未配置 aun_path 时默认使用共享密钥库（AUN_HOME）
    process.env.AUN_HOME = root;
    try {
      await plugin.activate({ dataDir, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
      assert.equal((plugin as any).path(), root);
      // 密钥库中的全部 AID 在启动时自动连接，无需 ec 或手动关联
      assert.deepEqual((await plugin.identity.list()).muAgentBridge, ["devwin.agentid.cn", "qwenwork.agentid.cn"]);
      assert.deepEqual((await plugin.identity.list()).local, ["devwin.agentid.cn", "qwenwork.agentid.cn"]);
      assert.equal(clients.length, 2);
    } finally { delete process.env.AUN_HOME; }
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 插件注册 AID 并将加密回复发回来源 Peer", async () => {
  const calls: string[] = [];
  let registration: { ok: boolean; data?: Record<string, unknown>; error?: { message: string } } = { ok: true, data: {} };
  let loadOk = true;
  let loadFailAid = "";
  const clients: Array<{ handler?: (payload: unknown) => void; emit(payload: unknown): void }> = [];
  const sdk = {
    AIDStore: class {
      registered: string[] = [];
      async register(input: { aid: string; type: string; owner: string }) { calls.push(`register:${input.aid}:${input.owner}`); (this as any).registered.push(input.aid); return registration; }
      load(aid: string) { return !loadOk || aid === loadFailAid ? { ok: false, error: { message: "本地身份不存在" } } : { ok: true, data: { aid } }; }
      list() { return { ok: true, data: { identities: (this as any).registered.concat(loadOk ? ["offline-store.agentid.cn"] : []).map((aid: string) => ({ aid })) } }; }
      close() { calls.push("store.close"); }
    },
    AUNClient: class {
      constructor() { const current = this as unknown as (typeof clients)[number]; current.emit = (payload) => current.handler?.(payload); clients.push(current); }
      on(_event: string, handler: (payload: unknown) => void) { (this as any).handler = handler; return { unsubscribe() {} }; }
      async connect() { calls.push("client.connect"); }
      async close() { calls.push("client.close"); }
      async call(method: string, params: { to: string; encrypt: boolean }) { calls.push(`${method}:${params.to}:${params.encrypt}`); }
    },
  } as unknown as AunSdk;
  const received: ChannelMessage[] = [];
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  const routes: any[] = [];
  const plugin = new AunPlugin({ sdk, ingress: { publish: async (message) => { received.push(message); } } });
  try {
    await plugin.activate({
      dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready",
      http: { register(route: unknown) { routes.push(route); return () => undefined; }, unregister() {} },
    });
    const route = routes[0];
    const response: any = { end(value: string) { this.body = JSON.parse(value); }, setHeader() {}, statusCode: 0 };
    const request = (async function* () { yield Buffer.from('{"aid":"bridge.agentid.pub","owner_aid":"owner.agentid.pub"}'); })();
    await route.handler(request, response);
    assert.equal(response.statusCode, 201);
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).aid, "bridge.agentid.pub");
    const second = (async function* () { yield Buffer.from('{"aid":"second.agentid.pub","owner_aid":"owner.agentid.pub"}'); })();
    await route.handler(second, response);
    assert.equal(response.statusCode, 201);
    // bridge、second 已连接；offline-store 在首次 activate 时即自动连接
    assert.equal(clients.length, 3);
    // 关联不再调用 ec：AID 在本地密钥库即可直接绑定
    await (plugin as any).identity.bind("dsh", "bridge.agentid.pub", 26107);
    const boundAt = JSON.parse(await readFile(join(root, "config.json"), "utf8")).binding_times["bridge.agentid.pub"];
    assert.ok(Number.isFinite(Date.parse(boundAt)));
    // 密钥库中的 offline-store 已自动连接，绑定只更新关联记录
    await (plugin as any).identity.bind("doubao", "offline-store.agentid.cn", 26107);
    assert.ok(JSON.parse(await readFile(join(root, "config.json"), "utf8")).bindings["offline-store.agentid.cn"]);
    assert.equal(clients.length, 3);
    // 自动连接时 offline-store 先建立连接，bridge 是第二个客户端
    const bridgeClient = clients[1];
    bridgeClient.emit({ from: "peer.agentid.pub", message_id: "m1", payload: { text: "你好" } });
    assert.equal(received[0].agentPlugin, "dsh");
    await received[0].reply("收到");
    assert.ok(calls.includes("message.send:peer.agentid.pub:true"));
    bridgeClient.emit({ from: "peer.agentid.pub", payload: { text: "无 ID 消息一" } });
    bridgeClient.emit({ from: "peer.agentid.pub", payload: { text: "无 ID 消息二" } });
    assert.equal(received.length, 3);
    bridgeClient.emit({ from: "peer.agentid.pub", message_id: "m1", payload: { text: "重复消息" } });
    assert.equal(received.length, 3);
    await plugin.deactivate("stop");
    assert.equal(calls.filter((call) => call === "client.close").length, 3);
    assert.equal(calls.at(-1), "store.close");
    await plugin.activate({ dataDir: root, config: JSON.parse(await readFile(join(root, "config.json"), "utf8")), logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    // 重启后 identities 已含全部三个 AID，各自恢复连接
    assert.equal(clients.length, 6);
    const health = await plugin.health();
    // 自动连接时 offline-store 先建链，顺序与其余 AID 不同
    assert.deepEqual([...(health.details?.aids as string[])].sort(), ["bridge.agentid.pub", "offline-store.agentid.cn", "second.agentid.pub"]);
    assert.deepEqual(health.details?.bindings, { "bridge.agentid.pub": "dsh", "offline-store.agentid.cn": "doubao" });
    await routes.find((entry) => entry.path === "/api/plugins/aun/identities").handler({}, response);
    assert.equal(response.body.bindingTimes["bridge.agentid.pub"], boundAt);
    await assert.rejects(plugin.identity.bind("dsh", "bad", 26107), /AID 格式无效/);
    await routes.find((entry) => entry.path === "/api/plugins/aun/identities").handler({}, response);
    assert.equal(response.body.bindingTimes["bridge.agentid.pub"], boundAt);
    registration = { ok: true, data: { state: "owner_pending", operation_id: "op1" } };
    assert.deepEqual(await plugin.identity.create("pending.agentid.pub", "owner.agentid.pub"), { aid: "pending.agentid.pub", status: "等待 Owner 确认", operation_id: "op1" });
    assert.equal((await plugin.health()).details?.aids instanceof Array, true);
    registration = { ok: false, error: { message: "注册失败" } };
    await assert.rejects(plugin.identity.create("failed.agentid.pub", "owner.agentid.pub"), /注册失败/);
    registration = { ok: true, data: {} }; loadOk = false;
    await assert.rejects(plugin.identity.create("missing.agentid.pub", "owner.agentid.pub"), /本地身份不存在/);
    // 不在本地密钥库的 AID 无法关联（不再依赖 ec 查询）
    loadFailAid = "not-in-store.agentid.cn";
    await assert.rejects(plugin.identity.bind("dsh", "not-in-store.agentid.cn", 26107), /不在本地密钥库/);
    loadFailAid = "";
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

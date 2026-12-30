import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { createServer as createNetServer } from "node:net";
import { ControlServer } from "../src-ts/control-server";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import { PluginManager } from "../src-ts/plugin-manager";
import { managementActor } from "../src-ts/plugin-http-auth";

test("运行日志接口传递来源和时间范围筛选参数", async () => {
  let received: unknown[] = [];
  const manager = { logs: { page: async (...args: unknown[]) => { received = args; return { logs: [], hasNext: false, total: null }; } } } as any;
  const server = new ControlServer({ manager });
  const params = new URLSearchParams({ page: "2", pageSize: "100", level: "warn", q: "失败", source: "AUN", since: "2026-11-04T00:00:00.000Z", until: "2026-11-04T01:00:00.000Z" });
  const response = { statusCode: 0, setHeader() {}, end() {} };
  await (server as any).handle({ method: "GET", url: `/api/logs?${params}`, headers: {}, socket: { remoteAddress: "127.0.0.1" } }, response);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(received, [2, 100, "warn", "失败", "AUN", "2026-11-04T00:00:00.000Z", "2026-11-04T01:00:00.000Z"]);
});

test("插件管理身份只来自宿主认证，并随请求处理结束撤销", async () => {
  const seen: Array<string | undefined> = [];
  const manager = { dispatchHttp: async (request: any, response: any) => { seen.push(managementActor(request)); response.statusCode = 200; response.end(); return true; } } as any;
  const server = new ControlServer({ manager });
  const pairedToken = "test-paired-session";
  (server as any).pairedTokens.set(createHash("sha256").update(pairedToken).digest("hex"), Date.now() + 60_000);
  const requests = [
    { method: "GET", url: "/plugin/check", headers: {}, socket: { remoteAddress: "127.0.0.1" } },
    { method: "GET", url: "/plugin/check", headers: { authorization: `Bearer ${pairedToken}` }, socket: { remoteAddress: "192.168.31.246" } },
    { method: "GET", url: "/plugin/check", headers: {}, socket: { remoteAddress: "192.168.31.246" } },
  ];
  for (const request of requests) {
    await (server as any).handle(request, { statusCode: 0, setHeader() {}, end() {} });
    assert.equal(managementActor(request as any), undefined);
  }
  const tokenServer = new ControlServer({ manager, token: "test-management-token" });
  await (tokenServer as any).handle({ method: "GET", url: "/plugin/check", headers: { authorization: "Bearer test-management-token" }, socket: { remoteAddress: "192.168.31.246" } }, { statusCode: 0, setHeader() {}, end() {} });
  assert.deepEqual(seen, ["local", "authenticated", undefined, "authenticated"]);
});

test("ABWeb 后台升级调用当前安装的统一升级器并记录启动错误", async t => {
  const logs: unknown[][] = [];
  const calls: unknown[][] = [];
  const child = Object.assign(new EventEmitter(), { unref() {} });
  t.mock.method(childProcess, "spawn", (...args: unknown[]) => { calls.push(args); return child as any; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const server = new ControlServer({ manager: { log: (...args: unknown[]) => logs.push(args) } as any });
  const request = { method: "POST", url: "/api/update", headers: {}, socket: { remoteAddress: "127.0.0.1" } };
  const response = { statusCode: 0, setHeader() {}, end() {} };
  await (server as any).handle(request, response);
  assert.equal(response.statusCode, 202);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1500);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], process.execPath);
  assert.deepEqual(calls[0][1], [join(__dirname, "../src-ts/cli.js"), "update", "--core-only"]);
  child.emit("error", new Error("无法启动升级进程"));
  assert.ok(logs.some(line => JSON.stringify(line).includes("无法启动升级进程")));
});

test("桌面重启请求交给 aba 后台执行并保留失败原因", async () => {
  const calls: Array<[string, unknown]> = [];
  const result = { executable: "WorkBuddy.exe", processIds: [123], health: { status: "ready" } };
  const manager = { restartDesktop: async (id: string, input: unknown) => {
    calls.push([id, input]); if (id !== "workbuddy") throw new Error("不支持桌面重启");
    return result;
  } } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  const base = `http://${address.host}:${address.port}`;
  try {
    const response = await fetch(`${base}/api/plugins/workbuddy/restart-desktop`, { method: "POST" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, ...result });
    const bound = { aid: "workbuddy.agentid.cn", executable: result.executable };
    const boundUrl = `${base}/api/plugins/workbuddy/restart-bound-desktop`;
    const missingAid = await fetch(boundUrl, { method: "POST" });
    assert.equal(missingAid.status, 400);
    const restarted = await fetch(boundUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bound) });
    assert.equal(restarted.status, 200);
    assert.deepEqual(await restarted.json(), { ok: true, ...result });
    const failed = await fetch(`${base}/api/plugins/other/restart-desktop`, { method: "POST" });
    assert.equal(failed.status, 400);
    assert.deepEqual(await failed.json(), { error: "不支持桌面重启" });
    assert.deepEqual(calls, [["workbuddy", {}], ["workbuddy", bound], ["other", {}]]);
  } finally { await server.stop(); }
});

test("后台只接受本机关闭请求并交给守护进程做正常收尾", async () => {
  let shutdowns = 0;
  const server = new ControlServer({ manager: {} as any, host: "127.0.0.1", port: 0, shutdown: () => { shutdowns++; } });
  const address = await server.start();
  try {
    const response = await fetch(`http://${address.host}:${address.port}/api/shutdown`, { method: "POST" });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(shutdowns, 1);
  } finally { await server.stop(); }
});

test("升级关闭请求交给保留桌面会话的收尾流程，远端不能触发", async () => {
  const calls: boolean[] = [];
  const server = new ControlServer({ manager: {} as any, shutdown: preserveDesktop => { calls.push(preserveDesktop); } });
  const response = () => ({ statusCode: 0, setHeader() {}, end() {} });
  const request = { method: "POST", url: "/api/shutdown-for-update", headers: {}, socket: { remoteAddress: "127.0.0.1" } };
  const local = response(), remote = response();
  await (server as any).handle(request, local);
  await (server as any).handle({ ...request, socket: { remoteAddress: "192.0.2.1" } }, remote);
  await new Promise<void>(done => setImmediate(done));
  assert.equal(local.statusCode, 202);
  assert.equal(remote.statusCode, 403);
  assert.deepEqual(calls, [true]);
});

test("迁移请求交给后台排队，不关闭后台；远端不能触发", async () => {
  let requests = 0;
  const server = new ControlServer({ manager: {} as any, migrate: () => { requests++; } } as any);
  const response = () => ({ statusCode: 0, setHeader() {}, end() {} });
  const local = response();
  await (server as any).handle({ method: "POST", url: "/api/migrate", headers: {}, socket: { remoteAddress: "127.0.0.1" } }, local);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(local.statusCode, 202);
  assert.equal(requests, 1);
  const remote = response();
  await (server as any).handle({ method: "POST", url: "/api/migrate", headers: {}, socket: { remoteAddress: "192.168.31.246" } }, remote);
  assert.equal(remote.statusCode, 403);
  assert.equal(requests, 1);
});

test("管理请求未结束时迁移等待有界，超时后恢复服务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const server = new ControlServer({ manager: {} as any });
  (server as any).activeRequests = 1;
  const draining = server.pauseAndDrain();
  const rejected = assert.rejects(draining, /迁移暂缓/);
  t.mock.timers.tick(1000);
  await rejected;
  assert.equal((server as any).paused, false);
  assert.equal((server as any).drainWaiters.size, 0);
});



test("通用 Agent 路由调用插件且关联失败进入日志", async () => {
  const logs: unknown[][] = [];
  const recordMessage = () => undefined;
  const manager = { log: (...args: unknown[]) => logs.push(args), handle: async (id: string, request: any) => ({ text: `${id}:${request.task}` }), get: () => ({ record: { status: "ready" }, instance: { identity: { bind: async () => { throw new Error("目标 Agent 未启动"); } } } }) } as any;
  manager.recordMessage = recordMessage;
  const server = new ControlServer({ manager, port: 0 }); const address = await server.start();
  try {
    const base = `http://127.0.0.1:${address.port}`;
    const reply = await fetch(`${base}/api/agents/doubao/v1/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "测试" }] }) });
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).choices[0].message.content, "doubao:测试");
    await fetch(`${base}/api/plugins/doubao/aid`, { method: "PATCH", body: JSON.stringify({ aid: "doubao-lih.agentid.cn" }) });
    assert.ok(logs.some((args) => JSON.stringify(args).includes("目标 Agent 未启动")));
  } finally { await server.stop(); }
});

test("control server exposes health and plugin list", async () => {
  const manager = { list: () => [{ id: "demo", version: "1.0.0", displayName: "Demo", status: "ready", capabilities: [] }] } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const health = await fetch(`http://${address.host}:${address.port}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    const plugins = await fetch(`http://${address.host}:${address.port}/api/plugins`);
    assert.deepEqual(await plugins.json(), { ok: true, plugins: manager.list() });
  } finally { await server.stop(); }
});

test("control server exposes dynamic model provider status without plugin configuration", async () => {
  const modelProviders = [{ id: "qwenwork", displayName: "千问办公", status: "ready", available: true, reason: "" }];
  const manager = { list: () => [], listModelProviders: () => modelProviders } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const response = await fetch(`http://${address.host}:${address.port}/api/model-providers`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { providers: modelProviders });
  } finally { await server.stop(); }
});

test("桌面布局状态接口沿用后台认证并按版本条件更新配置", async () => {
  const calls: unknown[][] = [];
  const manager = {
    desktopLayoutState: async () => ({ config: { publisherEnabled: false }, revision: "a".repeat(64), statuses: [], versions: [] }),
    saveDesktopLayoutConfig: async (...args: unknown[]) => { calls.push(args); return { config: { publisherEnabled: true }, revision: "b".repeat(64) }; },
  } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0, token: "layout-secret" });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    const state = await fetch(`${base}/api/desktop-layouts`);
    assert.equal(state.status, 200);
    assert.equal((await state.json()).revision, "a".repeat(64));
    const saved = await fetch(`${base}/api/desktop-layouts/config`, {
      method: "PATCH", headers: { "content-type": "application/json", authorization: "Bearer layout-secret" },
      body: JSON.stringify({ _expectedRevision: "a".repeat(64), _changes: { publisherEnabled: true } }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(calls, [["a".repeat(64), { publisherEnabled: true }]]);
    const remote: any = { statusCode: 0, setHeader() {}, end() {} };
    await (server as any).handle({ method: "PATCH", url: "/api/desktop-layouts/config", headers: { "content-type": "application/json" }, socket: { remoteAddress: "192.168.31.246" } }, remote);
    assert.equal(remote.statusCode, 401);
  } finally { await server.stop(); }
});

test("未配置后台令牌时远程布局访问仍需认证", async () => {
  const manager = { desktopLayoutState: async () => { throw new Error("未认证时不能读取"); } } as any;
  const server = new ControlServer({ manager });
  for (const [method, url] of [["GET", "/api/desktop-layouts"], ["PATCH", "/api/desktop-layouts/config"]]) {
    const response: any = { statusCode: 0, setHeader() {}, end() {} };
    await (server as any).handle({ method, url, headers: {}, socket: { remoteAddress: "192.168.31.246" } }, response);
    assert.equal(response.statusCode, 401);
  }
});

test("本机布局采集入口复用管理认证并只转交目标插件", async () => {
  const calls: string[] = [];
  const manager = { desktopLayouts: { captureLocal: async (pluginId: string) => { calls.push(pluginId); return { source: "local", sha256: "a".repeat(64) }; } } } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const response = await fetch(`http://${address.host}:${address.port}/api/desktop-layouts/local/doubao/capture`, { method: "POST" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).source, "local");
    assert.deepEqual(calls, ["doubao"]);
    const remote: any = { statusCode: 0, setHeader() {}, end() {} };
    await (server as any).handle({ method: "POST", url: "/api/desktop-layouts/local/doubao/capture", headers: {}, socket: { remoteAddress: "192.168.31.225" } }, remote);
    assert.equal(remote.statusCode, 401);
    assert.deepEqual(calls, ["doubao"]);
  } finally { await server.stop(); }
});

test("信任管理 API 支持查询、变更和拒绝无效配置", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-trust-api-"));
  const previous = process.env.AGENT_BRIDGE_TRUSTED_PACKAGES;
  try {
    process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = "";
    const dir = join(root, "plugins", "sample"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "agent-bridge-sample", version: "1.0.0", _npmUser: { name: "m2lihui" } }));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "sample", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui" });
    await manager.discover();
    const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
    const address = await server.start();
    try {
      const base = `http://${address.host}:${address.port}`;
      const initial = await (await fetch(`${base}/api/plugin-trust`)).json() as any;
      assert.equal(initial.entries.find((entry: any) => entry.id === "sample").trusted, true);
      const saved = await fetch(`${base}/api/plugin-trust`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ providers: { m2lihui: "deny" }, plugins: { sample: "allow" } }) });
      assert.equal(saved.status, 200);
      const after = await (await fetch(`${base}/api/plugin-trust`)).json() as any;
      assert.equal(after.entries.find((entry: any) => entry.id === "sample").trusted, true);
      assert.equal(after.entries.find((entry: any) => entry.id === "sample").pluginOverride, "allow");
      assert.equal((await fetch(`${base}/api/plugin-trust`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ providers: { m2lihui: "sometimes" }, plugins: {} }) })).status, 400);
    } finally { await server.stop(); }
  } finally {
    if (previous === undefined) delete process.env.AGENT_BRIDGE_TRUSTED_PACKAGES; else process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("首选后台端口被占用时回退到可用端口", async () => {
  const occupied = createNetServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const address = occupied.address();
  assert.ok(address && typeof address !== "string");
  const server = new ControlServer({ manager: {} as any, host: "127.0.0.1", port: address.port, fallbackPorts: [0] });
  try {
    const selected = await server.start();
    assert.notEqual(selected.port, address.port);
  } finally {
    await server.stop();
    await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
  }
});

test("插件目录 API 返回远程候选包", async () => {
  const manager = { list: () => [], searchPackages: async (query: string) => query === "workbuddy" ? [{ name: "agent-bridge-workbuddy", version: "1.0.0", type: "agent", description: "办公 Agent" }] : [] } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const response = await fetch(`http://${address.host}:${address.port}/api/plugins/catalog?q=workbuddy`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).plugins[0].type, "agent");
  } finally { await server.stop(); }
});

test("版本和下载 API 使用已安装插件的真实 npm 包名", async () => {
  const calls: unknown[][] = [];
  const record = { id: "personal-assistant", packageName: "agent-bridge-pa", version: "1.0.0" };
  const status = { packageName: "agent-bridge-pa", state: "update-available" };
  const manager = {
    list: () => [record], versions: { get: (name: string) => name === "agent-bridge-pa" ? status : undefined },
    packageInfo: () => ({ packageName: record.packageName }),
    downloadPackage: async (...args: unknown[]) => { calls.push(args); return "下载目录"; },
  } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    assert.deepEqual((await (await fetch(`${base}/api/versions`)).json()).plugins[0].versionStatus, status);
    const response = await fetch(`${base}/api/plugins/personal-assistant/download`, { method: "POST", body: JSON.stringify({ version: "1.0.1" }) });
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [["agent-bridge-pa", "1.0.1"]]);
  } finally { await server.stop(); }
});

test("control server dispatches plugin HTTP routes and unregisters them on stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-http-plugin-"));
  try {
    const dir = join(root, "demo", "1.0.0");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", displayName: "Demo", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: ["web"] }));
    await writeFile(join(dir, "index.js"), "module.exports = { manifest: require('./plugin.json'), activate: async(context)=>{ context.http.register({method:'GET',path:'/plugins/demo',handler:(_req,res)=>{ res.statusCode=200; res.end('demo route'); }}); context.http.registerRoute('/plugins/legacy',async()=>({status:200,headers:{'x-plugin':'demo'},body:'legacy route'})); }, deactivate: async()=>{}, health: async()=>({status:'ready'}), handle: async()=>({text:'ok'}) };\n");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover(); await manager.start("demo");
    const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
    const address = await server.start();
    try {
      const active = await fetch(`http://${address.host}:${address.port}/plugins/demo`);
      assert.equal(active.status, 200);
      assert.equal(await active.text(), "demo route");
      const legacy = await fetch(`http://${address.host}:${address.port}/plugins/legacy`);
      assert.equal(legacy.status, 200);
      assert.equal(legacy.headers.get("x-plugin"), "demo");
      assert.equal(await legacy.text(), "legacy route");
      await manager.stop("demo");
      const inactive = await fetch(`http://${address.host}:${address.port}/plugins/demo`);
      assert.equal(inactive.status, 404);
    } finally { await server.stop(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("管理端忽略 EvolCore 环境变量，不扫描外部身份", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-aids-"));
  const before = process.env.EVOLCORE_HOME;
  const server = new ControlServer({ manager: { get: () => undefined, list: () => [] } as any, port: 0 });
  try {
    await mkdir(join(root, "AIDs", "external.agentid.cn", "private"), { recursive: true });
    await writeFile(join(root, "AIDs", "external.agentid.cn", "private", "key.json"), "{}");
    process.env.EVOLCORE_HOME = root;
    const address = await server.start();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/aids`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.aids, []); assert.deepEqual(result.localAids, []);
  } finally {
    await server.stop();
    if (before === undefined) delete process.env.EVOLCORE_HOME; else process.env.EVOLCORE_HOME = before;
    await rm(root, { recursive: true, force: true });
  }
});

test("creating an AID requires both identity and owner AID", async () => {
  const manager = { list: () => [] } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const response = await fetch(`http://${address.host}:${address.port}/api/aids`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid: "new.agentid.cn" }),
    });
    assert.equal(response.status, 400);
  } finally { await server.stop(); }
});

test("未启动 AUN 插件时不能创建，仍可扫描本地身份", async () => {
  const manager = { get: () => undefined, list: () => [] } as any;
  const server = new ControlServer({ manager, port: 0 });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    const response = await fetch(`${base}/api/aids`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid: "new.agentid.cn", ownerAid: "owner.agentid.cn" }) });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /AUN/);
    const identities = await (await fetch(`${base}/api/aids`)).json();
    assert.equal(identities.canCreate, false);
    assert.deepEqual(identities.aids, []);
    assert.ok(Array.isArray(identities.localAids));
  } finally { await server.stop(); }
});

for (const aid of ["new.agentid.cn", "dbao-bridge-owner.agentid.cn", "owner2.agentid.cn"]) test(`创建和关联身份由通道插件执行：${aid}`, async () => {
  const calls: unknown[] = [];
  const identity = {
    list: async () => ({ evolcore: [], muAgentBridge: ["new.agentid.cn"] }),
    create: async (aid: string, owner: string) => { calls.push([aid, owner]); return { aid, status: "已创建", connection: "ready" }; },
    bind: async (...args: unknown[]) => { calls.push(args); },
  };
  const manager = { log() {}, get: () => ({ record: { status: "ready" }, instance: { identity } }), setAid: async (...args: unknown[]) => calls.push(args) } as any;
  const server = new ControlServer({ manager, port: 0 });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    const response = await fetch(`${base}/api/aids`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid, ownerAid: aid }) });
    assert.equal(response.status, 201);
    assert.deepEqual(calls[0], [aid, aid]);
    const bound = await fetch(`${base}/api/plugins/dsh/aid`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid }) });
    assert.equal(bound.status, 200);
    assert.deepEqual(calls[1], ["dsh", aid, address.port]);
    assert.equal(calls.length, 2, "AUN 关联不得改写 Agent 插件的全局 AID 配置");
    const broadUnbind = await fetch(`${base}/api/plugins/dsh/aid`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid: "" }) });
    assert.equal(broadUnbind.status, 400, "解绑必须指定 AID");
  } finally { await server.stop(); }
});

test("创建和关联仍拒绝不合法的 AID 标签", async () => {
  const manager = { get: () => { throw new Error("格式无效时不得调用插件"); } } as any;
  const server = new ControlServer({ manager, port: 0 });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    // 口径与 EvolCore 的 AID_PATTERN 一致：下划线、大写、空标签、连字符首尾都不合法。
    for (const aid of ["_new.agentid.cn", "new-.agentid.cn", "new.agent_id.cn", "new.agentid", "new_.agentid.cn", "New.agentid.cn", "new..agentid.cn", "new.agentid.CN"]) {
      const response = await fetch(`${base}/api/aids`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid, ownerAid: "owner.agentid.cn" }) });
      assert.equal(response.status, 400, aid);
      const bound = await fetch(`${base}/api/plugins/dsh/aid`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid }) });
      assert.equal(bound.status, 400, aid);
    }
  } finally { await server.stop(); }
});

test("control API protects data with a token while keeping abweb reachable", async () => {
  const manager = { list: () => [], dispatchHttp: async () => false } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0, token: "secret" });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    assert.equal((await fetch(`${base}/api/plugins`)).status, 200);
    assert.equal((await fetch(`${base}/api/plugins`, { headers: { authorization: "Bearer secret" } })).status, 200);
  } finally { await server.stop(); }
});

test("配对码只能从本机取得且只能兑换一次", async () => {
  const manager = { list: () => [], dispatchHttp: async () => false } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0, token: "secret" });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    const codeResponse = await fetch(`${base}/api/pair-code`);
    assert.equal(codeResponse.status, 200);
    const { code, expiresAt } = await codeResponse.json() as { code: string; expiresAt: number };
    assert.ok(expiresAt - Date.now() > 9 * 60 * 1000);
    assert.ok(expiresAt - Date.now() <= 10 * 60 * 1000);
    assert.match(code, /^\d{6}$/);
    const redeem = () => fetch(`${base}/api/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    const [first, second] = await Promise.all([redeem(), redeem()]);
    assert.deepEqual([first.status, second.status].sort(), [200, 403]);
    const winner = first.status === 200 ? first : second;
    const { token, expiresAt: loginExpiresAt } = await winner.json() as { token: string; expiresAt: number };
    assert.ok(loginExpiresAt - Date.now() > 23 * 60 * 60 * 1000);
    assert.ok(loginExpiresAt - Date.now() <= 24 * 60 * 60 * 1000);
    assert.notEqual(token, "secret");
    assert.equal((await fetch(`${base}/api/plugins`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/plugins`)).status, 200);
    const next = await fetch(`${base}/api/pair-code`);
    assert.equal(next.status, 200);
    const renewed = await next.json() as { code: string; expiresAt: number };
    assert.match(renewed.code, /^\d{6}$/);
    assert.ok(renewed.expiresAt - Date.now() > 9 * 60 * 1000);
    const checkRemote = async () => {
      const response: any = { setHeader() {}, end() {} };
      await (server as any).handle({ url: "/api/health", method: "GET", headers: { host: "localhost", authorization: `Bearer ${token}` }, socket: { remoteAddress: "192.168.31.10" } }, response);
      return response.statusCode;
    };
    assert.equal(await checkRemote(), 200);
    (server as any).pairedTokens.set(createHash("sha256").update(token).digest("hex"), Date.now() - 1);
    assert.equal(await checkRemote(), 401);
  } finally { await server.stop(); }
});

test("配对登录重启后保留原24小时期限且过期后拒绝访问", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mab-login-"));
  const sessionFile = join(directory, "paired-sessions.json");
  const manager = { list: () => [], dispatchHttp: async () => false } as any;
  const options = { manager, host: "127.0.0.1", port: 0, token: "before", sessionFile };
  let server = new ControlServer(options);
  try {
    const address = await server.start();
    const base = `http://${address.host}:${address.port}`;
    const { code } = await (await fetch(`${base}/api/pair-code`)).json() as { code: string };
    const response = await fetch(`${base}/api/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    const { token, expiresAt } = await response.json() as { token: string; expiresAt: number };
    const check = async () => {
      const res: any = { setHeader() {}, end() {} };
      await (server as any).handle({ url: "/api/health", method: "GET", headers: { host: "localhost", authorization: `Bearer ${token}` }, socket: { remoteAddress: "192.168.31.10" } }, res);
      return res.statusCode;
    };
    await server.stop();
    server = new ControlServer({ ...options, token: "after" });
    await server.start();
    assert.equal(await check(), 200);
    const stored = JSON.parse(await import("node:fs/promises").then(fs => fs.readFile(sessionFile, "utf8")));
    const hash = createHash("sha256").update(token).digest("hex");
    assert.equal(stored[hash], expiresAt);
    assert.ok(!JSON.stringify(stored).includes(token), "磁盘不保存原始登录令牌");
    await server.stop();
    await writeFile(sessionFile, JSON.stringify({ [hash]: Date.now() - 1 }));
    server = new ControlServer(options);
    await server.start();
    assert.equal(await check(), 401);
  } finally { await server.stop(); await rm(directory, { recursive: true, force: true }); }
});

test("配对码连续失败五次后必须从本机重新获取", async () => {
  const manager = { list: () => [], dispatchHttp: async () => false } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0, token: "secret" });
  const address = await server.start();
  try {
    const base = `http://${address.host}:${address.port}`;
    const { code } = await (await fetch(`${base}/api/pair-code`)).json() as { code: string };
    for (let i = 0; i < 5; i++) {
      const response = await fetch(`${base}/api/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code === "000000" ? "111111" : "000000" }) });
      assert.equal(response.status, 403);
    }
    const valid = await fetch(`${base}/api/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    assert.equal(valid.status, 403);
    assert.equal((await fetch(`${base}/api/pair-code`)).status, 200);
  } finally { await server.stop(); }
});

test("根路径 302 跳转到 abweb 管理页面", async () => {
  const manager = { list: () => [], dispatchHttp: async () => false } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/`, { redirect: "manual" });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/abweb/");
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/health`)).status, 200);
  } finally { await server.stop(); }
});

test("OpenAI 会话键按调用方、插件、本端 AID 和对端隔离并保持稳定", async () => {
  const calls: Array<{ id: string; request: any }> = [];
  const exchanges: unknown[][] = [];
  const manager = { handle: async (id: string, request: any) => { calls.push({ id, request }); return { text: "回复" }; }, recordMessage: (...args: unknown[]) => exchanges.push(args) } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0, token: "primary-secret" });
  (server as any).pairedTokens.set(createHash("sha256").update("paired-secret").digest("hex"), Date.now() + 60_000);
  const address = await server.start();
  try {
    const send = async (id = "workbuddy", extra: Record<string, string> = {}) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/agents/${id}/v1/chat/completions`, {
        method: "POST", headers: { authorization: "Bearer primary-secret", "x-evolcore-session-id": "client-id", "x-evolcore-agent-aid": "local.agentid.cn", "x-aun-peer": "peer.agentid.cn", ...extra },
        body: JSON.stringify({ messages: [{ role: "user", content: "测试" }] }),
      });
      assert.equal(response.status, 200);
      return calls.at(-1)!.request.sessionId;
    };
    const first = await send();
    assert.match(first, /^openai:[a-f0-9]{64}$/);
    assert.equal(await send(), first);
    for (const scoped of [
      await send("doubao"),
      await send("workbuddy", { "x-evolcore-agent-aid": "other.agentid.cn" }),
      await send("workbuddy", { "x-aun-peer": "other-peer.agentid.cn" }),
      await send("workbuddy", { authorization: "Bearer paired-secret" }),
      await send("workbuddy", { "x-evolcore-session-id": "next-session" }),
    ]) assert.notEqual(scoped, first);
    assert.ok(!JSON.stringify(calls).includes("secret"));
    assert.deepEqual(exchanges[0], ["workbuddy", "request", "测试", "peer.agentid.cn", "local.agentid.cn"]);
    await fetch(`http://127.0.0.1:${address.port}/api/agents/workbuddy/v1/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "旧请求" }] }) });
    assert.deepEqual(calls.at(-1)!.request, { task: "旧请求" });
  } finally { await server.stop(); }
});

test("OpenAI 未提供会话头时按对端和本端 AID建立稳定会话", async () => {
  const calls: Array<{ id: string; request: any }> = [];
  const server = new ControlServer({ manager: { handle: async (id: string, request: any) => { calls.push({ id, request }); return { text: "回复" }; }, recordMessage() {} } as any, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const send = async (peer: string, aid = "workassists.agentid.cn") => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/agents/workbuddy/v1/chat/completions`, {
        method: "POST", headers: { "x-aun-peer": peer, "x-evolcore-agent-aid": aid },
        body: JSON.stringify({ messages: [{ role: "user", content: "继续当前任务" }] }),
      });
      assert.equal(response.status, 200);
      return calls.at(-1)!.request.sessionId;
    };
    const first = await send("peer-a.agentid.cn");
    assert.match(first, /^openai:[a-f0-9]{64}$/);
    assert.equal(await send("peer-a.agentid.cn"), first);
    assert.notEqual(await send("peer-b.agentid.cn"), first);
    assert.notEqual(await send("peer-a.agentid.cn", "other.agentid.cn"), first);
  } finally { await server.stop(); }
});

test("未认证远程调用不能使用会话身份，旧请求仍兼容", async () => {
  const calls: any[] = [];
  const server = new ControlServer({ manager: { handle: async (_id: string, request: any) => { calls.push(request); return { text: "回复" }; }, recordMessage() {} } as any });
  for (const headers of [{ "x-evolcore-session-id": "client-id" }, { "x-evolcore-session-id": "client-id", authorization: "Bearer undefined" }, { "x-aun-peer": "peer.agentid.cn", "x-evolcore-agent-aid": "local.agentid.cn" }, {}]) {
    const req = Object.assign(Readable.from([JSON.stringify({ messages: [{ role: "user", content: "测试" }] })]), {
      method: "POST", url: "/api/agents/workbuddy/v1/chat/completions", headers, socket: { remoteAddress: "192.168.31.10" },
    });
    const res = Object.assign(new EventEmitter(), { statusCode: 0, writableEnded: false, setHeader() {}, end() { this.writableEnded = true; } });
    await (server as any).handle(req, res);
    assert.equal(res.statusCode, "x-evolcore-session-id" in headers || "x-aun-peer" in headers ? 401 : 200);
  }
  assert.deepEqual(calls, [{ task: "测试" }]);
});

test("会话归档接口只允许本机或认证调用方，并限制配置请求大小", async () => {
  const calls: unknown[][] = [];
  const sessionManagement = {
    providers: () => [{ pluginId: "demo", scope: "local:one", mode: "current", limitation: "仅当前会话", status: "ready" }],
    config: async () => ({ enabled: false, grants: [] }),
    saveConfig: async (...args: unknown[]) => { calls.push(["config", ...args]); },
    deleteSession: async (...args: unknown[]) => { calls.push(["session", ...args]); },
    deleteSource: async (...args: unknown[]) => { calls.push(["source", ...args]); },
    clear: async (...args: unknown[]) => { calls.push(["clear", ...args]); },
  };
  const server = new ControlServer({ manager: { sessionManagement, dispatchHttp: async () => false } as any, token: "local-secret" });
  const invoke = async (method: string, path: string, body?: unknown, remote = false, token?: string) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
      method, url: path, headers: token ? { authorization: `Bearer ${token}` } : {},
      socket: { remoteAddress: remote ? "192.168.31.10" : "127.0.0.1" },
    });
    let result = "";
    const res = { statusCode: 0, setHeader() {}, end(text: string) { result = text; } };
    await (server as any).handle(req, res);
    return { status: res.statusCode, body: JSON.parse(result) };
  };
  assert.equal((await invoke("GET", "/api/session-history/providers", undefined, true)).status, 401);
  assert.deepEqual((await invoke("GET", "/api/session-history/providers")).body, sessionManagement.providers());
  assert.deepEqual((await invoke("GET", "/api/session-history/providers", undefined, true, "local-secret")).body, sessionManagement.providers());
  assert.equal((await invoke("GET", "/api/session-history/config", undefined, true)).status, 401);
  assert.deepEqual((await invoke("GET", "/api/session-history/config")).body, { enabled: false, grants: [] });
  assert.equal((await invoke("PATCH", "/api/session-history/config", { enabled: true, grants: [] }, true, "local-secret")).status, 200);
  assert.equal((await invoke("DELETE", "/api/session-history/sessions/session-1")).status, 200);
  assert.equal((await invoke("POST", "/api/session-history/delete-source", { source: "source-1" })).status, 200);
  assert.equal((await invoke("DELETE", "/api/session-history")).status, 200);
  assert.equal((await invoke("POST", "/api/session-history/delete-source", { source: 42 })).status, 400);
  assert.equal((await invoke("PATCH", "/api/session-history/config", { payload: "字".repeat(30_000) })).status, 413);
  assert.deepEqual(calls.map((call) => call[0]), ["config", "session", "source", "clear"]);
  assert.ok(!JSON.stringify(calls).includes("local-secret"));
  const anonymousServer = new ControlServer({ manager: { sessionManagement } as any });
  const response: any = { setHeader() {}, end() {} };
  await (anonymousServer as any).handle({ method: "DELETE", url: "/api/session-history", headers: {}, socket: { remoteAddress: "192.168.31.10" } }, response);
  assert.equal(response.statusCode, 401);
});

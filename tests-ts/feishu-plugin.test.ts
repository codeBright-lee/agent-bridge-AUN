import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { FeishuPlugin } from "../src-ts/plugins/feishu";

test("飞书插件把入站消息投递到绑定 Agent 并支持回复", async () => {
  let received: any; let sent = "";
  const client = { async start(handler: any) { this.handler = handler; }, close() {}, async send(_peer: string, text: string) { sent = text; }, handler: undefined as any };
  const state = await mkdtemp(join(tmpdir(), "feishu-plugin-"));
  const plugin = new FeishuPlugin({ client: client as any, ingress: { publish: async (message) => { received = message; await message.reply("收到"); } } });
  await plugin.activate({ dataDir: state, config: { app_id: "cli_1", app_secret: "secret", agent_plugin: "qwenwork" }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: (id) => id === "qwenwork" ? "ready" : undefined });
  await client.handler({ messageId: "om_1", peerId: "ou_1", text: "你好" });
  assert.equal(received.channel, "feishu"); assert.equal(received.agentPlugin, "qwenwork"); assert.equal(sent, "收到");
  await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true });
});

test("飞书新建会话失败向原对端和话题回信", async () => {
  let handler!: (event: any) => Promise<void>;
  const sent: Array<{ peer: string; text: string; thread?: string }> = [];
  const state = await mkdtemp(join(tmpdir(), "feishu-session-error-"));
  const client = {
    async start(value: any) { handler = value; },
    close() {},
    async send(peer: string, text: string, thread?: string) { sent.push({ peer, text, ...(thread ? { thread } : {}) }); },
  };
  const plugin = new FeishuPlugin({ client: client as any, ingress: { publish: async () => { throw new Error("桌面任务忙"); } } });
  try {
    await plugin.activate({ dataDir: state, config: { app_id: "cli_1", app_secret: "secret" }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    await handler({ messageId: "om_1", peerId: "ou_1", chatId: "oc_1", threadId: "thread_1", text: "/new" });
    assert.deepEqual(sent, [{ peer: "ou_1", text: "新建会话失败，请等待当前任务结束后重试；如仍失败请检查后台日志", thread: "thread_1" }]);
    await handler({ messageId: "om_2", peerId: "ou_1", chatId: "oc_1", text: "/new \n正文" });
    assert.equal(sent.length, 1);
  } finally { await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true }); }
});

test("飞书 /new 回复发送失败时不重复发送错误回信", async () => {
  let handler!: (event: any) => Promise<void>;
  let sends = 0;
  const state = await mkdtemp(join(tmpdir(), "feishu-session-reply-error-"));
  const client = { async start(value: any) { handler = value; }, close() {}, async send() { sends++; throw new Error("网络失败"); } };
  const plugin = new FeishuPlugin({ client: client as any, ingress: { publish: async (message) => { await message.reply("已新建"); } } });
  try {
    await plugin.activate({ dataDir: state, config: { app_id: "cli_1", app_secret: "secret" }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    await handler({ messageId: "om_1", peerId: "ou_1", text: "/new" });
    assert.equal(sends, 1);
  } finally { await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true }); }
});

test("未配置凭据时仍注册机器人创建和配置路由", async () => {
  const routes = new Map<string, any>(); const state = await mkdtemp(join(tmpdir(), "feishu-setup-"));
  const plugin = new FeishuPlugin({ client: { async start() {}, close() {} } as any, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: state, config: { app_id: "cli_1", app_secret: "private" }, logger: { info() {}, warn() {}, error() {} }, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    assert.ok(routes.has("GET /abweb/channels/feishu"));
    assert.ok(routes.has("GET /api/plugins/feishu/setup/status"));
    assert.ok(routes.has("POST /api/plugins/feishu/settings"));
    assert.ok(routes.has("POST /api/plugins/feishu/bind"));
    assert.ok(routes.has("POST /api/plugins/feishu/setup/begin"));
    assert.ok(routes.has("POST /api/plugins/feishu/setup/poll"));
    const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
    await routes.get("GET /api/plugins/feishu/setup/status")({}, response);
    assert.equal(JSON.parse(response.body).app_id, "cli_1");
    assert.doesNotMatch(response.body, /private/);
    const page: any = { statusCode: 0, setHeader() {}, end(value: Buffer) { this.body = value.toString(); } };
    await routes.get("GET /abweb/channels/feishu")({ url: "/abweb/channels/feishu" }, page);
    assert.match(page.body, /飞书机器人/);
    await routes.get("POST /api/plugins/feishu/settings")(Readable.from([JSON.stringify({ agent_plugin: "qwenwork", allow_from: "ou_1", allow_chats: "" })]), response);
    assert.equal(JSON.parse((await readFile(join(state, "config.json"), "utf8")).toString()).app_secret, "private");
    await routes.get("POST /api/plugins/feishu/bind")(Readable.from([JSON.stringify({ pluginId: "qwenwork" })]), response);
    assert.equal(JSON.parse((await readFile(join(state, "config.json"), "utf8")).toString()).bindings.cli_1, "qwenwork");
    await plugin.deactivate("stop"); assert.equal(routes.size, 0);
  } finally { await rm(state, { recursive: true, force: true }); }
});

test("一个飞书机器人连接失败不影响另一个机器人", async () => {
  const state = await mkdtemp(join(tmpdir(), "feishu-partial-")); const routes = new Map<string, any>();
  const plugin = new FeishuPlugin({ clientFactory: (config) => ({ async start() { if (config.app_id === "bad") throw new Error("凭据无效"); }, close() {} }) as any, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: state, config: { bots: [{ app_id: "good", app_secret: "one" }, { app_id: "bad", app_secret: "two" }] }, logger: { info() {}, warn() {}, error() {} }, http: { register(route: any) { routes.set(route.path, route.handler); }, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const response: any = { setHeader() {}, end(value: string) { this.body = JSON.parse(value); } };
    await routes.get("/api/plugins/feishu/setup/status")({}, response);
    assert.deepEqual(response.body.bots.map((bot: any) => bot.status), ["ready", "degraded"]);
    assert.deepEqual((await plugin.identity.list()).muAgentBridge, ["good"]);
  } finally { await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true }); }
});

test("飞书设备授权轮询区分等待、拒绝、过期、完成和接口错误", async () => {
  const state = await mkdtemp(join(tmpdir(), "feishu-poll-"));
  const routes = new Map<string, any>();
  const plugin = new FeishuPlugin({ ingress: { publish: async () => undefined } });
  const originalFetch = globalThis.fetch;
  const results = [{}, { device_code: "device_1", verification_uri_complete: "https://accounts.feishu.cn/authorize?code=device_1", interval: 2, expire_in: 60 }, { error: "authorization_pending" }, { error: "slow_down" }, { error: "access_denied" }, { error: "expired_token" }, { error: "invalid_client", error_description: "应用凭据无效" }, { client_id: "cli_2", client_secret: "private" }];
  globalThis.fetch = async () => new Response(JSON.stringify(results.shift() || {}), { headers: { "content-type": "application/json" } });
  try {
    await plugin.activate({ dataDir: state, config: {}, logger: { info() {}, warn() {}, error() {} }, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const handler = routes.get("POST /api/plugins/feishu/setup/poll");
    const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
    await routes.get("POST /api/plugins/feishu/setup/begin")({}, response);
    const begin = JSON.parse(response.body);
    assert.equal(begin.qr_url, begin.url);
    assert.match(begin.qr_image, /^data:image\/png;base64,/);
    assert.equal(begin.interval, 2);
    for (const expected of ["pending", "pending", "denied", "expired", "error", "completed"]) {
      await handler(Readable.from([JSON.stringify({ device_code: "device_1" })]), response);
      const result = JSON.parse(response.body);
      assert.equal(result.status, expected);
      if (result.slow_down) assert.equal(result.slow_down, true);
      assert.equal(result.app_secret, undefined);
    }
    assert.equal(JSON.parse(await readFile(join(state, "config.json"), "utf8")).app_secret, "private");
    await routes.get("GET /api/plugins/feishu/setup/status")({}, response);
    assert.equal(JSON.parse(response.body).app_id, "cli_2");
    assert.equal(JSON.parse(response.body).configured, true);
    assert.doesNotMatch(response.body, /private/);
    globalThis.fetch = async () => { throw new Error("连接失败"); };
    await handler(Readable.from([JSON.stringify({ device_code: "device_1" })]), response);
    assert.equal(response.statusCode, 502);
    assert.match(response.body, /连接失败/);
  } finally { globalThis.fetch = originalFetch; await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true }); }
});

test("飞书保留旧机器人并按 App ID 独立关联、路由和回复", async () => {
  const state = await mkdtemp(join(tmpdir(), "feishu-multi-"));
  const routes = new Map<string, any>(); const handlers = new Map<string, any>(); const sent: string[] = []; const received: any[] = [];
  const plugin = new FeishuPlugin({ clientFactory: (config) => ({
    async start(handler: any) { handlers.set(config.app_id, handler); }, close() {},
    async send(_peer: string, text: string) { sent.push(`${config.app_id}:${text}`); },
  }) as any, ingress: { publish: async (message) => { received.push(message); await message.reply("回复"); } } });
  const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
  try {
    await plugin.activate({ dataDir: state, config: { app_id: "cli_1", app_secret: "first", bindings: { cli_1: "dsh" } }, logger: { info() {}, warn() {}, error() {} }, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    await routes.get("POST /api/plugins/feishu/bot")(Readable.from([JSON.stringify({ app_id: "cli_2", app_secret: "second" })]), response);
    const stored = JSON.parse(await readFile(join(state, "config.json"), "utf8"));
    assert.deepEqual(stored.bots.map((bot: any) => bot.app_id), ["cli_1", "cli_2"]);
    await plugin.deactivate("reload");
    await plugin.activate({ dataDir: state, config: stored, logger: { info() {}, warn() {}, error() {} }, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    await routes.get("POST /api/plugins/feishu/bind")(Readable.from([JSON.stringify({ app_id: "cli_2", pluginId: "doubao" })]), response);
    await routes.get("GET /api/plugins/feishu/setup/status")({}, response);
    assert.equal(JSON.parse(response.body).bots.length, 2);
    assert.doesNotMatch(response.body, /first|second/);
    await handlers.get("cli_1")({ messageId: "om_1", peerId: "ou_1", chatId: "oc_1", text: "一" });
    await handlers.get("cli_2")({ messageId: "om_1", peerId: "ou_1", chatId: "oc_1", text: "二" });
    assert.deepEqual(received.map((message) => [message.agentPlugin, message.recipientId]), [["dsh", "cli_1"], ["doubao", "cli_2"]]);
    assert.deepEqual(sent, ["cli_1:回复", "cli_2:回复"]);
    await routes.get("POST /api/plugins/feishu/bind")(Readable.from([JSON.stringify({ app_id: "cli_2", pluginId: "" })]), response);
    assert.equal(JSON.parse(response.body).ok, true);
    assert.equal(JSON.parse(await readFile(join(state, "config.json"), "utf8")).bindings.cli_2, undefined);
  } finally { await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true }); }
});

test("飞书动态 CLI 只列出安全状态、发现 Agent 并复用机器人绑定", async () => {
  const state = await mkdtemp(join(tmpdir(), "feishu-cli-"));
  const routes = new Map<string, any>();
  const plugin = new FeishuPlugin({
    clientFactory: (config) => ({ async start() { if (config.app_id === "cli_3") throw new Error("连接失败"); }, close() {} }) as any,
    ingress: { publish: async () => undefined },
  });
  const originalFetch = globalThis.fetch;
  let pluginState: "ready" | "stopping" = "ready";
  let stopAfterAgentDiscovery = false;
  let controlApiFails = false;
  globalThis.fetch = async (input) => {
    assert.equal(String(input), "http://127.0.0.1:43121/api/plugins");
    if (stopAfterAgentDiscovery) { pluginState = "stopping"; stopAfterAgentDiscovery = false; }
    if (controlApiFails) throw new Error("token=must-not-leak");
    return new Response(JSON.stringify({ plugins: [
      { id: "qwenwork", type: "agent", status: "ready", displayName: "Qwen" },
      { id: "dsh", type: "agent", status: "starting", displayName: "DSH" },
      { id: "abweb", type: "other", status: "ready", displayName: "ABWeb" },
    ] }), { headers: { "content-type": "application/json" } });
  };
  const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
  const context: any = {
      dataDir: state,
      config: { bots: [{ app_id: "cli_1", app_secret: "feishu-secret" }, { app_id: "cli_2", app_secret: "another-secret" }, { app_id: "cli_3", app_secret: "offline-secret" }] },
      logger: { info() {}, warn() {}, error() {} },
      http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} },
      callPlugin: async () => ({ text: "" }),
      pluginStatus: () => pluginState,
      runtime: { controlUrl: "http://127.0.0.1:43121" },
  };
  try {
    await plugin.activate(context);

    const getCommands = routes.get("GET /api/plugins/feishu/commands");
    const postCommands = routes.get("POST /api/plugins/feishu/commands");
    assert.ok(plugin.manifest.capabilities.includes("cli"));
    assert.equal(typeof getCommands, "function");
    assert.equal(typeof postCommands, "function");
    await getCommands({}, response);
    const manifest = JSON.parse(response.body);
    assert.deepEqual(manifest.commands.map((command: any) => command.name), ["status", "list", "agents", "configure", "bind", "unbind"]);
    assert.equal(manifest.protocolVersion, 1);
    assert.equal(manifest.version, plugin.manifest.version);

    const run = async (...argv: string[]) => {
      response.statusCode = 0;
      await postCommands(Readable.from([JSON.stringify({ protocolVersion: 1, argv })]), response);
      return JSON.parse(response.body);
    };
    const list = await run("list");
    assert.equal(list.ok, true);
    assert.deepEqual(list.data, [
      { app_id: "cli_1", status: "ready", pluginId: "" },
      { app_id: "cli_2", status: "ready", pluginId: "" },
      { app_id: "cli_3", status: "degraded", pluginId: "" },
    ]);
    assert.doesNotMatch(response.body, /feishu-secret|another-secret|offline-secret|app_secret|token/i);
    const status = await run("status");
    assert.equal(status.ok, true);
    assert.doesNotMatch(JSON.stringify(status), /feishu-secret|another-secret|offline-secret|app_secret|token/i);
    assert.deepEqual((await run("agents")).data, [{ id: "qwenwork" }]);
    const controlUrl = context.runtime.controlUrl;
    delete context.runtime.controlUrl;
    const missingControl = await run("agents");
    assert.equal(response.statusCode, 503);
    assert.equal(missingControl.ok, false);
    assert.match(missingControl.message, /控制 API 地址/);
    context.runtime.controlUrl = controlUrl;
    controlApiFails = true;
    const failedControl = await run("agents");
    assert.equal(response.statusCode, 502);
    assert.equal(failedControl.ok, false);
    assert.doesNotMatch(JSON.stringify(failedControl), /must-not-leak|feishu-secret|app_secret|token/i);
    controlApiFails = false;

    assert.deepEqual(await run("bind", "cli_1", "qwenwork"), {
      ok: true, message: "飞书机器人已关联 Agent", data: { app_id: "cli_1", pluginId: "qwenwork" },
    });
    const saved = JSON.parse(await readFile(join(state, "config.json"), "utf8"));
    assert.equal(saved.bindings.cli_1, "qwenwork");
    const unbound = await run("unbind", "cli_1");
    assert.deepEqual(unbound, {
      ok: true, message: "飞书机器人已解除 Agent 关联", data: { app_id: "cli_1" },
    });
    assert.doesNotMatch(JSON.stringify(unbound), /feishu-secret|another-secret|offline-secret|app_secret|token/i);
    const afterUnbind = JSON.parse(await readFile(join(state, "config.json"), "utf8"));
    assert.equal(afterUnbind.bindings.cli_1, undefined);
    assert.deepEqual(afterUnbind.bots.map((bot: any) => bot.app_id), ["cli_1", "cli_2", "cli_3"]);
    assert.equal(afterUnbind.bots.find((bot: any) => bot.app_id === "cli_1").app_secret, "feishu-secret");

    stopAfterAgentDiscovery = true;
    const stoppedAgent = await run("bind", "cli_1", "qwenwork");
    assert.equal(stoppedAgent.ok, false);
    assert.equal(response.statusCode, 400);
    assert.equal(stoppedAgent.message, "目标 Agent 插件未启动或类型无效");
    assert.doesNotMatch(JSON.stringify(stoppedAgent), /feishu-secret|another-secret|offline-secret/);
    pluginState = "ready";

    const blockedDataDir = join(state, "not-a-directory");
    await writeFile(blockedDataDir, "file");
    context.dataDir = blockedDataDir;
    const persistenceFailure = await run("bind", "cli_1", "qwenwork");
    assert.equal(persistenceFailure.ok, false);
    assert.equal(response.statusCode, 500);
    assert.doesNotMatch(JSON.stringify(persistenceFailure), /feishu-secret|another-secret|offline-secret|app_secret|token/i);
    context.dataDir = state;

    for (const argv of [["bind", "missing", "qwenwork"], ["bind", "cli_3", "qwenwork"], ["bind", "cli_1", "abweb"], ["bind", "cli_1", "dsh"], ["unbind", "missing"], ["unknown"], ["status", "extra"]]) {
      const result = await run(...argv);
      assert.equal(result.ok, false);
      assert.equal(typeof result.message, "string");
      assert.doesNotMatch(JSON.stringify(result), /feishu-secret|another-secret|offline-secret|app_secret|token/i);
    }
    await postCommands(Readable.from([JSON.stringify({ protocolVersion: 2, argv: ["list"] })]), response);
    assert.equal(JSON.parse(response.body).ok, false);
    assert.doesNotMatch(response.body, /feishu-secret|another-secret/);
  } finally {
    globalThis.fetch = originalFetch;
    await plugin.deactivate("stop");
    await rm(state, { recursive: true, force: true });
  }
});

test("飞书并发关联中一次保存失败不回滚另一台机器人的成功绑定", async () => {
  const state = await mkdtemp(join(tmpdir(), "feishu-cli-concurrent-"));
  const routes = new Map<string, any>();
  const plugin = new FeishuPlugin({ clientFactory: () => ({ async start() {}, close() {} }) as any, ingress: { publish: async () => undefined } });
  const originalFetch = globalThis.fetch;
  let secondFetch!: () => void;
  const secondFetchStarted = new Promise<void>((resolve) => { secondFetch = resolve; });
  let fetchCount = 0;
  globalThis.fetch = async () => {
    if (++fetchCount === 2) secondFetch();
    return new Response(JSON.stringify({ plugins: [{ id: "qwenwork", type: "agent", status: "ready" }] }), { headers: { "content-type": "application/json" } });
  };
  const context: any = {
    dataDir: state,
    config: { bots: [{ app_id: "cli_1", app_secret: "secret-1" }, { app_id: "cli_2", app_secret: "secret-2" }] },
    logger: { info() {}, warn() {}, error() {} },
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} },
    callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", runtime: { controlUrl: "http://127.0.0.1:43121" },
  };
  try {
    await plugin.activate(context);
    const execute = async (...argv: string[]) => {
      const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
      await routes.get("POST /api/plugins/feishu/commands")(Readable.from([JSON.stringify({ protocolVersion: 1, argv })]), response);
      return { statusCode: response.statusCode, body: JSON.parse(response.body) };
    };
    let persistCalls = 0;
    let failFirstPersist!: () => void;
    const firstPersistStarted = new Promise<void>((resolve) => { failFirstPersist = resolve; });
    let releaseFirstPersist!: () => void;
    const firstPersistGate = new Promise<void>((resolve) => { releaseFirstPersist = resolve; });
    const persist = (plugin as any).persist.bind(plugin);
    (plugin as any).persist = async () => {
      if (++persistCalls === 1) { failFirstPersist(); await firstPersistGate; throw new Error("模拟磁盘写入失败"); }
      await persist();
    };

    const failedBind = execute("bind", "cli_1", "qwenwork");
    await firstPersistStarted;
    const successfulBind = execute("bind", "cli_2", "qwenwork");
    await secondFetchStarted;
    await new Promise((resolve) => setImmediate(resolve));
    releaseFirstPersist();
    const [failed, succeeded] = await Promise.all([failedBind, successfulBind]);
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.ok, false);
    assert.doesNotMatch(JSON.stringify(failed.body), /secret|token|app_secret/i);
    assert.equal(succeeded.statusCode, 200);
    assert.equal(succeeded.body.ok, true);
    assert.deepEqual((await plugin.health()).details?.bindings, { cli_2: "qwenwork" });
    const saved = JSON.parse(await readFile(join(state, "config.json"), "utf8"));
    assert.equal(saved.bindings.cli_1, undefined);
    assert.equal(saved.bindings.cli_2, "qwenwork");
  } finally {
    globalThis.fetch = originalFetch;
    await plugin.deactivate("stop");
    await rm(state, { recursive: true, force: true });
  }
});

test("飞书 CLI 凭据配置保存密钥但不在响应中返回，并可同时关联 Agent", async () => {
  const state = await mkdtemp(join(tmpdir(), "feishu-cli-configure-"));
  const routes = new Map<string, any>();
  const originalFetch = globalThis.fetch;
  const plugin = new FeishuPlugin({ client: { async start() {}, close() {} } as any, ingress: { publish: async () => undefined } });
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ agents: [{ id: "workbuddy", available: true }] }), { status: 200 });
    await plugin.activate({ dataDir: state, config: {}, logger: { info() {}, warn() {}, error() {} }, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", runtime: { controlUrl: "http://127.0.0.1:1" } as any });
    const handler = routes.get("POST /api/plugins/feishu/commands");
    const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
    await handler(Readable.from([JSON.stringify({ protocolVersion: 1, argv: ["configure", "cli_secretless", "--agent", "workbuddy"], secret: "never-return-this" })]), response);
    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /never-return-this/);
    const saved = JSON.parse(await readFile(join(state, "config.json"), "utf8"));
    assert.equal(saved.bots[0].app_secret, "never-return-this");
    assert.equal(saved.bindings.cli_secretless, "workbuddy");
  } finally { globalThis.fetch = originalFetch; await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true }); }
});

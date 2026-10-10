import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

test("未配置凭据时仍注册机器人创建和配置路由", async () => {
  const routes = new Map<string, any>(); const state = await mkdtemp(join(tmpdir(), "feishu-setup-"));
  const plugin = new FeishuPlugin({ ingress: { publish: async () => undefined } });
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

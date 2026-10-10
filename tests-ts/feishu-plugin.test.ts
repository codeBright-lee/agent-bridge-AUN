import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const paths: string[] = []; const state = await mkdtemp(join(tmpdir(), "feishu-setup-"));
  const plugin = new FeishuPlugin({ ingress: { publish: async () => undefined } });
  await plugin.activate({ dataDir: state, config: {}, logger: { info() {}, warn() {}, error() {} }, http: { register(route: any) { paths.push(route.path); }, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  assert.deepEqual(paths.sort(), ["/api/plugins/feishu/bot", "/api/plugins/feishu/setup/begin", "/api/plugins/feishu/setup/poll"]);
  await plugin.deactivate("stop"); await rm(state, { recursive: true, force: true });
});

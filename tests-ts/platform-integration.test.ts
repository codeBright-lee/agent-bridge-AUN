import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ControlServer } from "../src-ts/control-server";
import { PluginManager } from "../src-ts/plugin-manager";
import { DoubaoPlugin, doubaoManifest } from "../src-ts/plugins/doubao";
import { dshManifest } from "../src-ts/plugins/dsh";
import { qwenworkManifest } from "../src-ts/plugins/qwenwork";

test("daemon discovers the bundled TypeScript plugin set and serves abweb", async () => {
  const state = await mkdtemp(join(tmpdir(), "agent-bridge-platform-"));
  const manager = new PluginManager({ pluginsDir: resolve(process.cwd(), "plugins"), stateDir: state });
  const records = await manager.discover();
  assert.deepEqual(records.map((record) => record.id).sort(), ["abweb", "aun", "chatgpt", "claude-cli", "codex-cli", "doubao", "dsh", "feishu", "qwenwork", "workbuddy"]);
  assert.equal(records.find((record) => record.id === "aun")?.type, "channel");
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    await manager.start("abweb");
    await manager.start("feishu");
    const page = await fetch(`http://${address.host}:${address.port}/abweb/index.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /mab 管理/);
    const plugins = await (await fetch(`http://${address.host}:${address.port}/api/plugins`)).json() as { plugins: Array<{ id: string; manifest: { managementPage?: string } }> };
    assert.equal(plugins.plugins.find((plugin) => plugin.id === "feishu")?.manifest.managementPage, "/abweb/channels/feishu");
    const feishuPage = await fetch(`http://${address.host}:${address.port}/abweb/channels/feishu`);
    assert.equal(feishuPage.status, 200);
    assert.match(await feishuPage.text(), /飞书机器人/);
    const oldAids = await fetch(`http://${address.host}:${address.port}/api/aids`);
    assert.equal(oldAids.status, 200);
    assert.equal((await oldAids.json() as { canCreate: boolean }).canCreate, false);
    await manager.stop("feishu");
    assert.equal((await fetch(`http://${address.host}:${address.port}/abweb/channels/feishu`)).status, 404);
    const unavailable = await fetch(`http://${address.host}:${address.port}/v1/models`);
    assert.equal(unavailable.status, 404);
  } finally {
    if (manager.get("feishu")?.record.status === "ready") await manager.stop("feishu");
    await manager.stop("abweb");
    await server.stop();
    await rm(state, { recursive: true, force: true });
  }
});

test("model manifests keep the platform defaults and explicit doubao degraded adapter", async () => {
  assert.equal(qwenworkManifest.defaults.cdpPort, 9228);
  assert.equal(qwenworkManifest.defaults.httpPort, 17893);
  assert.equal(dshManifest.id, "dsh");
  assert.equal(doubaoManifest.id, "doubao");
});

test("新 Channel 只通过清单和自身路由提供管理页面", async () => {
  const state = await mkdtemp(join(tmpdir(), "agent-bridge-channel-"));
  const pluginDir = join(state, "plugins", "sample");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ id: "sample", version: "1.0.0", type: "channel", displayName: "示例通道", entry: "index.js", apiVersion: "1", capabilities: ["channel"], managementPage: "/abweb/channels/sample" }));
  await writeFile(join(pluginDir, "index.js"), `module.exports = class { async activate(context) { this.dispose = context.http.register({ method: "GET", path: "/abweb/channels/sample", handler: (_request, response) => { response.statusCode = 200; response.end("示例通道设置"); } }); } async deactivate() { this.dispose(); } async health() { return { status: "ready" }; } async handle() { throw new Error("不支持"); } }`);
  const manager = new PluginManager({ pluginsDir: join(state, "plugins"), stateDir: join(state, "state") });
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  try {
    await manager.discover();
    const address = await server.start();
    await manager.start("sample");
    const base = `http://${address.host}:${address.port}`;
    const plugins = await (await fetch(`${base}/api/plugins`)).json() as { plugins: Array<{ id: string; manifest: { managementPage?: string } }> };
    assert.equal(plugins.plugins.find((plugin) => plugin.id === "sample")?.manifest.managementPage, "/abweb/channels/sample");
    assert.equal(await (await fetch(`${base}/abweb/channels/sample`)).text(), "示例通道设置");
    await manager.stop("sample");
    assert.equal((await fetch(`${base}/abweb/channels/sample`)).status, 404);
  } finally {
    if (manager.get("sample")?.record.status === "ready") await manager.stop("sample");
    await server.stop(); await rm(state, { recursive: true, force: true });
  }
});

test("doubao plugin forwards a request through its client", async () => {
  const calls: string[] = [];
  const client = {
    async connect() {},
    async close() {},
    connected: () => true,
    async direct(text: string) { calls.push(text); return "豆包回复"; },
  };
  const plugin = new DoubaoPlugin(client);
  await plugin.activate({ config: {} });
  assert.deepEqual(await plugin.handle({ task: "你好" }), { text: "豆包回复" });
  assert.deepEqual(calls, ["你好"]);
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate();
});

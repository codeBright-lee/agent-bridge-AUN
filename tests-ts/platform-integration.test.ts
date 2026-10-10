import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
  assert.deepEqual(records.map((record) => record.id).sort(), ["abweb", "aun", "doubao", "dsh", "feishu", "qwenwork", "workbuddy"]);
  assert.equal(records.find((record) => record.id === "aun")?.type, "channel");
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    await manager.start("abweb");
    const page = await fetch(`http://${address.host}:${address.port}/abweb/index.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /mab 管理/);
    const unavailable = await fetch(`http://${address.host}:${address.port}/v1/models`);
    assert.equal(unavailable.status, 404);
  } finally {
    await manager.stop("abweb");
    await server.stop();
    await rm(state, { recursive: true, force: true });
  }
});

test("model manifests keep the platform defaults and explicit doubao degraded adapter", async () => {
  assert.equal(qwenworkManifest.defaults.cdpPort, 9226);
  assert.equal(qwenworkManifest.defaults.httpPort, 17893);
  assert.equal(dshManifest.id, "dsh");
  assert.equal(doubaoManifest.id, "doubao");
});

test("doubao plugin forwards a request through its client", async () => {
  const calls: string[] = [];
  const client = {
    async connect() {},
    close() {},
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

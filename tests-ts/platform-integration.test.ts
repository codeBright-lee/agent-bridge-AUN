import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ControlServer } from "../src-ts/control-server";
import { PluginManager } from "../src-ts/plugin-manager";
import { doubaoManifest } from "../src-ts/plugins/doubao";
import { dshManifest } from "../src-ts/plugins/dsh";
import { qwenworkManifest } from "../src-ts/plugins/qwenwork";

test("daemon discovers the bundled TypeScript plugin set and serves abweb", async () => {
  const state = await mkdtemp(join(tmpdir(), "agent-bridge-platform-"));
  const manager = new PluginManager({ pluginsDir: resolve(process.cwd(), "plugins"), stateDir: state });
  const records = await manager.discover();
  assert.deepEqual(records.map((record) => record.id).sort(), ["abweb", "aun", "doubao", "dsh", "qwenwork"]);
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    await manager.start("abweb");
    const page = await fetch(`http://${address.host}:${address.port}/abweb/index.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Agent Bridge Web/);
    const unavailable = await fetch(`http://${address.host}:${address.port}/v1/models`);
    assert.equal(unavailable.status, 404);
  } finally {
    await manager.stop("abweb");
    await server.stop();
    await rm(state, { recursive: true, force: true });
  }
});

test("AUN plugin loads the installed SDK and remains manageable without an identity", async () => {
  const state = await mkdtemp(join(tmpdir(), "agent-bridge-aun-sdk-"));
  const manager = new PluginManager({ pluginsDir: resolve(process.cwd(), "plugins"), stateDir: state });
  try {
    await manager.discover();
    await manager.start("aun");
    assert.equal((await manager.health("aun")).status, "degraded");
  } finally {
    await manager.stop("aun");
    await rm(state, { recursive: true, force: true });
  }
});

test("model manifests keep the platform defaults and explicit doubao degraded adapter", async () => {
  assert.equal(qwenworkManifest.defaults.cdpPort, 9226);
  assert.equal(qwenworkManifest.defaults.httpPort, 17893);
  assert.equal(dshManifest.id, "dsh");
  assert.equal(doubaoManifest.id, "doubao");
});

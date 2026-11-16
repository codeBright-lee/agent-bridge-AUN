import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ControlServer } from "../src-ts/control-server";
import { PluginManager } from "../src-ts/plugin-manager";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "plugin-config-revision-"));
  const directory = join(root, "plugins", "configurable");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "configurable", type: "agent", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
  await writeFile(join(directory, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'})};");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  t.after(async () => { await server.stop(); await manager.logs.flush(); await rm(root, { recursive: true, force: true }); });
  await manager.discover();
  const initial = { aid: "manager.agentid.cn", allowedPeers: ["owner.agentid.cn"], allowedAgents: ["hermes"], nested: { z: 1, a: 2 } };
  await manager.saveConfig("configurable", initial);
  const address = await server.start();
  const url = `http://${address.host}:${address.port}/api/plugins/configurable/config`;
  const get = async (): Promise<Record<string, any>> => { const response = await fetch(url); assert.equal(response.status, 200); return response.json(); };
  const patch = (body: unknown) => fetch(url, { method: "PATCH", body: JSON.stringify(body) });
  return { root, manager, initial, get, patch, path: join(root, "state", "configurable", "config.json") };
}

test("插件配置版本按有效配置规范序列化计算，秘密仍按原值参与版本", async t => {
  const { manager, initial, get, path } = await fixture(t);
  const first = await get();
  assert.match(first._revision, /^[a-f0-9]{64}$/);
  assert.equal(first._revision, createHash("sha256").update('{"aid":"manager.agentid.cn","allowedAgents":["hermes"],"allowedPeers":["owner.agentid.cn"],"nested":{"a":2,"z":1}}').digest("hex"));
  await writeFile(path, JSON.stringify({ nested: { a: 2, z: 1 }, allowedAgents: initial.allowedAgents, allowedPeers: initial.allowedPeers, aid: initial.aid }));
  assert.equal((await get())._revision, first._revision);
  await manager.saveConfig("configurable", { apiKey: "测试秘密一" });
  const secret = await get();
  assert.equal(secret.apiKey, "******");
  await manager.saveConfig("configurable", { apiKey: "测试秘密二" });
  const changed = await get();
  assert.equal(changed.apiKey, "******");
  assert.notEqual(changed._revision, secret._revision);
});

test("同一版本的并发配置条件更新只成功一次，冲突不覆盖其他字段", async t => {
  const { manager, initial, get, patch, path } = await fixture(t);
  const { _revision } = await get();
  const changes = [{ allowedPeers: ["first.agentid.cn"] }, { allowedPeers: ["second.agentid.cn"] }];
  const responses = await Promise.all(changes.map(_changes => patch({ _expectedRevision: _revision, _changes })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const winner = responses.findIndex(response => response.status === 200);
  const current = await manager.config("configurable");
  assert.deepEqual(current, { ...initial, ...changes[winner] });
  const before = await readFile(path, "utf8");
  const stale = await patch({ _expectedRevision: _revision, _changes: { allowedAgents: ["doubao"] } });
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /配置.*变更|版本/);
  assert.equal(await readFile(path, "utf8"), before);
});

test("普通保存与条件更新共用配置串行锁，并保留旧配置请求格式", async t => {
  const { manager, initial, get, patch } = await fixture(t);
  const { _revision } = await get();
  const original = manager.config.bind(manager);
  let blocked = false;
  let entered!: () => void;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  manager.config = async id => { const result = await original(id); if (!blocked) { blocked = true; entered(); await gate; } return result; };
  const ordinary = manager.saveConfig("configurable", { aid: "new-manager.agentid.cn" });
  await ready;
  const originalConditional = manager.saveConfigIfCurrent.bind(manager);
  let conditionalEntered!: () => void;
  const conditionalReady = new Promise<void>(resolve => { conditionalEntered = resolve; });
  manager.saveConfigIfCurrent = (id, expectedRevision, changes) => { const result = originalConditional(id, expectedRevision, changes); conditionalEntered(); return result; };
  const conditional = patch({ _expectedRevision: _revision, _changes: { allowedPeers: ["other.agentid.cn"] } });
  await conditionalReady;
  release();
  await ordinary;
  assert.equal((await conditional).status, 409);
  assert.deepEqual(await manager.config("configurable"), { ...initial, aid: "new-manager.agentid.cn" });
  const snapshot = await get();
  const legacy = await patch({ ...snapshot, allowedAgents: ["doubao"] });
  assert.equal(legacy.status, 200);
  assert.deepEqual(await manager.config("configurable"), { ...initial, aid: "new-manager.agentid.cn", allowedAgents: ["doubao"] });
});

test("普通插件配置并发保存按最新内容合并，修改 AID 不回写旧字段", async t => {
  const { manager, initial } = await fixture(t);
  await Promise.all([
    manager.saveConfig("configurable", { allowedPeers: ["second.agentid.cn"] }),
    manager.setAid("configurable", "second-manager.agentid.cn"),
  ]);
  assert.deepEqual(await manager.config("configurable"), { ...initial, aid: "second-manager.agentid.cn", allowedPeers: ["second.agentid.cn"] });
});

test("配置条件更新拒绝不完整或类型错误的版本信封", async t => {
  const { manager, initial, patch } = await fixture(t);
  for (const body of [{ _expectedRevision: "bad", _changes: {} }, { _expectedRevision: "a".repeat(64) }, { _changes: {} }, { _expectedRevision: "a".repeat(64), _changes: [] }, { _expectedRevision: "a".repeat(64), _changes: null }]) {
    assert.equal((await patch(body)).status, 400);
    assert.deepEqual(await manager.config("configurable"), initial);
  }
});

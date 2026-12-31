import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { ControlServer } from "../src-ts/control-server";
import type { Plugin, PluginContext } from "../src-ts/plugin";
import { configRevision, PluginManager } from "../src-ts/plugin-manager";

const aid = "bridge.agentid.cn", peer = "peer.agentid.cn", other = "other.agentid.cn";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "aun-contact-config-hook-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  t.after(async () => { for (const id of ["aun", "manager"]) await manager.stop(id).catch(() => {}); await manager.logs.flush(); await rm(root, { recursive: true, force: true }); });
  for (const [id, type] of [["manager", "agent"], ["aun", "channel"]]) {
    const directory = join(root, "plugins", id); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: type === "channel" ? ["channel"] : [], ...(id === "manager" ? { configSchema: "config.schema.json" } : {}) }));
    await writeFile(join(directory, "index.js"), "module.exports={activate:async function(context){this.context=context},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'})};");
    if (id === "manager") {
      const schema = JSON.parse(await readFile(resolve("plugins/manager/config.schema.json"), "utf8"));
      await writeFile(join(directory, "config.schema.json"), JSON.stringify({ ...schema, "x-agent-bridge": { reload: "restart" } }));
    }
  }
  await manager.discover();
  const initial = { aid, allowedPeers: [peer], allowedAgents: [] };
  await manager.saveConfig("manager", initial);
  await manager.saveConfig("aun", { bindings: { [aid]: "manager" } });
  await manager.start("aun");
  const context = (manager.get("aun")!.instance as Plugin & { context: PluginContext }).context;
  const setHook = (hook: Plugin["updateAunManagementPeers"]) => Object.assign(manager.get("aun")!.instance!, { updateAunManagementPeers: hook });
  return { manager, context, initial, setHook, revision: async () => configRevision(await manager.config("manager")) };
}

test("manager 手工授权增删在真实配置保存前进入 AUN 来源回调，保留旧整表格式", async t => {
  const f = await fixture(t), calls: string[][] = [];
  f.setHook(async (self, revision, peers, apply) => {
    assert.equal(self, aid); assert.equal(revision, await f.revision());
    assert.deepEqual((await f.manager.config("manager")).allowedPeers, calls.length ? [peer, other] : [peer]);
    calls.push([...peers]);
    return apply();
  });
  assert.deepEqual(await f.manager.saveConfig("manager", { ...f.initial, allowedPeers: [peer, other] }), { action: "restart", restartRequired: true });
  await f.manager.saveConfigIfCurrent("manager", await f.revision(), { allowedPeers: [other] });
  assert.deepEqual(calls, [[peer, other], [other]]);
  assert.deepEqual((await f.manager.config("manager")).allowedPeers, [other]);
});

test("manager 内部好友与正式绑定写入可重入配置入口，不登记手工来源或等待自身配置锁", async t => {
  const f = await fixture(t), source = new AsyncLocalStorage<"friend" | "binding" | "manual">(), manual: string[][] = [];
  const server = new ControlServer({ manager: f.manager, host: "127.0.0.1", port: 0 });
  t.after(() => server.stop());
  const address = await server.start();
  f.setHook(async (_self, revision, peers, apply) => {
    if (source.getStore()) return apply();
    manual.push([...peers]);
    const current = await f.manager.config("manager");
    await source.run("manual", () => f.context.saveAunManagementPeers!(aid, revision, current.allowedPeers as string[]));
    return apply();
  });
  for (const internal of ["friend", "binding"] as const)
    await source.run(internal, async () => f.context.saveAunManagementPeers!(aid, await f.revision(), [peer, other]));
  assert.deepEqual(manual, []);
  const response = await fetch(`http://${address.host}:${address.port}/api/plugins/manager/config`, { method: "PATCH", body: JSON.stringify({ allowedPeers: [other] }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, action: "restart", restartRequired: true });
  assert.deepEqual(manual, [[other]]);
  assert.deepEqual((await f.manager.config("manager")).allowedPeers, [other]);
});

test("manager 版本冲突、混合变更和配置校验失败均不登记来源或写入", async t => {
  const f = await fixture(t); let calls = 0;
  f.setHook(async (_self, _revision, _peers, apply) => { calls++; return apply(); });
  await assert.rejects(f.manager.saveConfigIfCurrent("manager", "0".repeat(64), { allowedPeers: [other] }), { statusCode: 409 });
  await assert.rejects(f.manager.saveConfig("manager", { allowedPeers: [other], allowedAgents: ["hermes"] }), { statusCode: 409 });
  await assert.rejects(f.manager.saveConfig("manager", { allowedPeers: [other, other] }), /配置无效/);
  assert.equal(calls, 0); assert.deepEqual(await f.manager.config("manager"), f.initial);
});

test("manager 原配置页整表仅修改其他字段时保留正常保存，仅名单请求可明确重确认来源", async t => {
  const f = await fixture(t); let calls = 0;
  f.setHook(async (_self, _revision, _peers, apply) => { calls++; return apply(); });
  const current = { ...f.initial, allowedAgents: ["hermes"] };
  await f.manager.saveConfig("manager", current);
  await f.manager.saveConfig("manager", current);
  assert.equal(calls, 0); assert.deepEqual(await f.manager.config("manager"), current);
  await f.manager.saveConfigIfCurrent("manager", await f.revision(), { allowedPeers: [peer] });
  assert.equal(calls, 1); assert.deepEqual(await f.manager.config("manager"), current);
});

test("manager 来源回调失败不会返回配置假成功，回调等待期间的新版本仍拒绝覆盖", async t => {
  const f = await fixture(t);
  f.setHook(async () => { throw new Error("来源意图保存失败"); });
  await assert.rejects(f.manager.saveConfig("manager", { allowedPeers: [other] }), /来源意图保存失败/);
  assert.deepEqual(await f.manager.config("manager"), f.initial);
  f.setHook(async (_self, _revision, _peers, apply) => {
    await f.manager.saveConfig("manager", { allowedAgents: ["hermes"] });
    return apply();
  });
  await assert.rejects(f.manager.saveConfig("manager", { allowedPeers: [other] }), { statusCode: 409 });
  assert.deepEqual(await f.manager.config("manager"), { ...f.initial, allowedAgents: ["hermes"] });
});

test("manager 已有关联但 AUN 停止或不支持来源入口时拒绝保存，无关联保留初始化入口", async t => {
  const f = await fixture(t);
  await f.manager.start("manager");
  assert.equal((f.manager.get("manager")!.instance as Plugin & { context: PluginContext }).context.saveAunManagementPeers, undefined);
  await assert.rejects(f.context.saveAunManagementPeers!("different.agentid.cn", await f.revision(), [other]), { statusCode: 409 });
  await assert.rejects(f.manager.saveConfig("manager", { allowedPeers: [other] }), { statusCode: 409 });
  await f.manager.stop("aun");
  await assert.rejects(f.context.saveAunManagementPeers!(aid, await f.revision(), [other]));
  await assert.rejects(f.manager.saveConfig("manager", { allowedPeers: [other] }), { statusCode: 409 });
  assert.deepEqual(await f.manager.config("manager"), f.initial);
  await f.manager.saveConfig("aun", { bindings: {} });
  await f.manager.saveConfig("manager", { allowedPeers: [other] });
  assert.deepEqual((await f.manager.config("manager")).allowedPeers, [other]);
});

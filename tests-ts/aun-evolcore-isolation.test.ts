import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

const external = "external.agentid.cn";
const own = "created.agentid.cn";
const legacy = "legacy.agentid.cn";

async function fixture(config: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-evolcore-isolation-"));
  const dataDir = join(root, "state");
  await mkdir(dataDir);
  await writeFile(join(root, "created-aids.json"), JSON.stringify([legacy]));
  await mkdir(join(root, "agents", external), { recursive: true });
  const externalConfig = join(root, "agents", external, "config.json");
  const original = JSON.stringify({ enabled: true, active_baseagent: "claude" });
  await writeFile(externalConfig, original);
  const connects: string[] = [];
  const calls: string[][] = [];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [external, own, legacy].map(aid => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      async register() { throw new Error("不应重新注册已有身份"); }
      close() {}
    },
    AUNClient: class {
      constructor(readonly aid: string) {}
      on() { return { unsubscribe() {} }; }
      async connect() { connects.push(this.aid); }
      async close() {}
      async call() { throw new Error("不应操作外部身份"); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, runEc: async args => { calls.push(args); return { ok: true }; }, ingress: { publish: async () => undefined } });
  const activate = (value: Record<string, unknown>) => plugin.activate({ dataDir, config: { aun_path: root, created_aids: [own], ...value },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
  try { await activate(config); }
  catch (error) { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); throw error; }
  return { plugin, connects, calls, activate, saved: async () => JSON.parse(await readFile(join(dataDir, "config.json"), "utf8")),
    async checkExternal() { assert.equal(await readFile(externalConfig, "utf8"), original); assert.deepEqual(calls, []); },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); } };
}

test("AUN 升级先持久清除 EvolCore 旧关联再连接本工程身份，重载不恢复旧关联", async () => {
  const state = await fixture({ aid: external, identities: [external, own, legacy],
    bindings: { [external]: "workbuddy", [own]: "dsh", [legacy]: "qwenwork" },
    binding_times: { [external]: "旧时间", [own]: "保留时间" },
    ability_selections: { [external]: ["agent/task/run"] }, ability_owners: { [external]: "owner.agentid.cn" },
    ability_owner_verifications: { [external]: "owner.agentid.cn" },
    ability_ledgers: { [external]: { "agent/task/run": { definition_id: "old", release_id: "old", plugin_id: "workbuddy", plugin_version: "1" } } },
  });
  try {
    assert.deepEqual(state.connects, [own, legacy]);
    const saved = await state.saved();
    assert.deepEqual(saved.bindings, { [own]: "dsh", [legacy]: "qwenwork" });
    assert.deepEqual(saved.binding_times, { [own]: "保留时间" });
    assert.deepEqual(saved.identities, [own, legacy]);
    assert.equal(saved.aid, "");
    assert.equal(saved.ability_selections[external], undefined);
    assert.equal(saved.ability_owners[external], undefined);
    assert.equal(saved.ability_owner_verifications[external], undefined);
    assert.deepEqual((await state.plugin.identity.list()).evolcore, [external]);
    await state.plugin.deactivate("reload");
    await state.activate(saved);
    assert.deepEqual(state.connects, [own, legacy, own, legacy]);
    await state.checkExternal();
  } finally { await state.close(); }
});

test("AUN 禁止重新关联 EvolCore 身份，也禁止通过创建入口复用该身份", async () => {
  const state = await fixture();
  try {
    await assert.rejects(state.plugin.identity.bind("workbuddy", external, 26107), /EvolCore.*不能关联/);
    await assert.rejects(state.plugin.identity.create(external, "owner.agentid.cn"), /EvolCore/);
    await assert.rejects(state.plugin.aunManagement.create({ aid: external, ownerAid: "owner.agentid.cn" }), /EvolCore/);
    assert.deepEqual(state.connects, []);
    assert.deepEqual((await state.plugin.health()).details?.bindings, {});
    await state.checkExternal();
  } finally { await state.close(); }
});

test("AUN 本工程及旧版创建记录中的身份仍可正常关联", async () => {
  const state = await fixture();
  try {
    await state.plugin.identity.bind("dsh", own, 26107);
    await state.plugin.identity.bind("qwenwork", legacy, 26107);
    assert.deepEqual((await state.plugin.health()).details?.bindings, { [own]: "dsh", [legacy]: "qwenwork" });
    await state.checkExternal();
  } finally { await state.close(); }
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

for (const source of ["default", "config", "environment", "alias"] as const) {
  test(`AUN ${source} 不读取旧身份，新建 AID 只写入独立目录，重载不恢复旧关联`, async () => {
    const root = await mkdtemp(join(tmpdir(), "aun-home-"));
    const previous = Object.fromEntries(["HOME", "USERPROFILE", "AUN_HOME", "EVOLCORE_HOME"].map(key => [key, process.env[key]]));
    const external = join(root, ".evolcore"), target = join(root, "agent-bridge", "aun"), state = join(root, "state", "aun");
    const old = "old.agentid.cn", fresh = "fresh.agentid.cn";
    const paths: string[] = [], loaded: string[] = [], connects: string[] = [];
    const routes = new Map<string, any>();
    const sdk = { AIDStore: class {
      constructor(readonly options: any) { paths.push(options.aunPath); }
      list() { return { ok: true, data: { identities: (this.options.aunPath === external ? [old] : existsSync(join(target, "AIDs", fresh, "aun.db")) ? [fresh] : []).map(aid => ({ aid })) } }; }
      load(aid: string) { loaded.push(aid); return { ok: true, data: { aid } }; }
      async register(aid: string) { await mkdir(join(this.options.aunPath, "AIDs", aid), { recursive: true }); await writeFile(join(this.options.aunPath, "AIDs", aid, "aun.db"), "测试身份"); return { ok: true }; }
      close() {}
    }, AUNClient: class {
      constructor(readonly aid: string) {}
      on() { return { unsubscribe() {} }; }
      async connect() { connects.push(this.aid); }
      async close() {}
    } } as unknown as AunSdk;
    const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
    const activate = (config: Record<string, unknown>) => plugin.activate({ dataDir: state, config, logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register(route: any) { routes.set(route.path, route.handler); }, unregister() {} } });
    try {
      await mkdir(state, { recursive: true }); await mkdir(external);
      await writeFile(join(external, "sentinel"), "外部目录不变");
      await writeFile(join(root, "state", "created-aids.json"), JSON.stringify([old]));
      process.env.HOME = process.env.USERPROFILE = root; process.env.EVOLCORE_HOME = external; delete process.env.AUN_HOME;
      const config: Record<string, unknown> = { aid: old, created_aids: [old], identities: [old], bindings: { [old]: "workbuddy" }, owner_watch_aids: [old] };
      if (source === "config") { config.aun_path = external; config.root_ca_path = join(external, "CA", "root.crt"); }
      if (source === "environment") process.env.AUN_HOME = external;
      if (source === "alias") { await symlink(external, join(root, "alias"), process.platform === "win32" ? "junction" : "dir"); config.aun_path = join(root, "alias"); }
      await activate(config);
      assert.ok(paths.every(path => path === target), JSON.stringify(paths));
      assert.equal(loaded.length, 0); assert.equal(connects.length, 0);
      assert.deepEqual(await plugin.aunManagement.list(), { aids: [], bindings: {} });
      assert.deepEqual(await plugin.identity.list(), { evolcore: [], muAgentBridge: [], localMuAgentBridge: [] });
      const response: any = { setHeader() {}, end(body: string) { this.body = body; } };
      await routes.get("/api/plugins/aun/settings")((async function* () { yield JSON.stringify({ allow_from: "", aun_path: external }); })(), response);
      assert.equal(response.statusCode, 400);
      const created = await plugin.identity.create(fresh, "owner.agentid.cn");
      assert.equal(created.connection, "ready");
      assert.equal(await readFile(join(target, "AIDs", fresh, "aun.db"), "utf8"), "测试身份");
      assert.equal(existsSync(join(external, "AIDs", fresh)), false);
      const saved = JSON.parse(await readFile(join(state, "config.json"), "utf8"));
      assert.equal(saved.aun_path, target); assert.deepEqual(saved.created_aids, [fresh]);
      await plugin.deactivate("reload"); await activate(saved);
      assert.ok(!loaded.includes(old)); assert.ok(!connects.includes(old));
      assert.equal(await readFile(join(external, "sentinel"), "utf8"), "外部目录不变");
      assert.ok(paths.every(path => path === target));
    } finally {
      await plugin.deactivate("stop");
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("独立身份暂时未被 SDK 列出时保留其创建记录及关联", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-home-preserve-")), aid = "local.agentid.cn";
  const dataDir = join(root, "state"), home = join(root, "aun");
  await mkdir(dataDir); await mkdir(join(home, "AIDs", aid), { recursive: true });
  await writeFile(join(home, "AIDs", aid, "aun.db"), "不可加载的测试身份占位");
  const sdk = { AIDStore: class {
    list() { return { ok: true, data: { identities: [] } }; }
    load() { return { ok: false, error: { message: "证书暂不可用" } }; }
    close() {}
  } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir, config: { aun_path: home, aid, created_aids: [aid], bindings: { [aid]: "workbuddy" } }, logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
    assert.deepEqual((await plugin.health()).details?.bindings, { [aid]: "workbuddy" });
    assert.equal((plugin as any).isBridgeAid(aid), true);
    assert.equal(await readFile(join(home, "AIDs", aid, "aun.db"), "utf8"), "不可加载的测试身份占位");
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

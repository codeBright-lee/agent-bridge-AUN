import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { migrateLegacyAunHome } from "../src-ts/plugins/aun/identity-paths";

test("旧外部 AUN 库只迁移创建账本中的 AID 子目录", async () => {
  const migrate = (await import("../src-ts/plugins/aun/identity-paths") as any).migrateOwnedAunIdentities;
  assert.equal(typeof migrate, "function", "应提供按 AID 创建账本迁移的入口");
  const home = await mkdtemp(join(tmpdir(), "aun-owned-migrate-"));
  const source = join(home, ".evolcore"), target = join(home, ".agent-bridge", "aun");
  const owned = "owned.agentid.cn", external = "external.agentid.cn";
  try {
    await mkdir(join(source, "AIDs", owned, "private"), { recursive: true });
    await mkdir(join(source, "AIDs", external), { recursive: true });
    await writeFile(join(source, "AIDs", owned, "aun.db"), "身份数据库");
    await writeFile(join(source, "AIDs", owned, "aun.db-wal"), "未检查点日志");
    await writeFile(join(source, "AIDs", owned, "private", "key.json"), "身份密钥材料");
    await writeFile(join(source, "AIDs", external, "aun.db"), "外部身份");
    await writeFile(join(source, ".device_id"), "共享设备标识");
    const moved = await migrate(source, target, [owned]);
    assert.deepEqual(moved, [owned]);
    assert.equal(await readFile(join(target, "AIDs", owned, "aun.db-wal"), "utf8"), "未检查点日志");
    assert.equal(await readFile(join(target, "AIDs", owned, "private", "key.json"), "utf8"), "身份密钥材料");
    assert.equal(existsSync(join(source, "AIDs", owned)), false);
    assert.equal(await readFile(join(source, "AIDs", external, "aun.db"), "utf8"), "外部身份");
    assert.equal(await readFile(join(source, ".device_id"), "utf8"), "共享设备标识");
    assert.equal(existsSync(join(target, ".device_id")), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("旧外部 AUN 库发现任一目标冲突时保留全部源身份", async () => {
  const migrate = (await import("../src-ts/plugins/aun/identity-paths") as any).migrateOwnedAunIdentities;
  const home = await mkdtemp(join(tmpdir(), "aun-owned-conflict-"));
  const source = join(home, ".evolcore"), target = join(home, ".agent-bridge", "aun");
  const first = "first.agentid.cn", conflict = "conflict.agentid.cn";
  try {
    for (const aid of [first, conflict]) {
      await mkdir(join(source, "AIDs", aid), { recursive: true });
      await writeFile(join(source, "AIDs", aid, "aun.db"), `源身份 ${aid}`);
    }
    await mkdir(join(target, "AIDs", conflict), { recursive: true });
    await writeFile(join(target, "AIDs", conflict, "aun.db"), "已有目标身份");

    await assert.rejects(migrate(source, target, [first, conflict]), /冲突/);
    assert.equal(await readFile(join(source, "AIDs", first, "aun.db"), "utf8"), `源身份 ${first}`);
    assert.equal(await readFile(join(source, "AIDs", conflict, "aun.db"), "utf8"), `源身份 ${conflict}`);
    assert.equal(await readFile(join(target, "AIDs", conflict, "aun.db"), "utf8"), "已有目标身份");
    assert.equal(existsSync(join(target, "AIDs", first)), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("旧外部 AUN 库遇到悬空目标链接时不覆盖源身份", async () => {
  const migrate = (await import("../src-ts/plugins/aun/identity-paths") as any).migrateOwnedAunIdentities;
  const home = await mkdtemp(join(tmpdir(), "aun-owned-dangling-link-"));
  const source = join(home, ".evolcore"), target = join(home, ".agent-bridge", "aun");
  const aid = "linked.agentid.cn";
  try {
    await mkdir(join(source, "AIDs", aid), { recursive: true });
    await writeFile(join(source, "AIDs", aid, "aun.db"), "源身份");
    await mkdir(join(target, "AIDs"), { recursive: true });
    await symlink(join(home, "missing-target"), join(target, "AIDs", aid));

    await assert.rejects(migrate(source, target, [aid]));
    assert.equal(await readFile(join(source, "AIDs", aid, "aun.db"), "utf8"), "源身份");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("旧外部身份库已不存在时不创建新身份目录并允许升级继续", async () => {
  const migrate = (await import("../src-ts/plugins/aun/identity-paths") as any).migrateOwnedAunIdentities;
  const home = await mkdtemp(join(tmpdir(), "aun-missing-source-"));
  const source = join(home, ".evolcore"), target = join(home, ".agent-bridge", "aun");
  try {
    assert.deepEqual(await migrate(source, target, ["owned.agentid.cn"]), []);
    assert.equal(existsSync(target), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("AUN 首次启动自动迁移配置与旧版账本记录的身份并恢复绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owned-activate-"));
  const previous = Object.fromEntries(["HOME", "USERPROFILE", "AUN_HOME", "EVOLCORE_HOME"].map(key => [key, process.env[key]]));
  const source = join(root, ".evolcore"), target = join(root, ".agent-bridge", "aun");
  const state = join(root, ".agent-bridge", "state", "aun");
  const unused = join(root, "agent-bridge", "aun", "AIDs", "unused.agentid.cn");
  const owned = "owned.agentid.cn", legacyOwned = "legacy-owned.agentid.cn", external = "external.agentid.cn";
  const loaded: string[] = [], connected: string[] = [], routes = new Map<string, any>();
  const sdk = { AIDStore: class {
    constructor(readonly options: any) {}
    list() { return { ok: true, data: { identities: [owned, legacyOwned].filter(aid => existsSync(join(this.options.aunPath, "AIDs", aid, "aun.db"))).map(aid => ({ aid })) } }; }
    load(aid: string) { loaded.push(aid); return { ok: true, data: { aid } }; }
    close() {}
  }, AUNClient: class {
    constructor(readonly aid: string) {}
    on() { return { unsubscribe() {} }; }
    async connect() { connected.push(this.aid); }
    async close() {}
  } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    for (const aid of [owned, legacyOwned, external]) {
      await mkdir(join(source, "AIDs", aid), { recursive: true });
      await writeFile(join(source, "AIDs", aid, "aun.db"), aid);
    }
    await writeFile(join(source, "keep-shared"), "外部共享数据");
    await mkdir(unused, { recursive: true });
    await writeFile(join(unused, "aun.db"), "未选中的旧默认身份");
    await mkdir(state, { recursive: true });
    await writeFile(join(root, ".agent-bridge", "state", "created-aids.json"), JSON.stringify([legacyOwned]));
    process.env.HOME = process.env.USERPROFILE = root;
    delete process.env.AUN_HOME; process.env.EVOLCORE_HOME = source;
    await plugin.activate({ dataDir: state, config: {
      aun_path: source, aid: owned, created_aids: [owned], identities: [owned, legacyOwned, external],
      bindings: { [owned]: "workbuddy", [legacyOwned]: "qwenwork", [external]: "workbuddy" },
      owner_watch_aids: [owned, legacyOwned, external],
    }, logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register(route: any) { routes.set(route.path, route.handler); }, unregister() {} } });
    assert.deepEqual([...new Set(loaded)].sort(), [legacyOwned, owned].sort());
    assert.deepEqual([...new Set(connected)].sort(), [legacyOwned, owned].sort());
    assert.equal(existsSync(join(source, "AIDs", owned)), false);
    assert.equal(existsSync(join(source, "AIDs", legacyOwned)), false);
    assert.equal(await readFile(join(source, "AIDs", external, "aun.db"), "utf8"), external);
    assert.equal(await readFile(join(source, "keep-shared"), "utf8"), "外部共享数据");
    assert.equal(await readFile(join(target, "AIDs", owned, "aun.db"), "utf8"), owned);
    assert.deepEqual((await plugin.health()).details?.bindings, { [owned]: "workbuddy", [legacyOwned]: "qwenwork" });
    assert.deepEqual(((await plugin.health()).details as any)?.ownerWatchAids.sort(), [legacyOwned, owned].sort());
    const saved = JSON.parse(await readFile(join(state, "config.json"), "utf8"));
    assert.equal(saved.aun_path, target);
    assert.deepEqual(saved.created_aids.sort(), [legacyOwned, owned].sort());
    assert.equal(await readFile(join(unused, "aun.db"), "utf8"), "未选中的旧默认身份");
    assert.equal(existsSync(join(target, "AIDs", "unused.agentid.cn")), false);
  } finally {
    await plugin.deactivate("stop");
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test("aba migrate 按配置迁移创建账本中的身份并跳过未选中的旧默认库", async () => {
  const home = await mkdtemp(join(tmpdir(), "aun-cli-migrate-"));
  const source = join(home, ".evolcore"), target = join(home, ".agent-bridge", "aun");
  const state = join(home, ".agent-bridge", "state"), aid = "owned.agentid.cn";
  const unused = join(home, "agent-bridge", "aun", "AIDs", "unused.agentid.cn");
  try {
    await mkdir(join(source, "AIDs", aid), { recursive: true });
    await writeFile(join(source, "AIDs", aid, "aun.db"), "本工程身份");
    await writeFile(join(source, "keep-shared"), "共享文件");
    await mkdir(unused, { recursive: true }); await writeFile(join(unused, "aun.db"), "未选中的旧库");
    await mkdir(join(state, "aun"), { recursive: true });
    await writeFile(join(state, "aun", "config.json"), JSON.stringify({ aun_path: source, created_aids: [aid], bindings: { [aid]: "workbuddy" } }));
    await promisify(execFile)(process.execPath, [join(__dirname, "../src-ts/cli.js"), "migrate"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: "", AUN_HOME: "", AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PORT: "0" }, timeout: 20_000,
    });
    assert.equal(await readFile(join(target, "AIDs", aid, "aun.db"), "utf8"), "本工程身份");
    assert.equal(existsSync(join(source, "AIDs", aid)), false);
    assert.equal(await readFile(join(source, "keep-shared"), "utf8"), "共享文件");
    assert.equal(await readFile(join(unused, "aun.db"), "utf8"), "未选中的旧库");
    const saved = JSON.parse(await readFile(join(state, "aun", "config.json"), "utf8"));
    assert.equal(saved.aun_path, target);
    assert.deepEqual(saved.bindings, { [aid]: "workbuddy" });
  } finally { await rm(home, { recursive: true, force: true }); }
});

for (const source of ["default", "config", "environment", "alias"] as const) {
  test(`AUN ${source} 不读取旧身份，新建 AID 只写入独立目录，重载不恢复旧关联`, async () => {
    const root = await mkdtemp(join(tmpdir(), "aun-home-"));
    const previous = Object.fromEntries(["HOME", "USERPROFILE", "AUN_HOME", "EVOLCORE_HOME"].map(key => [key, process.env[key]]));
    const external = join(root, ".evolcore"), target = join(root, ".agent-bridge", "aun"), state = join(root, "state", "aun");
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

test("AUN 将旧默认身份目录迁入 .agent-bridge/aun 并保留身份文件", async () => {
  const home = await mkdtemp(join(tmpdir(), "aun-default-migrate-"));
  const old = join(home, "agent-bridge", "aun"), target = join(home, ".agent-bridge", "aun");
  try {
    const identity = join(old, "AIDs", "keep.agentid.cn");
    await mkdir(identity, { recursive: true }); await writeFile(join(identity, "aun.db"), "身份数据");
    assert.equal(await migrateLegacyAunHome(target, home), true);
    assert.equal(await readFile(join(target, "AIDs", "keep.agentid.cn", "aun.db"), "utf8"), "身份数据");
    assert.equal(existsSync(old), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("AUN 新旧默认目录同时存在时保留两边数据并停止", async () => {
  const home = await mkdtemp(join(tmpdir(), "aun-default-conflict-"));
  const old = join(home, "agent-bridge", "aun"), target = join(home, ".agent-bridge", "aun");
  try {
    await mkdir(old, { recursive: true }); await mkdir(target, { recursive: true });
    await writeFile(join(old, "old.txt"), "旧身份"); await writeFile(join(target, "new.txt"), "新身份");
    await assert.rejects(migrateLegacyAunHome(target, home), /同时存在/);
    assert.equal(await readFile(join(old, "old.txt"), "utf8"), "旧身份");
    assert.equal(await readFile(join(target, "new.txt"), "utf8"), "新身份");
  } finally { await rm(home, { recursive: true, force: true }); }
});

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

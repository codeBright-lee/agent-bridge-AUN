import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { migrateLegacyUserConfig as migrateInstallerUserConfig } from "../installer/node/common";
import { migrateLegacyStateDirectory, migrateLegacyUserConfig, resolveStateDirectory } from "../src-ts/default-data-paths";

test("迁移时隔离目录仍在用则保留旧状态根目录，不搬走仍在用的父目录", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-migrate-active-profile-"));
  const old = join(home, ".agent-bridge/agent-bridge/state"), profile = join(old, "doubao/desktop-profile");
  const preload = join(home, "hold-profile.cjs");
  try {
    await mkdir(profile, { recursive: true }); await writeFile(join(profile, "marker"), "在用");
    await writeFile(preload, `require(${JSON.stringify(join(__dirname, "../src-ts/legacy-desktop-data.js"))}).cleanupLegacyDesktopData=async()=>({removed:[],deferred:[${JSON.stringify(profile)}]});`);
    await assert.rejects(promisify(execFile)(process.execPath, ["--require", preload, join(__dirname, "../src-ts/cli.js"), "migrate"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: "", AUN_HOME: "", AGENT_BRIDGE_STATE_DIR: "" }, timeout: 20_000,
    }), /未完成/);
    assert.equal(await readFile(join(profile, "marker"), "utf8"), "在用");
    assert.equal(existsSync(join(home, ".agent-bridge/state")), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("桌面目录占用仅暂缓状态目录迁移，独立 AUN 身份继续迁移", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-migrate-independent-"));
  const old = join(home, ".agent-bridge/agent-bridge/state"), profile = join(old, "chatgpt/desktop-profile");
  const aid = "owned.agentid.cn", source = join(home, "agent-bridge/aun"), target = join(home, ".agent-bridge/aun");
  const preload = join(home, "occupied.cjs");
  try {
    await mkdir(profile, { recursive: true }); await writeFile(join(profile, "marker"), "仍在使用");
    await mkdir(join(old, "aun")); await writeFile(join(old, "aun/config.json"), JSON.stringify({ aun_path: source, created_aids: [aid], bindings: { [aid]: "doubao" } }));
    await mkdir(join(source, "AIDs", aid), { recursive: true }); await writeFile(join(source, "AIDs", aid, "identity"), "保留身份");
    await writeFile(preload, `require(${JSON.stringify(join(__dirname, "../src-ts/legacy-desktop-data.js"))}).cleanupLegacyDesktopData=async()=>({removed:[],deferred:[${JSON.stringify(profile)}]});`);
    await assert.rejects(promisify(execFile)(process.execPath, ["--require", preload, join(__dirname, "../src-ts/cli.js"), "migrate"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: "", AUN_HOME: "", AGENT_BRIDGE_STATE_DIR: "" }, timeout: 20_000,
    }), (error: any) => error.code === 2 && /暂缓/.test(error.stderr));
    assert.equal(await readFile(join(profile, "marker"), "utf8"), "仍在使用");
    assert.equal(await readFile(join(target, "AIDs", aid, "identity"), "utf8"), "保留身份");
    assert.equal(existsSync(source), false);
    const config = JSON.parse(await readFile(join(old, "aun/config.json"), "utf8"));
    assert.equal(config.aun_path, target); assert.deepEqual(config.bindings, { [aid]: "doubao" });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("后台默认目录统一到用户目录下的 .agent-bridge/state，保留显式覆盖", () => {
  const home = join(tmpdir(), "aba-path-home");
  assert.equal(resolveStateDirectory({}, home), join(home, ".agent-bridge", "state"));
  assert.equal(resolveStateDirectory({ AGENT_BRIDGE_STATE_DIR: "custom-state" }, home), join(process.cwd(), "custom-state"));
});

test("首次启动将旧后台状态整体迁到新目录并保留文件", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-state-migrate-"));
  const old = join(home, ".agent-bridge", "agent-bridge", "state");
  const target = join(home, ".agent-bridge", "state");
  try {
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "aun-config.json"), "保留原配置");
    assert.equal(await migrateLegacyStateDirectory({}, home), target);
    assert.equal(await readFile(join(target, "aun-config.json"), "utf8"), "保留原配置");
    assert.equal(existsSync(old), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

for (const code of ["EPERM", "EBUSY"]) test(`旧状态目录暂不可移动时沿用旧目录，下次启动自动重试（${code}）`, async t => {
  const home = await mkdtemp(join(tmpdir(), "aba-state-busy-"));
  const old = join(home, ".agent-bridge", "agent-bridge", "state"), target = join(home, ".agent-bridge", "state");
  const fs = require("node:fs/promises") as typeof import("node:fs/promises");
  const original = fs.rename;
  const mocked = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (from === old) throw Object.assign(new Error("桌面正在使用旧目录"), { code });
    return original(from, to);
  });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  try {
    await mkdir(old, { recursive: true }); await writeFile(join(old, "config.json"), "保留配置");
    assert.equal(await migrateLegacyStateDirectory({}, home), old);
    assert.equal(resolveStateDirectory({}, home), old);
    assert.equal(existsSync(target), false);
    assert.match(warnings[0], /下次启动自动重试/);
    mocked.mock.restore();
    assert.equal(await migrateLegacyStateDirectory({}, home), target);
    assert.equal(await readFile(join(target, "config.json"), "utf8"), "保留配置");
    assert.equal(existsSync(old), false);
  } finally { mocked.mock.restore(); await rm(home, { recursive: true, force: true }); }
});

test("跨盘复制后旧目录删除失败时停止迁移，保留完整两份数据并阻止下次误选", async t => {
  const home = await mkdtemp(join(tmpdir(), "aba-state-copy-busy-"));
  const old = join(home, ".agent-bridge", "agent-bridge", "state"), target = join(home, ".agent-bridge", "state");
  const fs = require("node:fs/promises") as typeof import("node:fs/promises");
  const originalRename = fs.rename, originalRm = fs.rm;
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (from === old) throw Object.assign(new Error("跨盘"), { code: "EXDEV" });
    return originalRename(from, to);
  });
  const mockedRm = t.mock.method(fs, "rm", async (path: string, options: Parameters<typeof fs.rm>[1]) => {
    if (path === old) throw Object.assign(new Error("旧目录占用"), { code: "EPERM" });
    return originalRm(path, options);
  });
  try {
    await mkdir(old, { recursive: true }); await writeFile(join(old, "config.json"), "保留配置");
    await assert.rejects(migrateLegacyStateDirectory({}, home), /旧目录占用/);
    assert.equal(await readFile(join(old, "config.json"), "utf8"), "保留配置");
    assert.equal(await readFile(join(target, "config.json"), "utf8"), "保留配置");
    await assert.rejects(migrateLegacyStateDirectory({}, home), /同时存在/);
  } finally { mockedRm.mock.restore(); await rm(home, { recursive: true, force: true }); }
});

test("跨盘复制失败后删除临时副本，旧状态路径保持唯一", async t => {
  const home = await mkdtemp(join(tmpdir(), "aba-state-copy-failure-"));
  const old = join(home, ".agent-bridge", "agent-bridge", "state"), target = join(home, ".agent-bridge", "state");
  const fs = require("node:fs/promises") as typeof import("node:fs/promises");
  const originalRename = fs.rename, originalCp = fs.cp;
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (from === old) throw Object.assign(new Error("跨盘"), { code: "EXDEV" });
    return originalRename(from, to);
  });
  t.mock.method(fs, "cp", async (from: string, to: string, options: Parameters<typeof fs.cp>[2]) => {
    await originalCp(from, to, options); throw new Error("复制后验证失败");
  });
  try {
    await mkdir(old, { recursive: true }); await writeFile(join(old, "config.json"), "保留配置");
    await assert.rejects(migrateLegacyStateDirectory({}, home), /复制后验证失败/);
    assert.equal(await readFile(join(old, "config.json"), "utf8"), "保留配置");
    assert.equal(existsSync(target), false);
    assert.deepEqual(await (fs.readdir(join(home, ".agent-bridge"))), ["agent-bridge"]);
    assert.equal(resolveStateDirectory({}, home), old);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("新旧后台状态同时存在时停止迁移且两份数据都保留", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-state-conflict-"));
  const old = join(home, ".agent-bridge", "agent-bridge", "state");
  const target = join(home, ".agent-bridge", "state");
  try {
    await mkdir(old, { recursive: true }); await mkdir(target, { recursive: true });
    await writeFile(join(old, "legacy.txt"), "旧数据"); await writeFile(join(target, "current.txt"), "新数据");
    await assert.rejects(migrateLegacyStateDirectory({}, home), /同时存在/);
    assert.equal(await readFile(join(old, "legacy.txt"), "utf8"), "旧数据");
    assert.equal(await readFile(join(target, "current.txt"), "utf8"), "新数据");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("旧 .mab 配置搬进 .agent-bridge，冲突文件保存在迁移冲突目录", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-config-migrate-"));
  const old = join(home, ".mab"), target = join(home, ".agent-bridge");
  try {
    await mkdir(old, { recursive: true }); await mkdir(target, { recursive: true });
    await writeFile(join(old, "token.txt"), "旧令牌");
    await writeFile(join(old, "paths.json"), "旧路径");
    await writeFile(join(target, "paths.json"), "新路径");
    await migrateLegacyUserConfig(home);
    assert.equal(await readFile(join(target, "token.txt"), "utf8"), "旧令牌");
    assert.equal(await readFile(join(target, "paths.json"), "utf8"), "新路径");
    assert.equal(await readFile(join(target, "migration-conflicts", "legacy-mab", "paths.json"), "utf8"), "旧路径");
    assert.equal(existsSync(old), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

for (const [name, migrate] of [["后台", migrateLegacyUserConfig], ["安装器", migrateInstallerUserConfig]] as const) {
  test(`${name}删除旧目录失败时报告失败，保留已迁移数据并支持重试`, async t => {
    const home = await mkdtemp(join(tmpdir(), "aba-cleanup-failure-"));
    const old = join(home, ".mab"), target = join(home, ".agent-bridge");
    const fs = require("node:fs/promises") as typeof import("node:fs/promises");
    const original = fs.rmdir;
    const mocked = t.mock.method(fs, "rmdir", async (path: string, ...args: unknown[]) => {
      if (path === old) throw Object.assign(new Error("旧目录被占用"), { code: "EBUSY" });
      return (original as Function)(path, ...args);
    });
    try {
      await mkdir(old); await writeFile(join(old, "token.txt"), "保留配置");
      await assert.rejects(migrate(home), /旧目录被占用/);
      assert.equal(existsSync(old), true);
      assert.equal(await readFile(join(target, "token.txt"), "utf8"), "保留配置");
      mocked.mock.restore();
      await migrate(home);
      assert.equal(existsSync(old), false);
    } finally { mocked.mock.restore(); await rm(home, { recursive: true, force: true }); }
  });
}

test("后台仅检查升级时不搬迁或删除正在使用的旧目录", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-update-only-"));
  const old = join(home, ".agent-bridge", "agent-bridge", "state"), lock = join(home, ".agent-bridge", "core-update.lock"), config = join(home, ".mab");
  try {
    await mkdir(old, { recursive: true }); await mkdir(lock, { recursive: true }); await mkdir(config);
    await writeFile(join(lock, String(process.pid)), "");
    await writeFile(join(config, "token.txt"), "旧配置");
    await assert.rejects(promisify(execFile)(process.execPath, [join(__dirname, "../src-ts/cli.js"), "start"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: "", AUN_HOME: "", AGENT_BRIDGE_STATE_DIR: "", AGENT_BRIDGE_CORE_UPDATE_ONLY: "1" }, timeout: 20_000,
    }), /已有核心升级检查/);
    assert.equal(await readFile(join(config, "token.txt"), "utf8"), "旧配置");
    assert.equal(existsSync(old), true);
    assert.equal(existsSync(join(home, ".agent-bridge", "state")), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("显式迁移因状态目录被占用暂缓时返回等待码，不报告完成", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-migrate-command-busy-"));
  const old = join(home, ".agent-bridge", "agent-bridge", "state"), preload = join(home, "busy.cjs");
  try {
    await mkdir(old, { recursive: true }); await writeFile(join(old, "config.json"), "保留配置");
    await writeFile(preload, `const fs=require('node:fs/promises'),original=fs.rename;fs.rename=async(from,to)=>{if(from===${JSON.stringify(old)})throw Object.assign(new Error('旧目录占用'),{code:'EBUSY'});return original(from,to);};`);
    await assert.rejects(promisify(execFile)(process.execPath, ["--require", preload, join(__dirname, "../src-ts/cli.js"), "migrate"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: "", AUN_HOME: "", AGENT_BRIDGE_STATE_DIR: "", AGENT_BRIDGE_PORT: "0" }, timeout: 20_000,
    }), (error: any) => error.code === 2 && /迁移暂缓/.test(error.stderr) && !/旧目录迁移完成/.test(error.stdout));
    assert.equal(await readFile(join(old, "config.json"), "utf8"), "保留配置");
  } finally { await rm(home, { recursive: true, force: true }); }
});

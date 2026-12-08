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
  const old = join(home, ".agent-bridge", "agent-bridge", "state"), config = join(home, ".mab");
  try {
    await mkdir(join(old, "core-update.lock"), { recursive: true }); await mkdir(config);
    await writeFile(join(old, "core-update.lock", String(process.pid)), "");
    await writeFile(join(config, "token.txt"), "旧配置");
    await assert.rejects(promisify(execFile)(process.execPath, [join(__dirname, "../src-ts/cli.js"), "start"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: "", AUN_HOME: "", AGENT_BRIDGE_STATE_DIR: "", AGENT_BRIDGE_CORE_UPDATE_ONLY: "1" }, timeout: 20_000,
    }), /已有核心升级检查/);
    assert.equal(await readFile(join(config, "token.txt"), "utf8"), "旧配置");
    assert.equal(existsSync(old), true);
    assert.equal(existsSync(join(home, ".agent-bridge", "state")), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

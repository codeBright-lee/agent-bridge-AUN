import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanupLegacyDesktopData } from "../src-ts/legacy-desktop-data";

test("清理已停用的桌面副本，保留身份、会话和正式资料，重复执行不产生备份", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-desktop-cleanup-"));
  const state = join(home, ".agent-bridge", "state");
  const oldPaths = ["doubao/desktop-profile", "doubao/desktop-profile.before-login-copy-20261207-abcd", "workbuddy/desktop", "workbuddy/workbuddy-desktop-profile", "chatgpt/desktop-profile", "workbuddy-desktop"];
  try {
    for (const path of oldPaths) { await mkdir(join(state, path), { recursive: true }); await writeFile(join(state, path, "旧副本"), "废弃缓存"); }
    for (const path of ["doubao/sessions.json", "doubao/desktop-cdp.json", "aun/config.json"]) {
      await mkdir(join(state, path, ".."), { recursive: true }); await writeFile(join(state, path), "保留状态");
    }
    const result = await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [] });
    assert.equal(result.removed.length, oldPaths.length);
    for (const path of oldPaths) assert.equal(existsSync(join(state, path)), false);
    assert.equal(await readFile(join(state, "doubao/sessions.json"), "utf8"), "保留状态");
    assert.equal(await readFile(join(state, "doubao/desktop-cdp.json"), "utf8"), "保留状态");
    assert.equal(await readFile(join(state, "aun/config.json"), "utf8"), "保留状态");
    assert.deepEqual((await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [] })).removed, []);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("仍被进程使用或无法检查进程时不删除目录，停用后重试清理", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-desktop-busy-"));
  const state = join(home, ".agent-bridge", "state"), old = join(state, "doubao/desktop-profile");
  try {
    await mkdir(old, { recursive: true }); await writeFile(join(old, "marker"), "仍在用");
    const busy = await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [`app --user-data-dir="${old}"`] });
    assert.deepEqual(busy.deferred, [old]);
    await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => { throw new Error("无法查询进程"); } });
    assert.equal(await readFile(join(old, "marker"), "utf8"), "仍在用");
    await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [] });
    assert.equal(existsSync(old), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("千问先持久化正式安装路径再删除旧程序，找不到正式安装则保留", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-qwen-cleanup-"));
  const root = join(home, ".agent-bridge"), state = join(root, "state"), old = join(root, "qwen-original-20261123");
  const executable = join(home, "正式安装", "QwenWorkCN.exe");
  try {
    await mkdir(old, { recursive: true }); await writeFile(join(old, "QwenWorkCN.exe"), "旧程序");
    await mkdir(join(state, "qwenwork"), { recursive: true });
    await writeFile(join(state, "qwenwork/config.json"), JSON.stringify({ executablePath: join(old, "QwenWorkCN.exe"), aid: "保留身份" }));
    await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [], findQwen: async () => undefined });
    assert.equal(existsSync(old), true);
    await mkdir(join(executable, ".."), { recursive: true }); await writeFile(executable, "正式程序");
    await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [], findQwen: async () => executable });
    assert.equal(existsSync(old), false);
    assert.deepEqual(JSON.parse(await readFile(join(state, "qwenwork/config.json"), "utf8")), { executablePath: executable, aid: "保留身份" });
    assert.equal(await readFile(executable, "utf8"), "正式程序");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("旧目录或其父目录为链接时不清理外部资料", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-desktop-link-"));
  const state = join(home, ".agent-bridge/state"), external = join(home, "正式资料");
  try {
    await mkdir(join(external, "desktop-profile"), { recursive: true });
    await writeFile(join(external, "desktop-profile/marker"), "保留");
    await mkdir(state, { recursive: true }); await symlink(external, join(state, "doubao"), "junction");
    await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [] });
    assert.equal(await readFile(join(external, "desktop-profile/marker"), "utf8"), "保留");
    await rm(join(external, "desktop-profile"), { recursive: true });
    await mkdir(join(external, "desktop-profile.before-login-copy-20261207-abcd"));
    const linked = await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [] });
    assert.ok(linked.deferred.includes(join(state, "doubao")));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("健康客户端遗留的损坏运行时副本也清理，正常运行环境和登录不动", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-runtime-cleanup-"));
  const root = join(home, "AppData/Local/Doubao/User Data"), state = join(home, ".agent-bridge/state");
  try {
    await mkdir(join(root, "sandbox_runtime.bad-1793601142401"), { recursive: true });
    await mkdir(join(root, "sandbox_runtime"));
    await writeFile(join(root, "sandbox_runtime", "marker"), "正常容器");
    await writeFile(join(root, "Local State"), "登录");
    await cleanupLegacyDesktopData(state, { home, readProcessPaths: async () => [] });
    assert.equal(existsSync(join(root, "sandbox_runtime.bad-1793601142401")), false);
    assert.equal(await readFile(join(root, "sandbox_runtime", "marker"), "utf8"), "正常容器");
    assert.equal(await readFile(join(root, "Local State"), "utf8"), "登录");
  } finally { await rm(home, { recursive: true, force: true }); }
});

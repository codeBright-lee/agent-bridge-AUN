import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compareVersions, VersionManager } from "../src-ts/version-manager";

test("版本比较和 npm 查询状态", async () => {
  assert.equal(compareVersions("1.2.0", "1.1.9"), 1);
  assert.equal(compareVersions("1.0.0-beta", "1.0.0"), -1);
  assert.throws(() => compareVersions("x", "1.0.0"), /版本号/);
  const root = await mkdtemp(join(tmpdir(), "mab-version-"));
  try {
    const manager = new VersionManager({ stateDir: root, npm: async () => JSON.stringify({ version: "2.0.0", latest: "2.0.0" }) });
    assert.equal((await manager.checkPackage("demo", "1.0.0")).state, "update-available");
    assert.equal(JSON.parse(await readFile(join(root, "versions.json"), "utf8"))[0].latestVersion, "2.0.0");
    const restored = new VersionManager({ stateDir: root }); await restored.load();
    assert.equal(restored.get("demo")?.state, "update-available");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("npm 查询失败不阻止启动", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-version-"));
  try {
    const manager = new VersionManager({ stateDir: root, npm: async () => { throw new Error("网络失败"); } });
    assert.equal((await manager.checkPackage("demo", "1.0.0")).state, "error");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("npm 包不存在时标记为未发布", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-version-"));
  try {
    const manager = new VersionManager({ stateDir: root, npm: async () => { throw new Error("Command failed: npm.cmd view agent-bridge-pa version dist-tags --json\nnpm error code E404\nnpm error 404 Not Found"); } });
    const status = await manager.checkPackage("agent-bridge-pa", "1.0.1");
    assert.equal(status.state, "unpublished");
    assert.equal(status.error, "npm 包未发布或当前无权访问");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("npm 12 的单元素数组返回正确版本", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-version-"));
  try {
    const manager = new VersionManager({ stateDir: root, npm: async () => JSON.stringify([{ version: "1.0.73", "dist-tags": { latest: "1.0.73" } }]) });
    const status = await manager.checkPackage("mu-agent-bridge", "1.0.66");
    assert.equal(status.state, "update-available");
    assert.equal(status.latestVersion, "1.0.73");
    assert.equal(JSON.parse(await readFile(join(root, "versions.json"), "utf8"))[0].latestVersion, "1.0.73");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("npm 无效返回不产生可升级版本", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-version-"));
  try {
    for (const value of [[], [{ version: "1.0.1" }, { version: "1.0.2" }], [{ version: "invalid" }], null]) {
      const manager = new VersionManager({ stateDir: root, npm: async () => JSON.stringify(value) });
      const status = await manager.checkPackage("demo", "1.0.0");
      assert.equal(status.state, "error");
      assert.equal(status.latestVersion, undefined);
      assert.equal(status.error, "npm 返回的版本号无效");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("更新时间使用最新版本的发布时间并随版本状态持久化", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-version-time-"));
  try {
    const publishedAt = "2026-11-18T03:00:00.000Z";
    const manager = new VersionManager({ stateDir: root, npm: async args => {
      assert.ok(args.includes("time"));
      return JSON.stringify([{ version: "2.0.0", time: { "2.0.0": publishedAt, modified: "2026-11-19T00:00:00.000Z" } }]);
    } });
    assert.equal((await manager.checkPackage("demo", "1.0.0") as any).latestPublishedAt, publishedAt);
    const restored = new VersionManager({ stateDir: root }); await restored.load();
    assert.equal((restored.get("demo") as any).latestPublishedAt, publishedAt);
    for (const time of [undefined, { modified: publishedAt }, { "2.0.0": "未知" }]) {
      const legacy = new VersionManager({ stateDir: root, npm: async () => JSON.stringify({ version: "2.0.0", time }) });
      const status = await legacy.checkPackage("demo", "1.0.0");
      assert.equal(status.state, "update-available");
      assert.equal((status as any).latestPublishedAt, undefined);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

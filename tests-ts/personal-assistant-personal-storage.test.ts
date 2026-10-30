import { test, mock } from "node:test";
import fs = require("node:fs/promises");
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { PersonalStorage } from "../src-ts/plugins/personal-assistant/personal-storage";

const caller = { channel: "aun" as const, peerId: "one.agentid.cn" };
const userRoot = (dir: string, peerId = caller.peerId) => join(dir, "users", createHash("sha256").update("aun\0" + peerId).digest("hex"));
const fixture = async () => mkdtemp(join(tmpdir(), "个人资料测试-"));

test("跨实例串行更新并隔离用户，权限为私有", async () => {
  const dir = await fixture();
  try {
    const a = new PersonalStorage(dir, caller, async () => undefined);
    const b = new PersonalStorage(join(dir, "."), caller, async () => undefined);
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).update("count", current => ({ content: String(Number(current ?? 0) + 1), result: undefined }))));
    assert.equal(await a.read("count"), "20");
    assert.equal(await new PersonalStorage(dir, { ...caller, peerId: "two.agentid.cn" }, async () => undefined).read("count"), undefined);
    if (process.platform !== "win32") {
      assert.equal((await stat(userRoot(dir))).mode & 0o777, 0o700);
      assert.equal((await stat(join(userRoot(dir), "count"))).mode & 0o777, 0o600);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("拒绝路径穿越和符号链接，读取限制按字节检查", async () => {
  const dir = await fixture();
  try {
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    for (const path of ["../escape", "/escape", "a/../escape", "a\\escape", "a//b", "a\0b"]) await assert.rejects(storage.update(path, () => ({ content: "x", result: null })), /路径/);
    await storage.update("ok", () => ({ content: "中文", result: null }));
    await assert.rejects(storage.read("ok", 5), /大小/);
    await symlink(dir, join(userRoot(dir), "escape"), "dir");
    await assert.rejects(storage.read("escape/model-sessions.json"), /符号链接|路径/);
    await assert.rejects(storage.update("escape/x", () => ({ content: "x", result: null })), /符号链接|路径/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("每次访问和发布前重新授权，取消不覆盖旧资料", async () => {
  const dir = await fixture();
  try {
    let allowed = true;
    const storage = new PersonalStorage(dir, caller, async () => { if (!allowed) throw new Error("请求已取消"); });
    await storage.update("memory.json", () => ({ content: "旧资料", result: null }));
    await assert.rejects(storage.update("memory.json", () => { allowed = false; return { content: "新资料", result: null }; }), /取消/);
    assert.equal(await readFile(join(userRoot(dir), "memory.json"), "utf8"), "旧资料");
    await assert.rejects(storage.read("memory.json"), /取消/);
    await assert.rejects(storage.list(""), /取消/);
    assert.deepEqual((await readdir(userRoot(dir))).sort(), ["memory.json"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("排队中的更新重新授权并且失败不阻断后续写入", async () => {
  const dir = await fixture();
  try {
    let calls = 0;
    const denied = new PersonalStorage(dir, caller, async () => { if (++calls >= 2) throw new Error("权限已撤销"); });
    await assert.rejects(denied.update("x", () => ({ content: "不可写", result: null })), /撤销/);
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    await storage.update("x", () => ({ content: "可写", result: null }));
    assert.equal(await storage.read("x"), "可写");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("整目录替换包含引用，失败保留旧目录且读取只见完整版本", async () => {
  const dir = await fixture();
  try {
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    await storage.replaceDirectory("skills/demo", current => { assert.equal(Object.keys(current).length, 0); return { files: { "SKILL.md": "旧技能", "references/a.md": "旧引用" }, result: null }; });
    await assert.rejects(storage.replaceDirectory("skills/demo", () => ({ files: { "../escape": "无效" }, result: null })), /路径/);
    await assert.rejects(storage.replaceDirectory("skills/demo", () => ({ files: { "a": "文件", "a/b": "冲突" }, result: null })), /路径|目录/);
    assert.equal(await storage.read("skills/demo/SKILL.md"), "旧技能");
    const replacement = storage.replaceDirectory("skills/demo", current => ({ files: { "SKILL.md": current["SKILL.md"] + "新", "references/b.md": "新引用" }, result: 42 }));
    const reader = new PersonalStorage(dir, caller, async () => undefined);
    assert.equal(await replacement, 42);
    assert.equal(await reader.read("skills/demo/SKILL.md"), "旧技能新");
    assert.deepEqual(await reader.list("skills/demo/references"), [{ name: "b.md", directory: false }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("暂存落盘和目录发布失败均保留旧数据", async () => {
  const dir = await fixture();
  try {
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    await storage.update("memory.json", () => ({ content: "旧资料", result: null }));
    const realOpen = fs.open;
    const writeFailure = mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]).includes(".personal-")) throw new Error("模拟磁盘写入失败");
      return realOpen(...args);
    });
    await assert.rejects(storage.update("memory.json", () => ({ content: "新资料", result: null })), /磁盘/);
    writeFailure.mock.restore();
    assert.equal(await storage.read("memory.json"), "旧资料");
    await storage.replaceDirectory("skills/demo", () => ({ files: { "SKILL.md": "旧技能" }, result: null }));
    const realRename = fs.rename;
    let reads: Promise<string | undefined> | undefined;
    const publishFailure = mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[0]).endsWith(".tmp") && String(args[1]).endsWith("/skills/demo")) {
        reads = new PersonalStorage(dir, caller, async () => undefined).read("skills/demo/SKILL.md");
        throw new Error("模拟目录发布失败");
      }
      return realRename(...args);
    });
    await assert.rejects(storage.replaceDirectory("skills/demo", () => ({ files: { "SKILL.md": "新技能" }, result: null })), /发布/);
    publishFailure.mock.restore();
    assert.equal(await reads, "旧技能");
    assert.equal(await storage.read("skills/demo/SKILL.md"), "旧技能");
    assert.deepEqual(await readdir(join(userRoot(dir), "skills")), ["demo"]);
  } finally { mock.restoreAll(); await rm(dir, { recursive: true, force: true }); }
});

test("容量只计算个人目录并包含技能上一版，边界拒绝后保留数据", async () => {
  const dir = await fixture();
  try {
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    await storage.update("memory.json", () => ({ content: "旧", result: null }));
    await writeFile(join(dir, "model-sessions.json"), "");
    await truncate(join(dir, "model-sessions.json"), 300 * 1024 * 1024);
    await mkdir(join(userRoot(dir), "skills", "demo", "previous"), { recursive: true });
    const large = join(userRoot(dir), "skills", "demo", "previous", "SKILL.md");
    await writeFile(large, "");
    await truncate(large, 256 * 1024 * 1024 - Buffer.byteLength("旧"));
    await storage.update("memory.json", () => ({ content: "新", result: null }));
    await assert.rejects(storage.update("extra", () => ({ content: "x", result: null })), /容量/);
    assert.equal(await storage.read("memory.json"), "新");
    assert.equal(await storage.read("extra"), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("最多512个用户，已有用户仍可更新", async () => {
  const dir = await fixture();
  try {
    await mkdir(join(dir, "users"));
    for (let i = 0; i < 512; i++) await mkdir(userRoot(dir, String(i)));
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    await assert.rejects(storage.update("x", () => ({ content: "x", result: null })), /用户数量/);
    const existing = new PersonalStorage(dir, { ...caller, peerId: "0" }, async () => undefined);
    await existing.update("x", () => ({ content: "x", result: null }));
    assert.equal(await existing.read("x"), "x");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("多用户扫描按用户计数而非共用10万节点额度", async () => {
  const dir = await fixture();
  try {
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    await storage.update("memory.json", () => ({ content: "旧资料", result: null }));
    const users = join(dir, "users");
    const realLstat = fs.lstat;
    const realReaddir = fs.readdir;
    const directory = { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true } as Awaited<ReturnType<typeof fs.lstat>>;
    const file = { ...directory, size: 0, isFile: () => true, isDirectory: () => false } as Awaited<ReturnType<typeof fs.lstat>>;
    mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
      const path = String(args[0]);
      if (!path.startsWith(users + "/virtual-")) return realLstat(...args);
      return /(?:SKILL\.md|meta\.json|ref-\d\.md)$/.test(path) ? file : directory;
    });
    mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
      const path = String(args[0]);
      if (path === users) {
        const names = [basename(userRoot(dir)), ...Array.from({ length: 84 }, (_, i) => "virtual-" + i)];
        return (args[1] as { withFileTypes?: boolean } | undefined)?.withFileTypes ? names.map(name => ({ name, isDirectory: () => true })) : names;
      }
      if (!path.startsWith(users + "/virtual-")) return realReaddir(...args);
      if (/virtual-\d+$/.test(path)) return ["skills"];
      if (path.endsWith("/skills")) return Array.from({ length: 50 }, (_, i) => "skill-" + i);
      if (path.endsWith("/references")) return Array.from({ length: 8 }, (_, i) => "ref-" + i + ".md");
      if (path.endsWith("/previous")) return ["SKILL.md", "meta.json", "references"];
      return ["SKILL.md", "meta.json", "references", "previous"];
    });
    await storage.update("memory.json", () => ({ content: "新资料", result: null }));
    mock.restoreAll();
    assert.equal(await storage.read("memory.json"), "新资料");
  } finally { mock.restoreAll(); await rm(dir, { recursive: true, force: true }); }
});

test("整目录入口拒绝普通文件和过大的旧技能，失败不改旧文件", async () => {
  const dir = await fixture();
  try {
    const storage = new PersonalStorage(dir, caller, async () => undefined);
    await storage.update("plain", () => ({ content: "旧资料", result: null }));
    await assert.rejects(storage.replaceDirectory("plain", () => ({ files: { "SKILL.md": "技能" }, result: null })), /目录/);
    assert.equal(await storage.read("plain"), "旧资料");
    await mkdir(join(userRoot(dir), "skills", "large"), { recursive: true });
    const large = join(userRoot(dir), "skills", "large", "SKILL.md");
    await writeFile(large, "");
    await truncate(large, 256 * 1024 * 1024 + 1);
    await assert.rejects(storage.replaceDirectory("skills/large", () => ({ files: {}, result: null })), /大小|容量/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("旧目录移走后撤权会回滚而不会发布新技能", async () => {
  const dir = await fixture();
  try {
    let allowed = true;
    const storage = new PersonalStorage(dir, caller, async () => { if (!allowed) throw new Error("请求已取消"); });
    await storage.replaceDirectory("skills/demo", () => ({ files: { "SKILL.md": "旧技能" }, result: null }));
    const realRename = fs.rename;
    const revoke = mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      await realRename(...args);
      if (String(args[1]).endsWith(".old")) allowed = false;
    });
    await assert.rejects(storage.replaceDirectory("skills/demo", () => ({ files: { "SKILL.md": "新技能" }, result: null })), /取消/);
    revoke.mock.restore();
    assert.equal(await readFile(join(userRoot(dir), "skills/demo/SKILL.md"), "utf8"), "旧技能");
  } finally { mock.restoreAll(); await rm(dir, { recursive: true, force: true }); }
});

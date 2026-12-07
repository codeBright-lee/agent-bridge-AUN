import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import fsPromises = require("node:fs/promises");
import childProcess = require("node:child_process");
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDoubaoLoginState } from "../src-ts/plugins/doubao/login-state";

test("豆包快照未包含 Cookies 时拒绝提交并清理临时副本", async t => {
  const root = await mkdtemp(join(tmpdir(), "doubao-login-incomplete-"));
  const source = join(root, "source"), target = join(root, "profile");
  await mkdir(join(source, "Default", "Network"), { recursive: true });
  await writeFile(join(source, "Local State"), "key");
  await writeFile(join(source, "Default", "Network", "Cookies"), "cookie");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.mock.method(fsPromises, "cp", async () => { throw Object.assign(new Error("占用"), { code: "EBUSY" }); });
  t.mock.method(childProcess, "execFile", (_file: string, args: string[], _options: unknown, callback: (error: Error | null) => void) => {
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    const spec = JSON.parse(Buffer.from(/FromBase64String\('([^']+)'\)/.exec(script)![1], "base64").toString());
    mkdirSync(spec.target, { recursive: true });
    writeFileSync(join(spec.target, "Local State"), "key");
    callback(null); return {} as any;
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await assert.rejects(ensureDoubaoLoginState(target, source), /复制不完整.*Cookies/);
    assert.deepEqual(await readdir(root), ["source"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});

test("豆包迁移目录切换失败恢复原目录和用户文件", async t => {
  const root = await mkdtemp(join(tmpdir(), "doubao-login-rollback-"));
  const source = join(root, "source"), target = join(root, "profile");
  await mkdir(source); await mkdir(target);
  await writeFile(join(source, "Local State"), "key");
  await writeFile(join(target, "用户文件"), "保留");
  const originalRename = fsPromises.rename;
  t.mock.method(fsPromises, "rename", async (...args: Parameters<typeof fsPromises.rename>) => {
    if (String(args[0]).includes(".mab-copy-") && !String(args[0]).endsWith(".previous")) throw new Error("切换失败");
    return originalRename(...args);
  });
  try {
    await assert.rejects(ensureDoubaoLoginState(target, source), /切换失败/);
    assert.equal(await readFile(join(target, "用户文件"), "utf8"), "保留");
    await assert.rejects(readFile(join(target, "Local State")), { code: "ENOENT" });
    assert.deepEqual((await readdir(root)).sort(), ["profile", "source"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包复制进程超时后由宿主清理本次快照", async t => {
  const root = await mkdtemp(join(tmpdir(), "doubao-login-snapshot-timeout-"));
  const source = join(root, "source"), target = join(root, "profile");
  await mkdir(source); await writeFile(join(source, "Local State"), "key");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const shadowId = "{DDB0D601-9E16-435C-AF14-C0EFA1A14974}";
  let commands = 0;
  t.mock.method(fsPromises, "cp", async () => { throw Object.assign(new Error("占用"), { code: "EBUSY" }); });
  t.mock.method(childProcess, "execFile", (_file: string, args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    commands++;
    if (commands === 1) {
      const spec = JSON.parse(Buffer.from(/FromBase64String\('([^']+)'\)/.exec(script)![1], "base64").toString());
      writeFileSync(spec.snapshotRecord ?? `${spec.target}.shadow-id`, shadowId);
      callback(Object.assign(new Error("复制进程超时"), { killed: true }), "", "");
    } else {
      assert.ok(script.includes(shadowId));
      assert.match(script, /Remove-CimInstance/);
      callback(null, "", "");
    }
    return {} as any;
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await assert.rejects(ensureDoubaoLoginState(target, source), /复制进程超时/);
    assert.equal(commands, 2);
    assert.deepEqual(await readdir(root), ["source"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});

test("豆包迁移保留旧目录内名为 LOG 的用户文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-login-preserve-files-"));
  const source = join(root, "source"), target = join(root, "profile");
  await mkdir(source); await mkdir(join(target, "用户目录"), { recursive: true });
  await writeFile(join(source, "Local State"), "key");
  await writeFile(join(target, "LOG"), "用户文件");
  await writeFile(join(target, "用户目录", "LOCK"), "子目录文件");
  try {
    await ensureDoubaoLoginState(target, source);
    assert.equal(await readFile(join(target, "LOG"), "utf8"), "用户文件");
    assert.equal(await readFile(join(target, "用户目录", "LOCK"), "utf8"), "子目录文件");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包快照在不兼容的 PowerShell 模块排在前面时仍可校验", { skip: process.platform !== "win32" || process.env.MAB_TEST_DOUBAO_VSS !== "1" ? "需要 Windows 管理员显式启用 VSS 真机回归" : false }, async t => {
  const root = await mkdtemp(join(tmpdir(), "doubao-login-modules-"));
  const source = join(root, "source"), target = join(root, "profile"), modules = join(root, "modules");
  const utility = join(modules, "Microsoft.PowerShell.Utility");
  const previousModules = process.env.PSModulePath;
  await mkdir(join(source, "Default", "Network"), { recursive: true });
  await mkdir(utility, { recursive: true });
  await writeFile(join(source, "Local State"), "密钥测试数据");
  await writeFile(join(source, "Default", "Network", "Cookies"), "Cookie 测试数据");
  await writeFile(join(utility, "Microsoft.PowerShell.Utility.psd1"), "@{ ModuleVersion='7.0'; PowerShellVersion='3.0'; CompatiblePSEditions=@('Core'); RootModule='incompatible.psm1'; FunctionsToExport=@(); CmdletsToExport=@('Get-FileHash','ConvertFrom-Json') }");
  await writeFile(join(utility, "incompatible.psm1"), "");
  process.env.PSModulePath = `${modules};${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`;
  t.mock.method(fsPromises, "cp", async () => { throw Object.assign(new Error("模拟共享锁"), { code: "EBUSY" }); });
  try {
    await ensureDoubaoLoginState(target, source);
    assert.equal(await readFile(join(target, "Local State"), "utf8"), "密钥测试数据");
    assert.equal(await readFile(join(target, "Default", "Network", "Cookies"), "utf8"), "Cookie 测试数据");
  } finally {
    if (previousModules === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = previousModules;
    await rm(root, { recursive: true, force: true });
  }
});

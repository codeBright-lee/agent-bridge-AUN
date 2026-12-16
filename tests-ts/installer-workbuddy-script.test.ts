import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { ConsoleWizard } from "../installer/node/console";
import { Journal, paths } from "../installer/node/common";

const execute = promisify(execFile);
const builder = join(process.cwd(), "scripts", "build-workbuddy-install-script.mjs");
const buildArgs = ["--source-commit", "2222222222222222222222222222222222222222", "--installer-version", "1.0.106"];

async function fixture(directory: string): Promise<string> {
  const root = join(directory, "payload");
  const packageDirectory = join(root, "app", "node_modules", "agent-bridge-aun");
  await mkdir(join(root, "runtime"), { recursive: true });
  await mkdir(join(root, "node"), { recursive: true });
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(join(root, "bundle.json"), JSON.stringify({ version: "1.0.100", installerVersion: "1.0.105", sourceCommit: "dcae52e72d714325a86a3ffc1de894756a784d04", nativeSourceSha256: createHash("sha256").update(await readFile("installer/WindowsHost.cpp")).digest("hex"), nativeSha256: createHash("sha256").update("host fixture").digest("hex") }));
  await writeFile(join(packageDirectory, "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: "1.0.100" }));
  await writeFile(join(root, "runtime", "node.exe"), "node fixture");
  await writeFile(join(root, "node", "entry.js"), "entry fixture");
  await writeFile(join(root, "windows-host.exe"), "host fixture");
  return root;
}

test("WorkBuddy 直接安装脚本绑定完整载荷哈希并调用内嵌安装器", async () => {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const directory = await mkdtemp(join(process.env.TMPDIR, "mab-workbuddy-script-"));
  try {
    const payloadRoot = await fixture(directory);
    await writeFile(join(payloadRoot, "script-files.json"), JSON.stringify([{ path: "stale-entry", sha256: "0".repeat(64) }]));
    const outputDirectory = join(directory, "output");
    const args = [builder, "--payload", payloadRoot, "--output-dir", outputDirectory, ...buildArgs];
    const { stdout } = await execute(process.execPath, args);
    const result = JSON.parse(stdout);
    const script = await readFile(result.script, "utf8");
    const payload = await readFile(result.payload);
    const payloadHash = createHash("sha256").update(payload).digest("hex");
    assert.equal(result.installerVersion, "1.0.106");
    assert.equal(result.script.split(/[\\/]/).at(-1), "agent-bridge-install.mjs");
    assert.equal(result.payload.split(/[\\/]/).at(-1), "agent-bridge-payload.zip");
    assert.ok(result.files >= 10);
    assert.ok(script.startsWith("#!/usr/bin/env node"));
    assert.ok(script.includes(`const expectedPayloadSha256 = "${payloadHash}"`));
    assert.ok(script.includes("await runInherited(installedNode, automaticArgs)"));
    assert.match(script, /System\.IO\.Compression\.ZipFile\]::ExtractToDirectory/);
    assert.doesNotMatch(script, /Expand-Archive/);
    const { stdout: help } = await execute(process.execPath, [result.script, "--help"]);
    assert.match(help, /--no-autostart/);
    assert.match(help, /--no-desktop-restart/);
    assert.match(script, /automaticArgs\.push\("--no-desktop-restart"\)/);
    assert.match(help, /核验后移除本工程旧 mab 任务/);
    assert.match(script, /(?:运行|使用) aba start 手动启动/);
    assert.ok(script.includes('const expectedSourceCommit = "2222222222222222222222222222222222222222"'));
    assert.doesNotMatch(script, /\.ps1|msiexec\.exe|Bridge安装维护\.msi|__INSTALLER_|__PAYLOAD_/);
    const { stdout: entries } = await execute("7z", ["l", "-ba", result.payload]);
    assert.match(entries, /runtime\/node\.exe/);
    assert.match(entries, /node\/entry\.js/);
    assert.match(entries, /node\/console\.js/);
    const extractedRoot = join(directory, "extracted");
    await mkdir(extractedRoot);
    await execute("7z", ["x", "-y", `-o${extractedRoot}`, result.payload]);
    const manifest = JSON.parse(await readFile(join(extractedRoot, "script-files.json"), "utf8"));
    assert.ok(Array.isArray(manifest));
    assert.ok(manifest.length >= 5);
    assert.ok(manifest.every((file: { path: string }) => file.path !== "script-files.json"));
    for (const file of manifest) {
      const actualHash = createHash("sha256").update(await readFile(join(extractedRoot, file.path))).digest("hex");
      assert.equal(actualHash, file.sha256, `载荷清单哈希不匹配：${file.path}`);
    }
    const { stdout: bundleText } = await execute("7z", ["x", "-so", result.payload, "bundle.json"]);
    const bundle = JSON.parse(bundleText);
    assert.equal(bundle.sourceCommit, buildArgs[1]);
    assert.equal(bundle.payloadSourceCommit, "dcae52e72d714325a86a3ffc1de894756a784d04");
    assert.equal(bundle.packaging, "script");
    await assert.rejects(execute(process.execPath, args), /目标文件已存在/);
    assert.equal(await readFile(result.script, "utf8"), script);
    assert.deepEqual(await readFile(result.payload), payload);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("WorkBuddy 直接安装脚本拒绝载荷后台版本不一致", async () => {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const directory = await mkdtemp(join(process.env.TMPDIR, "mab-workbuddy-script-invalid-"));
  try {
    const payloadRoot = await fixture(directory);
    await writeFile(join(payloadRoot, "app", "node_modules", "agent-bridge-aun", "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: "1.0.101" }));
    await assert.rejects(execute(process.execPath, [builder, "--payload", payloadRoot, "--output-dir", join(directory, "output"), ...buildArgs]), /载荷清单、后台包名或版本不匹配/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("通用控制台安装使用指定 Owner，默认允许重启且可显式禁止", async () => {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const directory = await mkdtemp(join(process.env.TMPDIR, "mab-workbuddy-console-"));
  try {
    const log = new Journal(paths(join(directory, "install"), { USERPROFILE: directory, LOCALAPPDATA: directory }));
    const output: string[] = [];
    const wizard = new ConsoleWizard(log, "owner.agentid.cn", false, value => output.push(value));
    assert.equal(await wizard.ask("Owner", "default.agentid.cn"), "owner.agentid.cn");
    assert.equal(await wizard.ask("重启", "", true), "");
    wizard.progress({ id: "workbuddy", label: "WorkBuddy", status: "failed", detail: "未允许重启" });
    assert.equal(JSON.parse(output.at(-1)!).status, "failed");
    const interactiveRequired = new ConsoleWizard(log, undefined, false, () => {});
    await assert.rejects(interactiveRequired.ask("Owner", "default.agentid.cn"), /通过 -OwnerAid 指定/);
    const allowed = new ConsoleWizard(log, "owner.agentid.cn", true, () => {});
    assert.equal(await allowed.ask("重启", "", true), "yes");
    const defaults = new ConsoleWizard(log, "owner.agentid.cn");
    assert.equal(await defaults.ask("重启", "", true), "yes");
    const previous = process.env.MAB_INSTALLER_CANCEL_FILE;
    try {
      process.env.MAB_INSTALLER_CANCEL_FILE = join(directory, "cancel");
      const cancellable = new ConsoleWizard(log);
      await writeFile(process.env.MAB_INSTALLER_CANCEL_FILE, "取消");
      await new Promise<void>(resolve => setTimeout(resolve, 400));
      assert.equal(cancellable.signal.aborted, true);
      assert.match(String(cancellable.signal.reason), /取消.*进度保留/);
    } finally { if (previous === undefined) delete process.env.MAB_INSTALLER_CANCEL_FILE; else process.env.MAB_INSTALLER_CANCEL_FILE = previous; }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

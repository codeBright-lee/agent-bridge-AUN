import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);

test("Agent Bridge 卸载 EXE 构建脚本可编译并运行只读自检", { skip: process.platform !== "win32" }, async () => {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const directory = await mkdtemp(join(process.env.TMPDIR, "bridge-uninstall-exe-"));
  const output = join(directory, "AgentBridge-Uninstall.exe");
  const builder = "scripts\\build-workbuddy-uninstall-exe.ps1";
  try {
    await execute("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", builder, "-OutputPath", output]);
    const { stdout } = await execute(output, ["--self-test"]);
    assert.equal(stdout, "");
    const { stdout: preview } = await execute(output, ["--verify-install"]);
    assert.match(preview, /扫描发现的 Agent Bridge/);
  } finally { await rm(directory, { recursive: true, force: true }); }
  const source = await readFile("installer/WorkBuddyUninstall.cs", "utf8");
  assert.match(source, /ValidateBundle\(CreateSelfTestBundle\(false\), package\)/);
  assert.match(source, /incompleteMsi\.nativeSha256 = ""/);
});

test("Agent Bridge 卸载 EXE 内嵌目录扫描入口且默认保留个人数据", async () => {
  const [source, builder, entry, windows] = await Promise.all([
    readFile("installer/WorkBuddyUninstall.cs", "utf8"),
    readFile("scripts/build-workbuddy-uninstall-exe.ps1", "utf8"),
    readFile("installer/node/entry.ts", "utf8"),
    readFile("installer/node/windows.ts", "utf8"),
  ]);
  assert.match(source, /bundle\.packaging == "script"/);
  assert.match(source, /String\.IsNullOrEmpty\(bundle\.packaging\)/);
  assert.match(source, /package\.version != bundle\.version/);
  assert.match(source, /bundle\.nativeSourceSha256/);
  assert.match(source, /process\.WaitForExit\(\)/);
  assert.doesNotMatch(source, /DeleteTree\(InstallRoot\)/);
  assert.match(source, /FileAttributes\.ReparsePoint/);
  assert.match(source, /removeData\.CheckedChanged/);
  assert.match(source, /removeBindings\.Checked/);
  assert.match(source, /installerVersion \+ "-WorkBuddy-Install\.mjs"/);
  assert.match(builder, /\/target:winexe/);
  assert.match(builder, /System\.Runtime\.Serialization\.dll/);
  assert.match(source, /GetManifestResourceStream\("BridgeUninstall"\)/);
  assert.match(source, /RunMaintenance\(true/);
  assert.match(builder, /resource:.*BridgeUninstall/);
  assert.match(builder, /AgentBridge-Uninstall\.exe/);
  assert.doesNotMatch(source, /Agent Bridge WorkBuddy 卸载/);
  assert.match(entry, /operation === "uninstall"/);
  assert.match(windows, /async uninstall\(removeData: boolean, removeBindings: boolean\)/);
});

test("Windows 无清单安装可扫描、只读预览并在隔离目录卸载", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await execute("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-uninstall-scan.test.ps1"]);
  assert.match(stdout, /无清单目录扫描、只读预览与隔离卸载验证通过/);
});

test("独立卸载扫描包含当前发布包，保留目录链接校验和安装界面退出等待", async () => {
  const source = await readFile("installer/uninstall.ps1", "utf8");
  for (const directory of await readdir("packages", { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const metadata = JSON.parse(await readFile(join("packages", directory.name, "package.json"), "utf8"));
    assert.ok(source.includes(`'${metadata.name}'`), `卸载扫描遗漏 ${metadata.name}`);
  }
  assert.match(source, /function Assert-BridgeDirectory/);
  assert.match(source, /FileAttributes\]::ReparsePoint/);
  const uninstall = source.slice(source.indexOf("function Invoke-BridgeUninstall {"));
  assert.match(uninstall, /Close-BridgeInstallerUi[\s\S]+stop-mobile-for-uninstall[\s\S]+Stop-MabForUninstall \$Plan -RemoveTask/);
});

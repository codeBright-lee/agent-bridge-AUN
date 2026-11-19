import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);

test("WorkBuddy 卸载 EXE 构建脚本可编译并运行只读自检", { skip: process.platform !== "win32" }, async () => {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const output = `${process.env.TMPDIR}\\WorkBuddy-Uninstall-Test.exe`;
  const builder = "scripts\\build-workbuddy-uninstall-exe.ps1";
  await execute("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", builder, "-OutputPath", output]);
  const { stdout } = await execute(output, ["--self-test"]);
  assert.equal(stdout, "");
  const source = await readFile("installer/WorkBuddyUninstall.cs", "utf8");
  assert.match(source, /ValidateBundle\(CreateSelfTestBundle\(false\), package\)/);
  assert.match(source, /incompleteMsi\.nativeSha256 = ""/);
});

test("WorkBuddy 卸载 EXE 复用受测的 Bridge 卸载入口且默认保留个人数据", async () => {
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
  assert.match(source, /DeleteTree\(InstallRoot\)/);
  assert.match(source, /FileAttributes\.ReparsePoint/);
  assert.match(source, /removeData\.CheckedChanged/);
  assert.match(source, /removeBindings\.Checked/);
  assert.match(source, /installerVersion \+ "-WorkBuddy-Install\.mjs"/);
  assert.match(builder, /\/target:winexe/);
  assert.match(builder, /System\.Runtime\.Serialization\.dll/);
  assert.match(entry, /operation === "uninstall"/);
  assert.match(windows, /async uninstall\(removeData: boolean, removeBindings: boolean\)/);
});

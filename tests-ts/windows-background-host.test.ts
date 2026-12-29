import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import * as common from "../installer/node/common";
import { WindowsBridge } from "../installer/node/windows";

const helper = process.env.MAB_INSTALLER_NATIVE_HELPER ?? resolve("installer/native/windows-host.exe");

test("Windows 计划任务宿主使用 GUI 子系统，启动时不分配终端", async () => {
  const binary = await readFile(helper);
  const pe = binary.readUInt32LE(0x3c);
  assert.equal(binary.toString("ascii", pe, pe + 4), "PE\0\0");
  assert.equal(binary.readUInt16LE(pe + 24 + 68), 2, "宿主必须在入口执行前就不创建控制台");
});

test("登录任务从原生无窗口宿主启动，并继续接受旧版任务迁移", async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-hidden-task-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = common.paths(root, { USERPROFILE: root, LOCALAPPDATA: root, TMPDIR: root });
  let actual: string | undefined;
  class TaskBridge extends WindowsBridge {
    async taskXml(name = "aba") { return name === "aba" ? actual : undefined; }
    async changeTasks(commands: string[][]) { actual = await readFile(commands[0][commands[0].indexOf("/XML") + 1], "utf16le"); }
  }
  t.mock.method(common, "run", async () => "S-1-5-21-1001");
  const bridge = new TaskBridge(context, new common.Journal(context));
  await bridge.registerTask();
  assert.ok(actual);
  assert.ok(actual.includes(`<Command>${context.host}</Command>`));
  assert.ok(actual.includes("run-hidden &quot;"));
  assert.match(actual, /<TimeTrigger>[\s\S]*<Interval>PT1M<\/Interval>/, "后台退出后由现有计划任务周期恢复");
  assert.match(actual, /<RestartOnFailure><Interval>PT1M<\/Interval><Count>999<\/Count><\/RestartOnFailure>/);
  assert.doesNotThrow(() => bridge.assertTask(actual!));
  const legacy = `<Task><Exec><Command>${context.node}</Command><Arguments>"${join(context.install, "node", "entry.js")}" daemon</Arguments></Exec></Task>`;
  assert.doesNotThrow(() => bridge.assertTask(legacy));
  assert.throws(() => bridge.assertTask(actual!.replace("entry.js", "other.js")), /未修改或删除/);
});

test("重装复用正确的登录任务，只有配置变化时才再次登记", async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-reuse-task-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = common.paths(root, { USERPROFILE: root, LOCALAPPDATA: root, TMPDIR: root });
  let actual: string | undefined, changes = 0;
  class TaskBridge extends WindowsBridge {
    async syncMaintenance() {}
    async taskXml(name = "aba") { return name === "aba" ? actual : undefined; }
    async changeTasks(commands: string[][]) {
      changes++;
      actual = (await readFile(commands[0][commands[0].indexOf("/XML") + 1], "utf16le")).replace(/^\uFEFF/, "");
    }
  }
  t.mock.method(common, "run", async () => "S-1-5-21-1001");
  const bridge = new TaskBridge(context, new common.Journal(context));
  await bridge.registerTask();
  const original = actual!;
  actual = original.replace(/<StartBoundary>.*?<\/StartBoundary>/, "<StartBoundary>2026-01-01T00:00:00Z</StartBoundary>").replace(/></g, ">\r\n  <");
  const saved = actual;
  await bridge.registerTask();
  assert.equal(changes, 1, "任务未变化时不得重写，避免再次触发管理员授权");
  assert.equal(actual, saved);
  const environment = { USERDOMAIN: process.env.USERDOMAIN, COMPUTERNAME: process.env.COMPUTERNAME, USERNAME: process.env.USERNAME };
  Object.assign(process.env, { USERDOMAIN: "WORKGROUP", COMPUTERNAME: "测试电脑", USERNAME: "测试用户" });
  t.after(() => { for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  actual = original.replace(/<LogonTrigger>.*?<\/LogonTrigger>/, "<LogonTrigger><UserId>测试电脑\\测试用户</UserId></LogonTrigger>")
    .replace("<RunLevel>LeastPrivilege</RunLevel>", "");
  await bridge.registerTask();
  assert.equal(changes, 1, "工作组用户被 Task Scheduler 转换为计算机名时仍复用任务");
  for (const changed of [
    original.replace(/<WorkingDirectory>.*?<\/WorkingDirectory>/, "<WorkingDirectory>C:\\其它目录</WorkingDirectory>"),
    original.replace(/<LogonTrigger>.*?<\/LogonTrigger>/, ""),
    original.replace(/<TimeTrigger>.*?<\/TimeTrigger>/, ""),
    original.replace(/<RestartOnFailure>.*?<\/RestartOnFailure>/, ""),
    original.replace(/<Enabled>true<\/Enabled>/, "<Enabled>false</Enabled>"),
    original.replace("<LogonType>InteractiveToken</LogonType>", "<LogonType>Password</LogonType>"),
    original.replace("<RunLevel>LeastPrivilege</RunLevel>", "<RunLevel>HighestAvailable</RunLevel>"),
  ]) {
    actual = changed;
    const before: number = changes;
    await bridge.registerTask();
    assert.equal(changes, before + 1, "配置不完整或不同仍必须修复");
  }
});

test("无窗口宿主保留中文参数、工作目录和退出码，子进程没有控制台", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-hidden-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const receipt = join(root, "结果.json"), probe = join(root, "中文 测试.cjs");
  const arg = '空格 中文 "引号" 尾部\\';
  await writeFile(probe, `
require('node:fs').writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ args:process.argv.slice(2), cwd:process.cwd() }));
process.exitCode = 7;
`);
  await assert.rejects(promisify(execFile)(helper, ["run-hidden", process.execPath, probe, arg], { cwd: root, windowsHide: true }), (error: any) => error.code === 7);
  assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), { args: [arg], cwd: root });
  const script = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ConsoleProbe { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }'; [IO.File]::WriteAllText('${receipt.replace(/'/g, "''")}', [ConsoleProbe]::GetConsoleWindow().ToInt64().ToString())`;
  await promisify(execFile)(helper, ["run-hidden", join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });
  assert.equal(await readFile(receipt, "utf8"), "0");
});

test("PowerShell 卸载继续识别无窗口宿主启动的本工程后台", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-hidden-uninstall-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = join(root, "mu-agent-bridge"), cli = join(install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js");
  await mkdir(join(cli, ".."), { recursive: true }); await writeFile(cli, "");
  const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'";
  const command = `"${join(install, "windows-host.exe")}" run-hidden "${join(install, "runtime", "node.exe")}" "${join(install, "node", "entry.js")}" daemon`;
  const script = `. ${quote(resolve("installer/uninstall.ps1"))} -LibraryOnly; $actual=Get-MabCli ${quote(command)}; if($actual -ne ${quote(cli)}){throw '卸载未识别无窗口启动任务'}`;
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env: { ...process.env, LOCALAPPDATA: root }, windowsHide: true });
});

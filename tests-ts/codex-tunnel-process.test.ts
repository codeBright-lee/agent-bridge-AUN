import assert from "node:assert/strict";
import test from "node:test";
import { codexTerminalThread, splitWindowsCommandLine } from "../src-ts/plugins/codex-tunnel/terminal-process";
import { closeCodexTerminals, codexTerminalProcesses } from "../src-ts/plugins/codex-tunnel/terminal-process";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("终端只按精确 socket、resume 线程和可识别程序匹配", () => {
  const socket = "/tmp/space dir/control.sock";
  const args = ["/opt/codex", "-c", 'tui.resume_cwd="session"', "--remote", `unix://${socket}`, "resume", "thread-1"];
  assert.equal(codexTerminalThread(args, socket), "thread-1");
  assert.equal(codexTerminalThread(args, `${socket}-other`), undefined);
  assert.equal(codexTerminalThread(["/opt/other", ...args.slice(1)], socket), undefined);
  assert.equal(codexTerminalThread(["/opt/codex", "exec", ...args.slice(1)], socket), undefined);
  assert.equal(codexTerminalThread(["/opt/codex", "--remote", `unix://${socket}`, "resume", "--last"], socket), undefined);
  assert.equal(codexTerminalThread([process.execPath, "/plugin/terminal-entry.js", "/rollout", ...args], socket), "thread-1");
});

test("Windows 命令行保留空格、反斜杠和引号，匹配同一精确线程", () => {
  const args = splitWindowsCommandLine('"C:\\Program Files\\Codex\\codex.exe" --remote "unix://C:\\My Dir\\control.sock" resume thread-2');
  assert.deepEqual(args, ["C:\\Program Files\\Codex\\codex.exe", "--remote", "unix://C:\\My Dir\\control.sock", "resume", "thread-2"]);
  assert.equal(codexTerminalThread(args, "C:\\My Dir\\control.sock"), "thread-2");
  assert.deepEqual(splitWindowsCommandLine('a "b\\\\" c "x\\\"y"'), ["a", "b\\", "c", 'x"y']);
});

test("插件以 Full Access 启动的终端仍能按精确线程检测和退出", () => {
  const socket = "/tmp/control.sock";
  const args = ["/opt/codex", "-c", "check_for_update_on_startup=false", "-c", 'tui.resume_cwd="session"', "-a", "never", "-s", "danger-full-access", "--remote", `unix://${socket}`, "resume", "thread-full-access"];
  assert.equal(codexTerminalThread(args, socket), "thread-full-access");
  assert.equal(codexTerminalThread(args, socket + "-other"), undefined);
  assert.equal(codexTerminalThread([process.execPath, "/plugin/terminal-entry.js", "/rollout", ...args], socket), "thread-full-access");
  const long = args.map(arg => arg === "-a" ? "--ask-for-approval" : arg === "-s" ? "--sandbox" : arg);
  assert.equal(codexTerminalThread(long, socket), "thread-full-access");
});

test("Windows 等待首条消息的终端宿主只按本插件启动格式识别", () => {
  const script = "$ErrorActionPreference='Stop';$Host.UI.RawUI.WindowTitle='Codex thread-3';$exe=Get-Command codex.exe;& $exe.Source '--remote' 'unix://C:/test.sock' 'resume' 'thread-3';exit $LASTEXITCODE";
  const args = ["powershell.exe", "-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  assert.equal(codexTerminalThread(args, "C:/test.sock"), "thread-3");
  assert.equal(codexTerminalThread(args, "C:/other.sock"), undefined);
  assert.equal(codexTerminalThread(["powershell.exe", "-Command", script], "C:/test.sock"), undefined);
});

test("实际进程按线程区分内存，正常退出目标后保留另一终端", { skip: !["linux", "win32"].includes(process.platform) }, async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-exit-process-")), script = join(root, "terminal-entry.js");
  await writeFile(script, "setInterval(() => {}, 1000); process.stdout.write('ready');\n");
  const socket = join(root, "socket"), thread = randomUUID();
  const children = [thread, randomUUID()].map(id => spawn(process.execPath, [script, "/rollout", "/test/codex", "-c", "check_for_update_on_startup=false", "-a", "never", "-s", "danger-full-access", "--remote", `unix://${socket}`, "resume", id], { stdio: ["ignore", "pipe", "ignore"] }));
  t.after(async () => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(); await rm(root, { recursive: true, force: true }); });
  await Promise.all(children.map(child => new Promise<void>((resolve, reject) => { child.once("error", reject); child.stdout!.once("data", () => resolve()); })));
  const processes = await codexTerminalProcesses(socket);
  assert.equal(processes.length, 2); assert.ok(processes.every(item => item.memoryBytes > 0));
  if (process.platform === "linux") assert.ok(processes.every(item => item.managed === true));
  const exited = new Promise(resolve => children[0].once("exit", code => resolve(code)));
  assert.equal(await closeCodexTerminals(socket, thread), 1);
  if (process.platform === "win32") assert.equal(await exited, 0, "正常退出码使 Windows Terminal 自动关闭对应页签");
  const remaining = await codexTerminalProcesses(socket);
  assert.deepEqual(remaining.map(item => item.pid), [children[1].pid]);
});


test("自动退出只关闭受管宿主及其子进程，同线程手动终端保留", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-owned-process-")), wrapper = join(root, "terminal-entry.js"), script = join(root, "codex.js");
  await writeFile(script, "if (process.env.MAB_IDLE_LEAF) { setInterval(() => {}, 1000); process.stdout.write('ready'); } else { const child = require('node:child_process').spawn(process.execPath, [__filename, ...process.argv.slice(2)], {env:{...process.env,MAB_IDLE_LEAF:'1'},stdio:['ignore','pipe','ignore']}); child.stdout.on('data', () => process.stdout.write('ready')); setInterval(() => {}, 1000); }\n");
  await writeFile(wrapper, "const child = require('node:child_process').spawn(process.execPath, [process.argv[3], ...process.argv.slice(4)], {stdio:['ignore','pipe','ignore']}); child.stdout.on('data', () => process.stdout.write('ready')); setInterval(() => {}, 1000);\n");
  const socket = join(root, "socket"), args = ["--remote", `unix://${socket}`, "resume", randomUUID()];
  const children = [spawn(process.execPath, [wrapper, "/rollout", script, ...args]), spawn(process.execPath, [script, ...args], {env:{...process.env,MAB_IDLE_LEAF:"1"}})];
  let pids: number[] = [];
  t.after(async () => { for (const pid of pids) try { process.kill(pid); } catch {} for (const child of children) child.kill(); await rm(root, { recursive: true, force: true }); });
  await Promise.all(children.map(child => new Promise<void>((resolve, reject) => { child.once("error", reject); child.stdout!.once("data", () => resolve()); })));
  const before = await codexTerminalProcesses(socket); pids = before.map(row => row.pid);
  assert.equal(before.length, 4);
  assert.equal(before.filter(row => row.managed).length, 3, "宿主的 Codex 子进程必须继承受管归属");
  assert.equal(await (closeCodexTerminals as (...args: any[]) => Promise<number>)(socket, args.at(-1), undefined, true), 3);
  assert.deepEqual((await codexTerminalProcesses(socket)).map(row => row.pid), [children[1].pid]);
});

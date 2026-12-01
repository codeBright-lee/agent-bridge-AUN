import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import childProcess = require("node:child_process");
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCodexTerminal } from "../src-ts/plugins/codex-tunnel/terminal";
import { terminalGroupKey } from "../src-ts/plugins/codex-tunnel/terminal-group";

test("终端组键包含真实目录、socket、状态目录和桌面身份", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-group-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const identity = { cwd: directory, socketPath: join(directory, "codex.sock"), dataDir: join(directory, "state"), display: ":0" };
  const first = await terminalGroupKey(identity);
  const alias = await terminalGroupKey({ ...identity, cwd: `${directory}/.` });
  const otherDirectory = await terminalGroupKey({ ...identity, cwd: tmpdir() });
  const otherDisplay = await terminalGroupKey({ ...identity, display: ":1" });
  assert.equal(first.hash, alias.hash);
  assert.notEqual(first.hash, otherDirectory.hash);
  assert.notEqual(first.hash, otherDisplay.hash);
  assert.notEqual(first.hash, (await terminalGroupKey({ ...identity, socketPath: join(directory, "other.sock") })).hash);
  assert.notEqual(first.hash, (await terminalGroupKey({ ...identity, dataDir: join(directory, "other-state") })).hash);
  assert.equal(first.cwd, alias.cwd);
});

test("Windows Terminal 按目录命名窗口，保留精确线程和 Full Access 脚本", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-windows-terminal-"));
  await writeFile(join(directory, "wt.exe"), "", { mode: 0o700 });
  const previous = { PATH: process.env.PATH, SESSIONNAME: process.env.SESSIONNAME }, platform = process.platform;
  t.after(async () => { Object.defineProperty(process, "platform", { value: platform }); for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } delete require.cache[require.resolve("../src-ts/plugins/codex-tunnel/terminal")]; await rm(directory, { recursive: true, force: true }); });
  process.env.PATH = directory; process.env.SESSIONNAME = "console-test";
  const launches: { file: string; args: string[] }[] = [];
  let active = 0;
  const intercepted = Object.assign(() => { throw new Error("应使用异步启动接口"); }, { [promisify.custom]: async (file: string, args: string[]) => { assert.equal(active++, 0, "同组 Windows 窗口启动必须串行"); launches.push({ file, args }); await new Promise(resolve => setTimeout(resolve, 20)); active--; return { stdout: "", stderr: "" }; } });
  const originalExecFile = childProcess.execFile;
  childProcess.execFile = intercepted as any;
  t.after(() => { childProcess.execFile = originalExecFile; });
  delete require.cache[require.resolve("../src-ts/plugins/codex-tunnel/terminal")];
  const open = require("../src-ts/plugins/codex-tunnel/terminal").openCodexTerminal as typeof openCodexTerminal;
  Object.defineProperty(process, "platform", { value: "win32" });
  const options = { socketPath: join(directory, "control.sock"), cwd: directory, dataDir: directory, rolloutPath: join(directory, "rollout") };
  await Promise.all([open({ ...options, threadId: "thread-one" }), open({ ...options, threadId: "thread-two" })]);
  assert.equal(launches[0].args[1], launches[1].args[1]);
  assert.equal(launches[0].args[0], "-w"); assert.equal(launches[0].args[2], "new-tab");
  assert.ok(launches[0].args.includes("--suppressApplicationTitle"));
  assert.match(launches[0].args[4], /codex-windows-terminal-/);
  const script = Buffer.from(launches[0].args.at(-1)!, "base64").toString("utf16le");
  assert.ok(script.includes("'danger-full-access'")); assert.ok(script.includes("'never'")); assert.ok(script.includes("Test-Path -LiteralPath"));
  const { codexTerminalThread } = require("../src-ts/plugins/codex-tunnel/terminal-process");
  assert.equal(codexTerminalThread(["powershell.exe", "-EncodedCommand", launches[0].args.at(-1)!], options.socketPath), "thread-one");
  process.env.SESSIONNAME = "another-session";
  await open({ ...options, threadId: "thread-three" });
  assert.notEqual(launches[0].args[1], launches[2].args[1], "不同桌面登录会话不能共享命名窗口");
  await rm(join(directory, "wt.exe"));
  const reasons: string[] = [];
  await open({ ...options, threadId: "thread-fallback", onFallback: reason => reasons.push(reason) });
  assert.equal(launches[3].file, "powershell.exe"); assert.match(reasons[0], /Windows Terminal/);
});

test("Linux 缺私有总线工具时明确降级独立窗口", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-terminal-fallback-"));
  for (const name of ["codex", "mate-terminal"]) await writeFile(join(directory, name), "", { mode: 0o700 });
  const previous = { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY };
  t.after(async () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } await rm(directory, { recursive: true, force: true }); });
  process.env.PATH = directory; process.env.DISPLAY = ":test";
  t.mock.method(childProcess, "spawn", (_file: string, args: string[]) => { assert.equal(args[0], "--window"); const child = Object.assign(new EventEmitter(), { unref() {} }); queueMicrotask(() => child.emit("spawn")); return child; });
  const reasons: string[] = [];
  await openCodexTerminal({ socketPath: "/tmp/test.sock", threadId: "fallback", cwd: directory, dataDir: directory, onFallback: reason => reasons.push(reason) });
  assert.match(reasons[0], /dbus-daemon 或 dbus-send/);
});

test("Linux 备用终端启动后立即返回，不等待窗口退出或结束终端", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of ["codex", "x-terminal-emulator"]) await writeFile(join(directory, name), "", { mode: 0o700 });
  const previous = { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY };
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.PATH = directory; process.env.DISPLAY = ":test";
  let unreferenced = false;
  const child = Object.assign(new EventEmitter(), { unref() { unreferenced = true; } });
  t.mock.method(childProcess, "spawn", (file: string, args: string[], options: childProcess.SpawnOptions) => {
    assert.equal(file, join(directory, "x-terminal-emulator"));
    assert.equal(options.detached, true); assert.equal(options.stdio, "ignore");
    assert.ok(args.includes("thread-new")); assert.ok(args.some(value => value.endsWith("terminal-entry.js")));
    assert.ok(args.includes('tui.resume_cwd="session"'), "恢复会话目录，不弹出终端继承目录选择");
    assert.ok(args.includes("check_for_update_on_startup=false"), "远程新话题不能被 Codex 启动更新选择阻塞");
    assert.ok(args.includes("danger-full-access"));
    assert.ok(args.includes("never"));
    assert.ok(!args.includes("-C"), "不能用启动旧目录覆盖落盘前的 /cd");
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  await openCodexTerminal({ socketPath: "/tmp/codex.sock", threadId: "thread-new", rolloutPath: "/tmp/rollout" });
  assert.equal(unreferenced, true);
});

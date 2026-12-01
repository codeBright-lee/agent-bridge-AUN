import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:net";
import { openTerminalGroup, terminalGroupKey, terminalGroupProcessStart } from "../src-ts/plugins/codex-tunnel/terminal-group";

const run = promisify(execFile);
const hasTestBus = process.platform === "linux" && spawnSync("/usr/bin/python3", ["-c", "from gi.repository import Gio, GLib"]).status === 0;

async function until<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { const result = await read(); if (result !== undefined) return result; await delay(50); }
  throw new Error(description);
}

test("私有终端组串行新增 tab、重载复用、目录隔离并在最后窗口退出后清理总线", { skip: !hasTestBus }, async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-group-test-"));
  const dataDir = join(root, ...Array<string>(4).fill("很长的插件状态目录"));
  await mkdir(dataDir, { recursive: true }); await mkdir(join(root, "one")); await mkdir(join(root, "two"));
  const records = join(root, "records"), terminal = join(root, "mate-terminal"), program = join(root, "fake-codex.js");
  await mkdir(records);
  const children: { pid: number }[] = [];
  t.after(async () => { for (const child of children) { try { process.kill(child.pid); } catch { /* 测试进程已退出 */ } } await delay(1200); await rm(root, { recursive: true, force: true }); });
  // 测试 factory 只实现本回归所需的原生单实例转发，使用真实私有 D-Bus。
  await writeFile(terminal, `#!/usr/bin/python3
import json, os, subprocess, sys
from gi.repository import Gio, GLib
name = 'org.gnome.Terminal' if os.environ.get('TEST_KIND') == 'gnome' else 'org.mate.Terminal.Display_test'
connection = Gio.bus_get_sync(Gio.BusType.SESSION, None)
reply = connection.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'NameHasOwner', GLib.Variant('(s)', (name,)), GLib.VariantType.new('(b)'), Gio.DBusCallFlags.NONE, 2000, None)
args = sys.argv[sys.argv.index('--') + 1:]
payload = json.dumps({'args': args, 'env': dict(os.environ)})
if reply.unpack()[0]:
 connection.call_sync(name, '/test', 'org.test.Terminal', 'Open', GLib.Variant('(s)', (payload,)), None, Gio.DBusCallFlags.NONE, 5000, None)
 sys.exit(0)
loop = GLib.MainLoop()
children = []
def launch(payload):
 data = json.loads(payload)
 env = data['env']; env['WINDOWID'] = str(os.getpid())
 children.append(subprocess.Popen(data['args'], env=env))
def invoke(connection, sender, path, interface, method, parameters, invocation):
 launch(parameters.unpack()[0]); invocation.return_value(GLib.Variant('()', ()))
info = Gio.DBusNodeInfo.new_for_xml('<node><interface name="org.test.Terminal"><method name="Open"><arg type="s" direction="in"/></method></interface></node>')
connection.register_object('/test', info.interfaces[0], invoke, None, None)
connection.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'RequestName', GLib.Variant('(su)', (name, 0)), None, Gio.DBusCallFlags.NONE, 2000, None)
launch(payload)
def reap():
 if all(child.poll() is not None for child in children): loop.quit(); return False
 return True
GLib.timeout_add(100, reap)
loop.run()
`, { mode: 0o700 });
  await writeFile(program, `const fs=require('node:fs');const path=require('node:path');const id=process.argv[2];fs.writeFileSync(path.join(process.env.TEST_RECORDS,id+'.json'),JSON.stringify({pid:process.pid,windowId:process.env.WINDOWID,bus:process.env.DBUS_SESSION_BUS_ADDRESS,group:process.env.MAB_CODEX_TERMINAL_GROUP_SOCKET,launch:process.env.MAB_CODEX_TERMINAL_LAUNCH_ID,cwd:process.cwd()}));setInterval(()=>{},1000);`);
  const group = await terminalGroupKey({ cwd: join(root, "one"), socketPath: join(root, "codex.sock"), dataDir, display: ":test" });
  const entry = join(__dirname, "../src-ts/plugins/codex-tunnel/terminal-entry.js");
  const options = { ...group, terminal, kind: "mate" as const, title: "one · Codex 测试", env: { PATH: process.env.PATH, TEST_RECORDS: records, DBUS_SESSION_BUS_ADDRESS: "unix:path=/原桌面总线" } };
  const command = (id: string) => [process.execPath, entry, "-", process.execPath, program, id];
  await mkdir(join(dataDir, "terminal-groups"), { mode: 0o700 });
  const staleLock = join(dataDir, "terminal-groups", `${group.hash}.lock`);
  await writeFile(staleLock, "", { mode: 0o600 });
  await utimes(staleLock, new Date(0), new Date(0));
  await Promise.all(["one", "two"].map(threadId => openTerminalGroup({ ...options, threadId, command: command(threadId) })));
  const read = async (id: string) => until(async () => { try { return JSON.parse(await readFile(join(records, `${id}.json`), "utf8")); } catch { return; } }, `未收到 ${id} 的启动记录`);
  const first = await read("one"), second = await read("two"); children.push(first, second);
  assert.equal(first.windowId, second.windowId, "同组并发只能建立一个 factory 窗口");
  assert.equal(first.bus, "unix:path=/原桌面总线", "Codex 子进程必须恢复桌面总线");
  assert.equal(first.group, undefined); assert.equal(first.launch, undefined);
  const file = join(dataDir, "terminal-groups", `${group.hash}.json`);
  const state = JSON.parse(await readFile(file, "utf8"));
  assert.ok(state.controlSocket.length < 108);
  assert.equal((await readdir(join(dataDir, "terminal-groups"))).length, 1, "锁应在初始化后释放");
  const modulePath = join(__dirname, "../src-ts/plugins/codex-tunnel/terminal-group.js");
  const resumed = { ...options, threadId: "reload", command: command("reload") };
  await run(process.execPath, ["-e", "const {openTerminalGroup}=require(process.argv[1]);openTerminalGroup(JSON.parse(process.argv[2])).catch(e=>{console.error(e);process.exitCode=1})", modulePath, JSON.stringify(resumed)]);
  const third = await read("reload"); children.push(third);
  assert.equal(third.windowId, first.windowId, "插件重载应核验后复用专用 factory");
  process.kill(first.pid);
  await openTerminalGroup({ ...options, threadId: "after-tab-exit", command: command("after-tab-exit") });
  const after = await read("after-tab-exit"); children.push(after);
  assert.equal(after.windowId, second.windowId, "退出单个 tab 不影响其它 tab");
  const otherGroup = await terminalGroupKey({ cwd: join(root, "two"), socketPath: join(root, "codex.sock"), dataDir, display: ":test" });
  await openTerminalGroup({ ...options, ...otherGroup, threadId: "other", command: command("other") });
  const other = await read("other"); children.push(other);
  assert.notEqual(other.windowId, first.windowId, "不同目录必须使用独立 factory");
  const gnomeGroup = await terminalGroupKey({ ...group, socketPath: join(root, "gnome.sock") });
  const gnomeOptions = { ...options, ...gnomeGroup, kind: "gnome" as const, env: { ...options.env, TEST_KIND: "gnome" } };
  const corruptLock = join(dataDir, "terminal-groups", `${gnomeGroup.hash}.lock`);
  await writeFile(corruptLock, "损坏的锁身份", { mode: 0o600 });
  await utimes(corruptLock, new Date(0), new Date(0));
  await Promise.all(["gnome-one", "gnome-two"].map(threadId => openTerminalGroup({ ...gnomeOptions, threadId, command: command(threadId) })));
  const gnomeFirst = await read("gnome-one"), gnomeSecond = await read("gnome-two"); children.push(gnomeFirst, gnomeSecond);
  assert.equal(gnomeFirst.windowId, gnomeSecond.windowId, "GNOME 服务在同一私有总线上也必须复用原窗口");
  for (const child of [second, third, after]) process.kill(child.pid);
  await until(async () => await terminalGroupProcessStart(state.busPid, "dbus-daemon") ? undefined : true, "最后窗口退出后私有总线没有清理");
  await until(async () => { try { await readFile(file); return; } catch { return true; } }, "最后窗口退出后组状态没有清理");
  await openTerminalGroup({ ...options, threadId: "one", command: command("restored") });
  const restored = await read("restored"); children.push(restored);
  assert.notEqual(restored.windowId, first.windowId, "关窗后下一条消息应恢复同一线程的新 tab");
  await assert.rejects(openTerminalGroup({ ...options, threadId: "unknown", command: [process.execPath, program, "unknown"] }), /CODEX_TERMINAL_START_UNKNOWN/);
  const unknown = await read("unknown"); children.push(unknown);
  const before = Date.now();
  await assert.rejects(openTerminalGroup({ ...options, threadId: "unknown", command: command("duplicate") }), /CODEX_TERMINAL_START_UNKNOWN/);
  assert.ok(Date.now() - before < 1000, "启动结果未知的同线程不得再次发出原生打开请求");
  await assert.rejects(readFile(join(records, "duplicate.json")), { code: "ENOENT" });
});

test("首消息 wrapper 在 rollout 落盘前确认 tab 已运行", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-entry-ack-")), socketPath = join(directory, "control.sock");
  let acknowledge!: () => void;
  const acknowledgement = new Promise<void>(resolve => { acknowledge = resolve; });
  const server = createServer(socket => socket.once("data", chunk => { const request = JSON.parse(String(chunk)); assert.equal(request.type, "started"); assert.equal(request.launchId, "launch-before-rollout"); socket.end('{"ok":true}\n'); acknowledge(); }));
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const child = spawn(process.execPath, [join(__dirname, "../src-ts/plugins/codex-tunnel/terminal-entry.js"), join(directory, "missing-rollout"), "/not-started/codex"], { env: { ...process.env, MAB_CODEX_TERMINAL_GROUP_SOCKET: socketPath, MAB_CODEX_TERMINAL_LAUNCH_ID: "launch-before-rollout" }, stdio: "ignore" });
  t.after(async () => { child.kill(); server.close(); await rm(directory, { recursive: true, force: true }); });
  await Promise.race([acknowledgement, delay(3000).then(() => { throw new Error("首消息未落盘时缺少终端启动 ACK"); })]);
  assert.equal(child.exitCode, null, "尚未落盘时 wrapper 必须继续等待");
});

test("正在写身份的终端组锁不能被抢占", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-group-active-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const group = await terminalGroupKey({ cwd: directory, socketPath: join(directory, "codex.sock"), dataDir: directory, display: ":test" });
  await mkdir(join(directory, "terminal-groups"), { mode: 0o700 });
  const lock = join(directory, "terminal-groups", `${group.hash}.lock`);
  await writeFile(lock, "", { mode: 0o600 });
  const request = openTerminalGroup({ ...group, terminal: "/not-launched/mate-terminal", kind: "mate", command: ["/not-launched/codex"], title: "test", threadId: "test", env: process.env });
  await delay(100);
  const identity = JSON.stringify({ pid: process.pid, start: await terminalGroupProcessStart(process.pid, "node") });
  await writeFile(lock, identity);
  await assert.rejects(request, /CODEX_TERMINAL_START_UNKNOWN/);
  assert.equal(await readFile(lock, "utf8"), identity, "活跃锁必须保留，不能启动另一管理进程");
});

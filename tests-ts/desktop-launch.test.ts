import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as desktop from "../src-ts/plugins/desktop-launch";
import { recoverDesktop, recoverDesktopForPlugin } from "../src-ts/plugins/desktop-runtime";
import { errorHasCode, desktopLaunchEnvironment, findExecutableInTree, findWindowsExecutable, isWindowsExecutableRunning, readWindowsExecutableVersion, launchAndWait, prepareDesktopPort, selectDesktopPort, terminateOwnedProcess, terminateWindowsDesktop } from "../src-ts/plugins/desktop-launch";

async function isolatedDesktopTools(root: string): Promise<typeof desktop> {
  const file = join(root, "isolated", "plugins", "desktop-launch.js");
  await mkdir(dirname(file), { recursive: true });
  await copyFile(join(__dirname, "../src-ts/plugins/desktop-launch.js"), file);
  return require(file);
}

test("Windows 桌面恢复经安装器交互任务启动器拉起程序并读取真实退出状态", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-interactive-launch-"));
  const previous = process.env.AGENT_BRIDGE_INSTALL_ROOT, previousArgv = process.argv[1], tools = join(root, "agent-bridge-install"), state = join(root, "state"), capture = join(root, "capture.json"), exitPath = join(root, "exit.json");
  try {
    await mkdir(join(tools, "node"), { recursive: true }); await mkdir(join(root, "runtime"), { recursive: true });
    await writeFile(join(tools, "windows-host.exe"), "fixture");
    await writeFile(join(tools, "node", "common.js"), `exports.paths = (install, env) => ({ install, state: ${JSON.stringify(state)}, home: env.USERPROFILE || install, local: env.LOCALAPPDATA || install, temp: install, user: install, node: process.execPath, cli: '', host: install + '/windows-host.exe' });`);
    await writeFile(join(tools, "node", "desktop-process.js"), `const fs = require('node:fs'); exports.launchDesktopProcess = async (context, spec) => { fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ context, spec })); return { pid: 43210, exitPath: ${JSON.stringify(exitPath)} }; };`);
    process.argv[1] = join(root, "src", "cli.js");
    process.env.AGENT_BRIDGE_INSTALL_ROOT = root;
    const executable = "C:\\Program Files\\Doubao\\app\\Doubao.exe", args = ["--remote-debugging-port=58496"];
    const child = await (await isolatedDesktopTools(root)).launchWindowsDesktopInteractive(executable, args);
    const invoked = JSON.parse(await readFile(capture, "utf8"));
    assert.equal(invoked.spec.executable, executable); assert.deepEqual(invoked.spec.args, args);
    assert.equal(invoked.spec.cwd, dirname(executable)); assert.equal(invoked.context.install, root);
    assert.equal(child.pid, 43210); assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
    child.unref();
    await writeFile(exitPath, JSON.stringify({ code: 23, signal: null }));
    assert.equal(child.exitCode, 23); assert.equal(child.signalCode, null);
  } finally {
    process.argv[1] = previousArgv;
    if (previous === undefined) delete process.env.AGENT_BRIDGE_INSTALL_ROOT; else process.env.AGENT_BRIDGE_INSTALL_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("独立 npm 包可从主包 dist 定位随包交互启动工具", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-interactive-npm-tools-"));
  const tools = join(root, "agent-bridge-aun", "dist", "agent-bridge-install"), previousArgv = process.argv[1], previousRoot = process.env.AGENT_BRIDGE_INSTALL_ROOT;
  const state = join(root, "state"), capture = join(root, "capture.json");
  try {
    await mkdir(join(tools, "node"), { recursive: true }); await writeFile(join(tools, "windows-host.exe"), "fixture");
    await writeFile(join(tools, "node", "common.js"), `exports.paths = (install, env) => ({ install, state: ${JSON.stringify(state)}, node: process.execPath, host: install + '/windows-host.exe' });`);
    await writeFile(join(tools, "node", "desktop-process.js"), `const fs = require('node:fs'); exports.launchDesktopProcess = async (context, spec) => { fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({context, spec})); return {pid: 43211, exitPath: ${JSON.stringify(join(root, "exit.json"))}}; };`);
    process.argv[1] = join(root, "agent-bridge-aun", "dist", "src-ts", "cli.js");
    delete process.env.AGENT_BRIDGE_INSTALL_ROOT;
    const child = await (await isolatedDesktopTools(root)).launchWindowsDesktopInteractive("C:\\Program Files\\ZCode\\ZCode.exe", ["--remote-debugging-port=19400"]);
    const invoked = JSON.parse(await readFile(capture, "utf8"));
    assert.equal(invoked.context.host, join(tools, "windows-host.exe"));
    assert.equal(invoked.context.install, join(root, "agent-bridge-aun", "dist"));
    assert.equal(invoked.spec.executable, "C:\\Program Files\\ZCode\\ZCode.exe");
    assert.equal(child.pid, 43211);
  } finally {
    process.argv[1] = previousArgv;
    if (previousRoot === undefined) delete process.env.AGENT_BRIDGE_INSTALL_ROOT; else process.env.AGENT_BRIDGE_INSTALL_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows 插件不把异步交互启动请求交给旧宿主", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const recover = t.mock.method(desktop, "launchWindowsDesktopInteractive", async () => ({ pid: 43212, exitCode: null, signalCode: null, unref() {} }));
  const oldHost = { recover: t.mock.fn(async () => { throw new Error("旧宿主收到异步启动器"); }), retain: async () => {} };
  t.mock.method(desktop, "prepareDesktopPort", async () => 19401);
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await recoverDesktopForPlugin(oldHost, { executable: "C:\\Program Files\\ZCode\\ZCode.exe", preferredPort: 19401,
      args: port => [`--remote-debugging-port=${port}`], connect: async () => "ready", timeoutMs: 1000, onProcess() {} });
    assert.equal(oldHost.recover.mock.callCount(), 0);
    assert.equal(recover.mock.callCount(), 1);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("旧安装器路径存在时优先使用当前 npm 包随附的交互工具", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-interactive-current-tools-"));
  const old = join(root, "install"), current = join(root, "agent-bridge-aun", "dist", "agent-bridge-install"), previousArgv = process.argv[1], previousRoot = process.env.AGENT_BRIDGE_INSTALL_ROOT;
  const captured = join(root, "selected.json");
  try {
    for (const [tools, pid] of [[old, 43213], [current, 43214]] as const) {
      await mkdir(join(tools, "node"), { recursive: true });
      await writeFile(join(tools, "windows-host.exe"), "fixture");
      await writeFile(join(tools, "node", "common.js"), `exports.paths = install => ({install,state:${JSON.stringify(root)},node:process.execPath,host:install+'/windows-host.exe'});`);
      await writeFile(join(tools, "node", "desktop-process.js"), `exports.launchDesktopProcess = async (context, spec) => { require('node:fs').writeFileSync(${JSON.stringify(captured)}, JSON.stringify({context,spec})); return {pid:${pid},exitPath:${JSON.stringify(join(root, "exit.json"))}}; }`);
    }
    await mkdir(join(old, "runtime"), { recursive: true }); await writeFile(join(old, "runtime", "node.exe"), "runtime");
    process.argv[1] = join(root, "agent-bridge-aun", "dist", "src-ts", "cli.js");
    process.env.AGENT_BRIDGE_INSTALL_ROOT = old;
    const child = await (await isolatedDesktopTools(root)).launchWindowsDesktopInteractive("C:\\Program Files\\WorkBuddy\\WorkBuddy.exe", [], {}, ["WORKBUDDY_USER_DATA_DIR"]);
    const selected = JSON.parse(await readFile(captured, "utf8"));
    assert.deepEqual(selected.spec.unsetEnv, ["WORKBUDDY_USER_DATA_DIR"]);
    assert.equal(selected.spec.executable, "C:\\Program Files\\WorkBuddy\\WorkBuddy.exe");
    assert.equal(selected.context.install, old);
    assert.equal(selected.context.node, join(old, "runtime", "node.exe"));
    assert.equal(selected.context.host, join(current, "windows-host.exe"));
    assert.equal(child.pid, 43214);
  } finally {
    process.argv[1] = previousArgv;
    if (previousRoot === undefined) delete process.env.AGENT_BRIDGE_INSTALL_ROOT; else process.env.AGENT_BRIDGE_INSTALL_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows 桌面恢复选交互会话启动器并保留 CDP 参数", async t => {
  const previousPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const launches: Array<{ executable: string; args: string[] }> = [], owned: number[] = [];
  t.mock.method(desktop, "prepareDesktopPort", async () => 19399);
  t.mock.method(desktop, "launchWindowsDesktopInteractive", async (executable: string, args: string[]) => {
    launches.push({ executable, args }); return { pid: 7234, exitCode: null, signalCode: null, unref() {} };
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const result = await recoverDesktop({ executable: "C:\\Program Files\\Doubao\\app\\Doubao.exe", preferredPort: 9227,
      args: port => [`--remote-debugging-port=${port}`], connect: async () => "CDP 已连接", timeoutMs: 1000,
      onProcess: child => { if (child) owned.push(child.pid!); } });
    assert.equal(result, "CDP 已连接");
    assert.deepEqual(launches, [{ executable: "C:\\Program Files\\Doubao\\app\\Doubao.exe", args: ["--remote-debugging-port=19399"] }]);
    assert.deepEqual(owned, [7234]);
  } finally { Object.defineProperty(process, "platform", previousPlatform); }
});

test("Windows 缺少交互启动组件时，在终止原客户端前拒绝恢复", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.mock.method(desktop, "assertWindowsDesktopInteractiveAvailable", () => { throw new Error("交互启动组件不存在"); });
  const terminate = t.mock.method(desktop, "terminateOwnedProcess", async () => {});
  const prepare = t.mock.method(desktop, "prepareDesktopPort", async () => 9227);
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await assert.rejects(recoverDesktop({ executable: "Doubao.exe", preferredPort: 9227, args: () => [], connect: async () => {}, timeoutMs: 1000,
      ownedProcess: { pid: 7234, exitCode: null, signalCode: null, unref() {} }, onProcess() {} }), /交互启动组件不存在/);
    assert.equal(terminate.mock.callCount(), 0); assert.equal(prepare.mock.callCount(), 0);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("DSH 检测兼容 NEXT 新名称、旧配置失效和旧版安装", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-next-discovery-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const before = process.env.DSH_INSTALL_DIR;
  const next = join(root, "DSH NEXT.exe"), legacy = join(root, "DeepSeek Harness.exe");
  let registered: string | undefined;
  const run = async (_file: string, args: string[]) => {
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    return { stdout: registered && script.includes("$target='DSH NEXT.exe'") ? registered : "" };
  };
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.DSH_INSTALL_DIR = root;
    await writeFile(next, "测试程序");
    assert.equal(await findWindowsExecutable("DeepSeek Harness.exe", undefined, run), next);
    assert.equal(await findWindowsExecutable("DeepSeek Harness.exe", legacy, run), next);
    registered = next;
    await writeFile(legacy, "测试程序");
    assert.equal(await findWindowsExecutable("DeepSeek Harness.exe", undefined, run), next);
    assert.equal(await findWindowsExecutable("DeepSeek Harness.exe", legacy, run), legacy);
    registered = undefined;
    await rm(next);
    assert.equal(await findWindowsExecutable("DeepSeek Harness.exe", undefined, run), legacy);
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (before === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});

test("DSH 安装版本使用文件版本保留 next 和 rc 渠道，不使用四段产品版本", async () => {
  for (const [name, version] of [["DSH NEXT.exe", "2.0.24-next"], ["DeepSeek Harness.exe", "0.2.2-rc.5"]]) {
    const run = async (_file: string, args: string[]) => {
      const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
      assert.match(script, /VersionInfo.FileVersion/);
      return { stdout: `${version}\r\n` };
    };
    assert.equal(await readWindowsExecutableVersion(name, "win32", run), version);
  }
});

test("安装版本扫描仅读取产品元数据，保留完整构建号并隐藏窗口", async () => {
  let calls = 0;
  const run = async (file: string, args: string[], options?: { timeout?: number; windowsHide?: boolean }) => {
    calls++;
    assert.equal(file, "powershell.exe");
    assert.equal(options?.windowsHide, true);
    assert.equal(options?.timeout, 10_000);
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    assert.match(script, /Get-Item -LiteralPath/);
    assert.match(script, /VersionInfo.ProductVersion/);
    assert.doesNotMatch(script, /Start-Process|Stop-Process|npm/);
    return { stdout: "2.1.0-26111801\r\n" };
  };
  assert.equal(await readWindowsExecutableVersion("QwenWorkCN.exe", "win32", run), "2.1.0-26111801");
  assert.equal(await readWindowsExecutableVersion("QwenWorkCN.exe", "linux", run), undefined);
  assert.equal(calls, 1);
  assert.equal(await readWindowsExecutableVersion("QwenWorkCN.exe", "win32", async () => ({ stdout: "" })), undefined);
});

test("桌面恢复识别多层连接错误且循环 cause 不会阻塞", () => {
  const refused = Object.assign(new Error("拒绝连接"), { code: "ECONNREFUSED" });
  assert.equal(errorHasCode(new Error("CDP 失败", { cause: new TypeError("fetch failed", { cause: refused }) }), "ECONNREFUSED"), true);
  const cyclic = new Error("页面错误") as Error & { cause?: unknown };
  cyclic.cause = cyclic;
  assert.equal(errorHasCode(cyclic, "ECONNREFUSED"), false);
});

test("桌面明确重新分配端口时跳过仍然空闲的旧端口", async () => {
  const original = await selectDesktopPort(19329);
  const selected = await selectDesktopPort(original, true);
  assert.notEqual(selected, original);
  assert.ok(selected > 0 && selected <= 65535);
  assert.equal(await selectDesktopPort(selected), selected);
});

test("按可执行文件完整路径检查 Windows 桌面进程", async () => {
  let command = "";
  const run = async (_file: string, args: string[]) => {
    command = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    return { stdout: "true\n" };
  };
  assert.equal(await isWindowsExecutableRunning("C:\\Programs\\DeepSeek Harness.exe", "win32", run), true);
  assert.match(command, /\$_.ExecutablePath -ieq \$target/);
  assert.equal(await isWindowsExecutableRunning("DeepSeek Harness.exe", "win32", async () => ({ stdout: "false\r\n" })), false);
  await assert.rejects(isWindowsExecutableRunning("DeepSeek Harness.exe", "win32", async () => ({ stdout: "" })), /无法确认桌面进程状态/);
  assert.equal(await isWindowsExecutableRunning("DeepSeek Harness.exe", "linux", run), false);
});

test("Windows 的 WorkBuddy 启动器退出后仍识别同安装目录的版本进程", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-launcher-"));
  const directory = join(root, "installed", "versions", "5.12.3");
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(directory, { recursive: true });
    const executable = join(directory, "WorkBuddy-app.exe");
    await copyFile(process.execPath, executable);
    child = spawn(executable, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { child!.once("spawn", resolve); child!.once("error", reject); });
    assert.equal(await isWindowsExecutableRunning(join(root, "installed", "WorkBuddy.exe")), true);
    assert.equal(await isWindowsExecutableRunning(join(root, "installed", "WorkBuddyAI.exe")), true);
    assert.equal(await isWindowsExecutableRunning(join(root, "other", "WorkBuddy.exe")), false);
  } finally {
    if (child) {
      const exited = new Promise<void>(resolve => child!.once("exit", () => resolve()));
      child.kill();
      if (child.exitCode === null && child.signalCode === null) await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("桌面程序发现支持版本子目录和安装器子目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-launch-"));
  try {
    const qwen = join(root, "Program Files", "qwwork", "QwenWorkCN", "1.2.5", "QwenWorkCN.exe");
    const doubao = join(root, "Program Files", "doubao", "app", "Doubao.exe");
    await mkdir(join(root, "Program Files", "qwwork", "QwenWorkCN", "1.2.5"), { recursive: true });
    await mkdir(join(root, "Program Files", "doubao", "app"), { recursive: true });
    await writeFile(qwen, ""); await writeFile(doubao, "");
    assert.equal(await findExecutableInTree(root, "QwenWorkCN.exe", /qwen|qwwork/i, 5), qwen);
    assert.equal(await findExecutableInTree(root, "Doubao.exe", /doubao/i, 5), doubao);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("桌面 CDP 端口已占用时分配另一个空闲端口", async () => {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const selected = await selectDesktopPort(address.port);
    assert.notEqual(selected, address.port);
    assert.equal(await selectDesktopPort(selected), selected);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("启动桥接桌面前清理旧实例，并在端口仍被占用时选择新端口", async () => {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const cleaned: string[] = [];
    const result = await prepareDesktopPort("WorkBuddyAI.exe", address.port, "win32", async () => { cleaned.push("done"); return [321]; });
    assert.notEqual(result, address.port);
    assert.deepEqual(cleaned, ["done"]);
    assert.equal(server.listening, true);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


test("豆包自动发现支持 LOCALAPPDATA 下的用户安装目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-localappdata-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  try {
    const application = join(root, "Doubao", "Application");
    const executable = join(application, "app", "Doubao.exe");
    await mkdir(join(application, "app"), { recursive: true });
    await writeFile(join(application, "Doubao.exe"), "");
    await writeFile(executable, "");
    process.env.LOCALAPPDATA = root;
    Object.defineProperty(process, "platform", { value: "win32" });
    const unregistered = async () => ({ stdout: "" });
    assert.equal(await findWindowsExecutable("Doubao.exe", undefined, unregistered), executable);
    assert.equal(await findWindowsExecutable("Doubao.exe", join(root, "missing", "Doubao.exe"), unregistered), executable);
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    await rm(root, { recursive: true, force: true });
  }
});

test("桌面程序发现优先选择较新的版本目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-launch-versions-"));
  try {
    const oldPath = join(root, "Program Files", "QwenWorkCN", "1.2.5", "QwenWorkCN.exe");
    const middlePath = join(root, "Program Files", "QwenWorkCN", "1.2.10", "QwenWorkCN.exe");
    const newPath = join(root, "Program Files", "QwenWorkCN", "1.3.0-26101601", "QwenWorkCN.exe");
    await mkdir(join(root, "Program Files", "QwenWorkCN", "1.2.5"), { recursive: true });
    await mkdir(join(root, "Program Files", "QwenWorkCN", "1.2.10"), { recursive: true });
    await mkdir(join(root, "Program Files", "QwenWorkCN", "1.3.0-26101601"), { recursive: true });
    await writeFile(oldPath, ""); await writeFile(middlePath, ""); await writeFile(newPath, "");
    assert.equal(await findExecutableInTree(root, "QwenWorkCN.exe", /qwen|qwwork/i, 6), newPath);
    await rm(newPath);
    assert.equal(await findExecutableInTree(root, "QwenWorkCN.exe", /qwen|qwwork/i, 6), middlePath);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("千问配置版本路径在旧版保留或删除后均能发现新版，固定路径继续优先", async () => {
  const root = await mkdtemp(join(tmpdir(), "qwen-upgrade-"));
  try {
    const oldPath = join(root, "1.2.5-26090101", "QwenWorkCN.exe");
    const newPath = join(root, "1.2.10-26101601", "QwenWorkCN.exe");
    await mkdir(join(root, "1.2.5-26090101"));
    await mkdir(join(root, "1.2.10-26101601"));
    await writeFile(oldPath, ""); await writeFile(newPath, "");
    assert.equal(await findWindowsExecutable("QwenWorkCN.exe", oldPath), newPath);
    await rm(oldPath);
    assert.equal(await findWindowsExecutable("QwenWorkCN.exe", oldPath), newPath);
    const customPath = join(root, "QwenWorkCN.exe");
    await writeFile(customPath, "");
    assert.equal(await findWindowsExecutable("QwenWorkCN.exe", customPath), customPath);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("启动桌面程序后持续重试连接直至成功", async () => {
  let launches = 0, attempts = 0;
  const result = await launchAndWait("client.exe", ["--remote-debugging-port=9228"], async () => {
    attempts++;
    if (attempts < 3) throw new Error("ECONNREFUSED");
    return "connected";
  }, 1000, (_file, args) => { launches++; assert.deepEqual(args, ["--remote-debugging-port=9228"]); return { unref() {} }; });
  assert.equal(result, "connected");
  assert.equal(launches, 1);
  assert.equal(attempts, 3);
});

test("启动桌面程序时使用当前显示器对应的 IBus 会话总线", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-ibus-"));
  try {
    await mkdir(join(root, ".config", "ibus", "bus"), { recursive: true });
    await writeFile(join(root, ".config", "ibus", "bus", "aaa-unix-10"), "IBUS_ADDRESS=unix:path=/tmp/stale-ibus\nIBUS_DAEMON_PID=122\n");
    await writeFile(join(root, ".config", "ibus", "bus", "machine-unix-73"), "IBUS_ADDRESS=unix:path=/tmp/ibus-session\nIBUS_DAEMON_PID=123\n");
    const env = desktopLaunchEnvironment({ HOME: root, DISPLAY: ":73.0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1001/bus" }, path => {
      if (path.endsWith("aaa-unix-10")) return "IBUS_ADDRESS=unix:path=/tmp/stale-ibus\nIBUS_DAEMON_PID=122\n";
      if (path === "/proc/122/environ") throw Object.assign(new Error("not running"), { code: "ENOENT" });
      if (path.endsWith("machine-unix-73")) return "IBUS_ADDRESS=unix:path=/tmp/ibus-session\nIBUS_DAEMON_PID=123\n";
      if (path === "/proc/123/environ") return "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/desktop-session\0DISPLAY=:73.0\0";
      throw new Error(`unexpected read: ${path}`);
    });
    assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/desktop-session");
    assert.equal(env.IBUS_ADDRESS, "unix:path=/tmp/ibus-session");
    assert.equal(env.GTK_IM_MODULE, "ibus");
    assert.equal(env.XMODIFIERS, "@im=ibus");
    const serviceEnv = desktopLaunchEnvironment({ HOME: root, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1001/bus" }, path => {
      if (path.endsWith("aaa-unix-10")) return "IBUS_ADDRESS=unix:path=/tmp/stale-ibus\nIBUS_DAEMON_PID=122\n";
      if (path === "/proc/122/environ") throw Object.assign(new Error("not running"), { code: "ENOENT" });
      if (path.endsWith("machine-unix-73")) return "IBUS_ADDRESS=unix:path=/tmp/ibus-session\nIBUS_DAEMON_PID=123\n";
      if (path === "/proc/123/environ") return "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/desktop-session\0DISPLAY=:73.0\0";
      throw new Error(`unexpected read: ${path}`);
    });
    assert.equal(serviceEnv.DISPLAY, ":73.0");
    assert.equal(serviceEnv.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/desktop-session");
    const staleDisplayEnv = desktopLaunchEnvironment({ HOME: root, DISPLAY: ":10", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1001/bus" }, path => {
      if (path.endsWith("aaa-unix-10")) return "IBUS_ADDRESS=unix:path=/tmp/stale-ibus\nIBUS_DAEMON_PID=122\n";
      if (path === "/proc/122/environ") throw Object.assign(new Error("not running"), { code: "ENOENT" });
      if (path.endsWith("machine-unix-73")) return "IBUS_ADDRESS=unix:path=/tmp/ibus-session\nIBUS_DAEMON_PID=123\n";
      if (path === "/proc/123/environ") return "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/desktop-session\0DISPLAY=:73.0\0";
      throw new Error(`unexpected read: ${path}`);
    });
    assert.equal(staleDisplayEnv.DISPLAY, ":73.0");
    assert.equal(staleDisplayEnv.IBUS_ADDRESS, "unix:path=/tmp/ibus-session");
    assert.equal(staleDisplayEnv.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/desktop-session");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("结束桌面程序时只按插件保存的 PID 结束进程树", async () => {
  const calls: Array<{ file: string; args: string[] }> = [];
  await terminateOwnedProcess({ pid: 3210, exitCode: null, signalCode: null, unref() {} }, "win32", async (file, args) => { calls.push({ file, args }); });
  await terminateOwnedProcess(undefined, "win32", async (file, args) => { calls.push({ file, args }); });
  assert.deepEqual(calls, [{ file: "taskkill.exe", args: ["/PID", "3210", "/T", "/F"] }]);
});

test("退出进程失败必须报告原因，退出竞争中已正常结束则成功", async () => {
  const child = { pid: 3210, exitCode: null as number | null, signalCode: null, unref() {} };
  await assert.rejects(terminateOwnedProcess(child, "win32", async () => { throw new Error("拒绝访问进程"); }), /拒绝访问进程/);
  await terminateOwnedProcess(child, "win32", async () => { child.exitCode = 0; throw new Error("进程已经结束"); });
});

test("清理重复桌面实例时保留有效 CDP 端口对应的进程树", async () => {
  let script = "";
  const processIds = await terminateWindowsDesktop("C:\\Programs\\Doubao\\Doubao.exe", 9227, "win32", async (_file, args) => {
    script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
    return { stdout: "[3210]" };
  });
  assert.deepEqual(processIds, [3210]);
  assert.match(script, /Get-NetTCPConnection/);
  assert.match(script, /LocalPort 9227/);
  assert.match(script, /保留有效 CDP/);
});

test("Windows 桌面清理覆盖无 CDP 参数的旧主进程并排除渲染进程", async () => {
  let script = "";
  await terminateWindowsDesktop("C:\\Programs\\WorkBuddy\\WorkBuddy.exe", undefined, "win32", async (_file, args) => {
    script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
    return { stdout: "[]" };
  });
  assert.match(script, /\.CommandLine/);
  assert.match(script, /remote-debugging/);
  assert.match(script, /\$mainCommand = .*\.StartsWith/);
  assert.match(script, /\[char\]92/);
  assert.match(script, /--type\(\?:=\| \)/);
  assert.doesNotMatch(script, /--type\(\?:=\|s\)/);
  assert.match(script, /browser-extension-relay-worker/);
  assert.doesNotMatch(script, /\$isQwen/);
});

for (const fileName of ["WorkBuddy.exe", "QwenWorkCN.exe", "DeepSeek Harness.exe", "Doubao.exe", "ZCode.exe", "ChatGPT.exe"]) test(`${fileName} 保留有效 CDP 时只清理 Remote 重复实例`, async () => {
  let script = "";
  await terminateWindowsDesktop(`C:\\Programs\\Client\\${fileName}`, 9229, "win32", async (_file, args) => {
    script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
    return { stdout: "[]" };
  });
  assert.match(script, /\$roots = @\(\$roots \| Where-Object/);
  assert.match(script, /\$roots = @\(\$roots \| Where-Object \{ \$_\.ProcessId -ne \$keepRoot\.ProcessId -and \(\[string\]\$_.CommandLine\) -match '\(\?i\)--remote-debugging-\(port\|address\)' \}\)/);
});

test("千问新版路径检查和清理同时识别同安装目录的旧版本主进程", async () => {
  let checked = "", cleaned = "";
  assert.equal(await isWindowsExecutableRunning("C:\\Programs\\QwenWorkCN\\2.6.2-26121502\\QwenWorkCN.exe", "win32", async (_file, args) => {
    checked = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    return { stdout: checked.includes("$qwenRoot") ? "true" : "false" };
  }), true);
  await terminateWindowsDesktop("C:\\Programs\\QwenWorkCN\\2.6.2-26121502\\QwenWorkCN.exe", undefined, "win32", async (_file, args) => {
    cleaned = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    return { stdout: "[]" };
  });
  for (const script of [checked, cleaned]) {
    assert.match(script, /\$qwenRoot/);
    assert.match(script, /GetDirectoryName\(\[IO.Path\]::GetDirectoryName\(\$_\.ExecutablePath\)\)/);
    assert.match(script, /Name -ieq 'QwenWorkCN\.exe'/);
  }
});

test("Windows 千问跨版本恢复只清理同安装位置的主进程", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "qwen-version-process-"));
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const paths = [
      join(root, "installed", "2.5.2-26120904", "QwenWorkCN.exe"),
      join(root, "other", "2.5.2-26120904", "QwenWorkCN.exe"),
      join(root, "installed", "helpers", "QwenWorkCN.exe"),
    ];
    for (const file of paths) {
      await mkdir(dirname(file), { recursive: true });
      await copyFile(process.execPath, file);
      const child = spawn(file, ["-e", "setInterval(() => {}, 60000)"], { windowsHide: true, stdio: "ignore" });
      children.push(child);
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    }
    const updated = join(root, "installed", "2.6.2-26121502", "QwenWorkCN.exe");
    assert.equal(await isWindowsExecutableRunning(updated), true);
    assert.equal(await isWindowsExecutableRunning(join(root, "unrelated", "2.6.2-26121502", "QwenWorkCN.exe")), false);
    assert.deepEqual(await terminateWindowsDesktop(updated), [children[0].pid]);
    assert.equal(await isWindowsExecutableRunning(updated), false);
    for (const child of children.slice(1)) process.kill(child.pid!, 0);
  } finally {
    for (const child of children) await terminateOwnedProcess(child);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("Codex 清理匹配桌面主进程参数但排除 CLI 子命令，并报告跨用户权限阻塞", async () => {
  let script = "";
  await terminateWindowsDesktop("C:\\Users\\xbox\\AppData\\Local\\OpenAI\\Codex\\bin\\codex.exe", undefined, "win32", async (_file, args) => {
    script = Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
    return { stdout: "[]" };
  });
  assert.match(script, /\$mainCommand/);
  assert.match(script, /\$codexDesktopCommand = -not \$isCodex -or \(\$mainCommand -and/);
  assert.doesNotMatch(script, /\$isDoubao -or \$isCodex/);
  assert.match(script, /app-server\|exec\|resume\|mcp-server\|--headless/);
  assert.match(script, /GetOwnerSid/);
  assert.match(script, /其它 Windows 用户/);
  assert.match(script, /PID=/);
  assert.match(script, /taskkill.*错误/);
});

test("Windows 重启诊断执行真实 PowerShell，主进程参数、CLI 排除与权限错误分别验证", { skip: process.platform !== "win32" }, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile), executable = join(tmpdir(), "bridge-cdp-fixture", "codex.exe");
  for (const mode of ["desktop", "cli", "foreign", "denied", "exiting"]) {
    const invoke = () => terminateWindowsDesktop(executable, undefined, "win32", async (_file, args) => {
      const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
      // 只执行进程选择和诊断逻辑；所有进程查询与终止均由固定样本替代。
      const fixture = `
$sample = [pscustomobject]@{ ProcessId=987654; ParentProcessId=1; CreationDate=[datetime]'2026-12-16'; ExecutablePath='${executable.replace(/'/g, "''")}'; Name='codex.exe'; CommandLine='"${executable.replace(/'/g, "''")}" ${mode === "cli" ? "exec" : "--user-data-dir desktop-profile"}' }
function Get-CimInstance { param($ClassName,$Filter); $sample }
function Invoke-CimMethod { param($InputObject,$MethodName,$ErrorAction); [pscustomobject]@{ ReturnValue=0; Sid=${mode === "foreign" ? "'S-1-0-0'" : "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"} } }
function taskkill.exe { ${mode === "denied" ? "Write-Error '拒绝访问'; $global:LASTEXITCODE=5" : mode === "exiting" ? "$global:LASTEXITCODE=255" : "$script:stopped=$true; $global:LASTEXITCODE=0"} }
function Get-Process { param($Id,$ErrorAction); if (-not $script:stopped) { $process=[pscustomobject]@{ Id=987654 }; $process | Add-Member ScriptMethod WaitForExit { param($timeout); ${mode === "exiting" ? "$script:stopped=$true; return $true" : "return $false"} }; $process } }
`;
      return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(fixture + script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true });
    });
    if (mode === "foreign") await assert.rejects(invoke(), /其它 Windows 用户.*PID=987654/);
    else if (mode === "denied") await assert.rejects(invoke(), /PID=987654.*退出码=5.*拒绝访问/s);
    else assert.deepEqual(await invoke(), mode === "cli" ? [] : [987654]);
  }
});

test("管理式启动沿用客户端默认用户目录并记录本次启动进程", async () => {
  let ownedPid: number | undefined;
  let launchArgs: string[] = [];
  const result = await (await import("../src-ts/plugins/desktop-launch")).launchManagedAndWait("client.exe", ["--remote-debugging-port=9229"], async () => "connected", 1000, child => { ownedPid = child?.pid; }, (_file, args) => { launchArgs = args; return { pid: 4567, exitCode: null, signalCode: null, unref() {} }; });
  assert.equal(result, "connected");
  assert.equal(ownedPid, 4567);
  assert.deepEqual(launchArgs, ["--remote-debugging-port=9229"]);
});

test("同步启动器在微任务中发出 spawn 时仍先安装事件监听", { timeout: 1000 }, async () => {
  const { EventEmitter } = await import("node:events");
  const child = new EventEmitter() as any;
  Object.assign(child, { pid: 4568, exitCode: null, signalCode: null, unref() {} });
  let connected = false;
  const result = await desktop.launchManagedAndWait("client.exe", [], async () => {
    assert.equal(connected, true, "必须先观察到 spawn 再开始 CDP 连接");
    return "connected";
  }, 1000, () => {}, () => {
    queueMicrotask(() => { connected = true; child.emit("spawn"); });
    return child;
  });
  assert.equal(result, "connected");
});

test("管理式启动把 spawn 异步错误转成可捕获异常并清理归属", async () => {
  let owned: number | undefined;
  await assert.rejects(
    () => import("../src-ts/plugins/desktop-launch").then(({ launchManagedAndWait }) => launchManagedAndWait(join(tmpdir(), `missing-desktop-${Date.now()}.exe`), [], async () => { throw new Error("仍在连接"); }, 400, process => { owned = process?.pid; })),
    error => (error as NodeJS.ErrnoException).code === "ENOENT",
  );
  assert.equal(owned, undefined);
});

test("取消桌面启动会结束刚创建的子进程并停止 CDP 重试", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const controller = new AbortController();
  const tracked: Array<number | undefined> = [];
  let connecting!: () => void;
  const entered = new Promise<void>(resolve => { connecting = resolve; });
  const launching = (await import("../src-ts/plugins/desktop-launch")).launchManagedAndWait("unused", [], async () => {
    connecting();
    return new Promise<string>(() => {});
  }, 30_000, process => { tracked.push(process?.pid); if (process?.pid) child.ref(); }, () => child, controller.signal);
  await entered;
  controller.abort(new Error("ABWeb 停止桌面启动"));
  await assert.rejects(launching, /ABWeb 停止桌面启动/);
  await new Promise<void>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once("exit", () => resolve());
    child.once("error", reject);
    setTimeout(() => reject(new Error("桌面启动子进程没有退出")), 2_000).unref();
  });
  assert.deepEqual(tracked, [child.pid, undefined]);
});

test("等待异步启动回执期间取消，回执到达后清理进程且不执行 CDP 连接", async () => {
  const controller = new AbortController(), owned: Array<number | undefined> = [];
  let child: ReturnType<typeof spawn> | undefined, connects = 0;
  const launching = desktop.launchManagedAndWait("unused", [], async () => { connects++; }, 1000, process => { owned.push(process?.pid); if (process?.pid) child!.ref(); }, async () => {
    controller.abort(new Error("启动回执前取消"));
    child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { child!.once("spawn", resolve); child!.once("error", reject); });
    return child;
  }, controller.signal);
  await assert.rejects(launching, /启动回执前取消/);
  assert.equal(connects, 0); assert.deepEqual(owned, [child!.pid, undefined]);
  await new Promise<void>(resolve => { if (child!.exitCode !== null || child!.signalCode !== null) resolve(); else child!.once("exit", () => resolve()); });
});

test("预先取消的桌面启动不会创建进程或执行连接", async () => {
  const { launchManagedAndWait, waitFor } = await import("../src-ts/plugins/desktop-launch");
  const signal = AbortSignal.abort(new Error("已停止"));
  let calls = 0;
  await assert.rejects(waitFor(async () => { calls++; }, 100, 1, signal), /已停止/);
  await assert.rejects(launchManagedAndWait("unused", [], async () => { calls++; }, 100, () => { calls++; }, () => { throw new Error("不得创建进程"); }, signal), /已停止/);
  assert.equal(calls, 0);
});

test("使用客户端原有用户目录时，管理式启动不覆盖用户数据目录", async () => {
  const { launchManagedAndWait } = await import("../src-ts/plugins/desktop-launch");
  let args: string[] = [];
  const result = await launchManagedAndWait("WorkBuddyAI.exe", ["--remote-debugging-port=9229"], async () => "connected", 1000, () => {}, (_file, argv) => {
    args = argv;
    return { pid: 1234, exitCode: null, signalCode: null, unref() {} };
  });
  assert.equal(result, "connected");
  assert.deepEqual(args, ["--remote-debugging-port=9229"]);
});

for (const exitedLauncher of [false, true]) test(`Windows ${exitedLauncher ? "启动器已退出但" : ""}已有客户端未开放 CDP 时清理并使用后台分配端口恢复`, async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const calls: string[] = [];
  t.mock.method(desktop, "isWindowsExecutableRunning", async () => true);
  t.mock.method(desktop, "terminateOwnedProcess", async () => { calls.push("清理已退出启动器"); });
  t.mock.method(desktop, "prepareDesktopPort", async () => { calls.push("清理旧实例并分配端口"); return 19399; });
  t.mock.method(desktop, "launchManagedAndWait", async (_file: string, args: string[], connect: () => Promise<string>) => {
    assert.deepEqual(args, ["--remote-debugging-port=19399"]);
    calls.push("带新端口启动");
    return connect();
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    assert.equal(await recoverDesktop({
      executable: "client.exe", preferredPort: 9229, args: port => [`--remote-debugging-port=${port}`],
      ownedProcess: exitedLauncher ? { pid: 1234, exitCode: 0, signalCode: null, unref() {} } : undefined,
      beforeLaunch: port => { assert.equal(port, 19399); calls.push("同步实际端口"); },
      connect: async () => "已恢复连接", timeoutMs: 1000, onProcess() {},
    }), "已恢复连接");
    assert.deepEqual(calls, [...(exitedLauncher ? ["清理已退出启动器"] : []), "清理旧实例并分配端口", "同步实际端口", "带新端口启动"]);
  } finally { Object.defineProperty(process, "platform", platform); }
});

for (const fileName of ["WorkBuddyAI.exe", "QwenWorkCN.exe", "DeepSeek Harness.exe", "Doubao.exe", "ZCode.exe", "ChatGPT.exe"]) test(`Windows 清理 ${fileName} 保留有效 CDP 进程树，并拒绝无关端口归属`, { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-kill-desktop-"));
  const children: ReturnType<typeof spawn>[] = [];
  try {
    for (const folder of ["selected", "other"]) {
      await mkdir(join(root, folder));
      await copyFile(process.execPath, join(root, folder, fileName));
    }
    const executable = join(root, "selected", fileName);
    const listener = "const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => process.send({ port: s.address().port, pid: process.pid }));";
    const parent = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(listener)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); child.once('message', value => process.send(value));`;
    let active: { port: number; pid: number } | undefined;
    let otherPort = 0;
    const fixtures: Array<[string, string, string[]]> = [
      [executable, parent, ["--remote-debugging-port=9227"]],
      [executable, "setInterval(() => {}, 60000)", ["--remote-debugging-port=9228"]],
      // 不传任何参数的旧主进程从标准输入等待，真实命令行仅有可执行文件。
      [executable, "", []],
      [join(root, "other", fileName), listener, []],
      [executable, "setInterval(() => {}, 60000)", ["--type=renderer"]],
      [executable, "setInterval(() => {}, 60000)", ["browser-extension-relay-worker"]],
      [executable, "setInterval(() => {}, 60000)", fileName === "Doubao.exe" ? ["--registry-web-browser", "--start_time=1796803426811"] : []],
    ];
    for (const [file, script, extraArgs] of fixtures) {
      const child = spawn(file, script ? ["-e", script, "--", ...extraArgs] : [], { windowsHide: true, stdio: [script ? "ignore" : "pipe", "ignore", "ignore", "ipc"] });
      children.push(child);
      const listening = !script || script === "setInterval(() => {}, 60000)" ? undefined : new Promise<{ port: number; pid: number }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("测试监听端口启动超时")), 10_000);
        child.once("message", value => { clearTimeout(timer); resolve(value as { port: number; pid: number }); });
      });
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      if (listening) {
        const value = await listening;
        if (file === executable) active = value;
        else otherPort = value.port;
      }
    }
    assert.ok(active);
    assert.deepEqual(await terminateWindowsDesktop(executable, otherPort), []);
    for (const child of children) process.kill(child.pid!, 0);
    const ordinary = [children[2].pid!, children[6].pid!];
    const preserved = ordinary;
    const expected = [children[1].pid!];
    assert.deepEqual((await terminateWindowsDesktop(executable, active.port)).sort(), expected.sort());
    for (const pid of [children[0].pid!, active.pid, children[3].pid!, children[4].pid!, children[5].pid!, ...preserved]) process.kill(pid, 0);
    assert.deepEqual(await terminateWindowsDesktop(executable, active.port), []);
    const pids = await terminateWindowsDesktop(executable);
    assert.deepEqual(pids.sort(), [children[0].pid!, ...preserved].sort());
    for (const pid of [children[3].pid!, children[4].pid!, children[5].pid!]) process.kill(pid, 0);
    assert.deepEqual(await terminateWindowsDesktop(executable), []);
  } finally {
    for (const child of children) await terminateOwnedProcess(child);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("ChatGPT 可执行文件支持显式配置路径", async () => {
  const root = await mkdtemp(join(tmpdir(), "chatgpt-executable-"));
  try {
    const executable = join(root, "ChatGPT.exe");
    await writeFile(executable, "");
    assert.equal(await (await import("../src-ts/plugins/desktop-launch")).findChatgptExecutable(executable), executable);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包模糊查找版本目录，升级后自动避开旧版和上层启动器", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-upgrade-"));
  try {
    const launcher = join(root, "Doubao.exe");
    const oldPath = join(root, "app-2.32.6", "Doubao.exe");
    const newPath = join(root, "app-2.32.10", "Doubao.exe");
    const app = join(root, "app", "Doubao.exe");
    for (const dir of ["app-2.32.6", "app-2.32.10"]) await mkdir(join(root, dir));
    await mkdir(join(root, "app"));
    for (const file of [launcher, oldPath, newPath, app]) await writeFile(file, "");
    assert.equal(await findWindowsExecutable("Doubao.exe", oldPath), newPath);
    assert.equal(await findWindowsExecutable("Doubao.exe", launcher), newPath);
    await rm(oldPath);
    assert.equal(await findWindowsExecutable("Doubao.exe", oldPath), newPath);
    await rm(newPath);
    assert.equal(await findWindowsExecutable("Doubao.exe", oldPath), app);
    assert.equal(await findExecutableInTree(root, "Doubao.exe", /doubao/i, 3), app);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包旧配置包含版本和 app 两层时仍查找同安装位置的新版", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-nested-upgrade-"));
  try {
    const oldPath = join(root, "2.32.6", "app", "Doubao.exe");
    const newPath = join(root, "v2.32.10", "app", "Doubao.exe");
    await mkdir(join(root, "2.32.6", "app"), { recursive: true });
    await mkdir(join(root, "v2.32.10", "app"), { recursive: true });
    await writeFile(oldPath, ""); await writeFile(newPath, "");
    assert.equal(await findWindowsExecutable("Doubao.exe", oldPath), newPath);
    await rm(oldPath);
    assert.equal(await findWindowsExecutable("Doubao.exe", oldPath), newPath);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包配置指向 launcher 时改用同级实际客户端", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-launcher-upgrade-"));
  try {
    const launcher = join(root, "Doubao_update", "launcher", "Doubao.exe");
    const client = join(root, "Doubao_update", "Doubao.exe");
    await mkdir(join(root, "Doubao_update", "launcher"), { recursive: true });
    await writeFile(launcher, ""); await writeFile(client, "");
    assert.equal(await findWindowsExecutable("Doubao.exe", launcher), client);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包更新目录与旧固定入口同时存在时使用更新后的客户端", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-updated-client-"));
  try {
    const previous = join(root, "Doubao.exe");
    const updated = join(root, "Doubao_update", "Doubao.exe");
    await mkdir(join(root, "Doubao_update"));
    await writeFile(previous, ""); await writeFile(updated, "");
    assert.equal(await findWindowsExecutable("Doubao.exe", previous), updated);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包优先使用注册表或开始菜单路径，并从启动器定位实际客户端", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-system-registration-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const launcher = join(root, "Application", "Doubao.exe");
    const client = join(root, "Application", "app", "Doubao.exe");
    await mkdir(join(root, "Application", "app"), { recursive: true });
    await writeFile(launcher, ""); await writeFile(client, "");
    Object.defineProperty(process, "platform", { value: "win32" });
    const run = async (_file: string, _args: string[]) => ({ stdout: `${launcher}\r\n` });
    assert.equal(await findWindowsExecutable("Doubao.exe", undefined, run), client);
  } finally {
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});

test("ZCode 从安装注册信息或开始菜单发现自定义路径，失效时查当前用户目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-discovery-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previous = process.env.LOCALAPPDATA;
  try {
    const registered = join(root, "自定义应用", "ZCode.exe");
    const fallback = join(root, "Programs", "ZCode", "ZCode.exe");
    await mkdir(join(root, "自定义应用"), { recursive: true });
    await mkdir(join(root, "Programs", "ZCode"), { recursive: true });
    await writeFile(registered, ""); await writeFile(fallback, "");
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.LOCALAPPDATA = root;
    assert.equal(await findWindowsExecutable("ZCode.exe", undefined, async () => ({ stdout: registered })), registered);
    assert.equal(await findWindowsExecutable("ZCode.exe", undefined, async () => ({ stdout: join(root, "已卸载", "ZCode.exe") })), fallback);
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("豆包更新临时目录不覆盖已安装 app 客户端，旧配置可自动恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-installed-client-"));
  try {
    const installed = join(root, "app", "Doubao.exe");
    const staged = join(root, "Doubao_update", "Doubao.exe");
    await mkdir(join(root, "app"));
    await mkdir(join(root, "Doubao_update"));
    await writeFile(installed, "已安装客户端");
    await writeFile(staged, "待应用的更新");
    for (const configured of [join(root, "Doubao.exe"), installed, staged, join(root, "Doubao_update", "launcher", "Doubao.exe")]) {
      assert.equal(await findWindowsExecutable("Doubao.exe", configured), installed);
    }
    assert.equal(await findExecutableInTree(root, "Doubao.exe", /^/, 3), installed);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Windows 端口归属查询不可用时保留所有桌面，不阻止已连接插件升级", { skip: process.platform !== "win32" }, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  for (const owners of ["throw '端口查询不可用'", "return @()", "[pscustomobject]@{OwningProcess=0}", "[pscustomobject]@{OwningProcess=987654}"]) {
    const result = await terminateWindowsDesktop(process.execPath, 9229, "win32", async (_file, args) => {
      const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
      const fixture = `function Get-CimInstance { @() }; function Get-NetTCPConnection { ${owners} }; function taskkill.exe { throw '不允许结束进程' };`;
      return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(fixture + script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true });
    });
    assert.deepEqual(result, []);
  }
});


test("Windows 重启 WorkBuddy 启动器时清理同安装目录中的实际版本主进程", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-restart-version-"));
  const children: ReturnType<typeof spawn>[] = [];
  try {
    for (const directory of ["selected", "other"]) {
      const path = join(root, directory, "versions", "5.13.1", "WorkBuddy-app.exe");
      await mkdir(join(path, ".."), { recursive: true });
      await copyFile(process.execPath, path);
      const child = spawn(path, ["-e", "setInterval(() => {}, 60000)", "--", "workbuddy://task-notification/?sessionId=installer-test"], { stdio: "ignore", windowsHide: true });
      children.push(child);
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    }
    assert.deepEqual(await terminateWindowsDesktop(join(root, "selected", "WorkBuddy.exe")), [children[0].pid]);
    assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
    assert.equal(children[1].exitCode, null);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve())); child.kill(); await exited;
    }));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

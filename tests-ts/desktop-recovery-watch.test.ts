import assert from "node:assert/strict";
import test from "node:test";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";
import * as desktopRuntime from "../src-ts/plugins/desktop-runtime";
import * as workbuddyExecutable from "../src-ts/plugins/workbuddy/executable";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";

test("桌面自动恢复区分端口超时与页面执行超时", () => {
  assert.equal(desktopRuntime.isDesktopCdpUnavailable(new Error("连接失败", { cause: new DOMException("请求超时", "TimeoutError") })), true);
  assert.equal(desktopRuntime.isDesktopCdpUnavailable(new Error("DSH CDP Runtime.evaluate 超时")), false);
});

test("桌面巡检只恢复存在进程且断开的空闲桌面", async t => {
  let running = false, connected = false, busy = false, recoveries = 0;
  t.mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => running);
  const watch = (desktopRuntime as any).startDesktopRecoveryWatch({
    eligible: () => !connected && !busy,
    executable: async () => "desktop.exe",
    enqueue: (work: () => Promise<void>) => work(),
    recover: async () => { recoveries++; connected = true; },
    onError: (error: unknown) => { throw error; },
  });
  try {
    await watch.check();
    assert.equal(recoveries, 0);
    running = true;
    busy = true;
    await watch.check();
    assert.equal(recoveries, 0);
    busy = false;
    await watch.check();
    assert.equal(recoveries, 1);
    await watch.check();
    assert.equal(recoveries, 1);
    await watch.stop();
    connected = false;
    await watch.check();
    assert.equal(recoveries, 1);
  } finally { await watch.stop(); }
});

for (const id of ["dsh", "qwenwork", "doubao", "workbuddy"] as const) {
  test(`${id} 桌面存在且连接断开时自动恢复，关闭时保持离线`, async t => {
    let running = false, connected = false, recoveries = 0, retains = 0, connectionError = "ECONNREFUSED";
    const client: any = {
      connect: async () => { if (!connected) throw Object.assign(new Error(connectionError), { code: connectionError }); },
      close: () => { connected = false; }, connected: () => connected,
      setPort() {}, activeSession: async () => "session",
    };
    t.mock.method(desktopLaunch, "findWindowsExecutable", async () => "desktop.exe");
    t.mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => running);
    t.mock.method(desktopLaunch, "terminateWindowsDesktop", async () => []);
    t.mock.method(workbuddyExecutable, "findExecutable", () => "desktop.exe");
    const plugin: any = id === "dsh" ? new DshPlugin({ client }) : id === "qwenwork" ? new QwenworkPlugin({ client, httpPort: 0 }) : id === "doubao" ? new DoubaoPlugin(client) : new WorkbuddyPlugin({ client });
    const logger = { info() {}, warn() {}, error() {} };
    const config = { transport: "cdp", dailyPoints: false, autoStart: true };
    await plugin.activate({ config, logger, desktopStartup: "connect-only", desktop: {
      supportsAsyncLaunch: true,
      recover: async (request: any) => { recoveries++; await request.beforeLaunch?.(9226); connected = true; await request.connect(); },
      retain: async () => { retains++; },
    } });
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    if (id === "dsh" || id === "workbuddy") plugin.options.client = undefined;
    else plugin.injectedClient = undefined;
    try {
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 0);
      running = true;
      const busyField = id === "dsh" ? "activeRequests" : id === "qwenwork" ? "busy" : "pending";
      plugin[busyField] = id === "qwenwork" ? true : 1;
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 0);
      plugin[busyField] = id === "qwenwork" ? false : 0;
      config.autoStart = false;
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 0);
      config.autoStart = true;
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 1);
      assert.equal(retains, 1);
      assert.equal(connected, true);
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 1);
      connected = false;
      connectionError = id === "doubao" ? "CDP Runtime.evaluate 超时" : id === "dsh" ? "未找到 DSH 桌面会话页" : "CDP 页面未就绪";
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 1);
      connectionError = "ETIMEDOUT";
      await plugin.recoveryWatch.check();
      assert.equal(recoveries, 2);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      await plugin.deactivate("stop");
    }
  });
}

test("桌面巡检在排队期间变忙时不重启", async t => {
  let busy = false, recoveries = 0, failures = 0;
  const running = t.mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => { if (busy) throw new Error("检测失败"); return true; });
  const watch = (desktopRuntime as any).startDesktopRecoveryWatch({
    eligible: () => !busy,
    executable: async () => "desktop.exe",
    enqueue: async (work: () => Promise<void>) => { busy = true; await work(); },
    recover: async () => { recoveries++; },
    onError: () => { failures++; },
  });
  try {
    await watch.check();
    assert.equal(running.mock.callCount(), 0);
    assert.equal(recoveries, 0);
    busy = false;
    watch.stop();
    await watch.check();
    assert.equal(recoveries, 0);
    assert.equal(failures, 0);
  } finally { await watch.stop(); }
});

test("桌面进程检测失败时记录错误，不重启", async t => {
  let failures = 0, recoveries = 0;
  t.mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => { throw new Error("进程检测失败"); });
  const watch = (desktopRuntime as any).startDesktopRecoveryWatch({
    eligible: () => true,
    executable: async () => "desktop.exe",
    enqueue: (work: () => Promise<void>) => work(),
    recover: async () => { recoveries++; },
    onError: () => { failures++; },
  });
  try {
    await watch.check();
    assert.equal(failures, 1);
    assert.equal(recoveries, 0);
  } finally { await watch.stop(); }
});

test("停用巡检会等待在途检测并阻止恢复", async t => {
  let finishDetection!: (value: boolean) => void;
  let recoveries = 0;
  t.mock.method(desktopLaunch, "isWindowsExecutableRunning", () => new Promise(resolve => { finishDetection = resolve; }));
  const watch = (desktopRuntime as any).startDesktopRecoveryWatch({
    eligible: () => true,
    executable: async () => "desktop.exe",
    enqueue: (work: () => Promise<void>) => work(),
    recover: async () => { recoveries++; },
    onError: (error: unknown) => { throw error; },
  });
  const checking = watch.check();
  while (!finishDetection) await new Promise<void>(resolve => setImmediate(resolve));
  const stopped = watch.stop();
  finishDetection(true);
  await Promise.all([checking, stopped]);
  assert.equal(recoveries, 0);
});

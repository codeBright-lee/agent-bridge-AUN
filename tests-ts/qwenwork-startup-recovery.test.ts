import assert from "node:assert/strict";
import { mock } from "node:test";
import test from "node:test";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";

test.beforeEach(t => { (t as import("node:test").TestContext).mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => false); });

test("首次启动未就绪后定时检查不再启动，收到消息才恢复并只提交一次任务", async () => {
  let available = false;
  let connected = false;
  let sends = 0;
  let restarts = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 10,
    restartDesktop: async () => { restarts++; if (!available) throw new Error("暂时无法启动"); },
    client: { connect: async () => { if (!available) throw new Error("ECONNREFUSED"); connected = true; },
      close() { connected = false; }, connected: () => connected, direct: async () => { sends++; return "完成"; }, send: async () => undefined },
  });
  try {
    await plugin.activate({ config: {}, dataDir: "." });
    assert.notEqual((await plugin.health()).status, "ready");
    available = true;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal((await plugin.health()).status, "degraded");
    assert.equal(restarts, 1);
    assert.equal(sends, 0);
    assert.deepEqual(await plugin.handle({ task: "恢复验证" }), { text: "完成" });
    assert.equal(sends, 1);
    assert.equal((await plugin.health()).status, "ready");
  } finally { await plugin.deactivate("stop"); }
});

test("socket 重连失败时重启桌面，禁止自动启动时保留原错误", async () => {
  for (const autoStart of [true, false]) {
    let connected = true;
    let attempts = 0;
    let restarts = 0;
    const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000,
      restartDesktop: async () => { restarts++; },
      client: { connect: async () => { if (++attempts === 2) throw new Error("ECONNREFUSED"); connected = true; },
        close() { connected = false; }, connected: () => connected, direct: async () => "完成", send: async () => undefined },
    });
    await plugin.activate({ config: { autoStart }, dataDir: "." });
    try {
      connected = false;
      await (plugin as any).recover();
      assert.equal(restarts, autoStart ? 1 : 0);
      assert.equal((await plugin.health()).status, autoStart ? "ready" : "failed");
      assert.equal(attempts, autoStart ? 3 : 2);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("停用等待中的重连不再启动桌面", async () => {
  let connected = true;
  let rejectConnect!: (error: Error) => void;
  let restarts = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000,
    restartDesktop: async () => { restarts++; },
    client: { connect: async () => { if (!connected) await new Promise<void>((_resolve, reject) => { rejectConnect = reject; }); },
      close() {}, connected: () => connected, direct: async () => "完成", send: async () => undefined },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  connected = false;
  const recovery = (plugin as any).recover();
  const stopped = plugin.deactivate("stop");
  rejectConnect(new Error("ECONNREFUSED"));
  await Promise.all([recovery, stopped]);
  assert.equal(restarts, 0);
  assert.equal((await plugin.health()).status, "stopped");
});

test("停止千问插件会结束由插件托管启动的桌面进程", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  const child = { pid: 4567, exitCode: null, signalCode: null, unref() {} };
  const terminated: unknown[] = [];
  const find = mock.method(desktopLaunch, "findWindowsExecutable", async () => "C:\\QwenWorkCN.exe");
  const prepare = mock.method(desktopLaunch, "prepareDesktopPort", async () => 9338);
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => { args[4](child); return true; });
  const terminate = mock.method(desktopLaunch, "terminateOwnedProcess", async (process: unknown) => { terminated.push(process); });
  const plugin = new QwenworkPlugin({ client: { connect: async () => {}, close() {}, connected: () => true, direct: async () => "完成", send: async () => undefined } });
  try {
    await plugin.activate({ config: { autoStart: false }, dataDir: "." });
    await (plugin as any).startDesktop((plugin as any).client);
    await plugin.deactivate("stop");
    assert.deepEqual(terminated, [child]);
    assert.deepEqual(launch.mock.calls[0].arguments.slice(0, 2), ["C:\\QwenWorkCN.exe", ["--remote-debugging-port=9338"]]);
  } finally {
    await plugin.deactivate("stop");
    terminate.mock.restore(); launch.mock.restore(); prepare.mock.restore(); find.mock.restore();
    Object.defineProperty(process, "platform", platform);
  }
});

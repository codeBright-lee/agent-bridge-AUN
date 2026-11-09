import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";
import { DshCdpClient } from "../src-ts/plugins/dsh/cdp-client";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import type { PluginContext } from "../src-ts/plugin";

test("千问定时状态检查不启动桌面，收到任务时才按需启动", async () => {
  let connected = true;
  let starts = 0;
  let connects = 0;
  const plugin = new QwenworkPlugin({
    httpPort: 0,
    healthIntervalMs: 5,
    restartDesktop: async () => { starts++; connected = true; },
    client: {
      connect: async () => { connects++; if (!connected) throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }); },
      close: () => { connected = false; },
      connected: () => connected,
      direct: async () => "千问回复",
      send: async () => undefined,
    },
  });
  try {
    await plugin.activate({ config: {}, dataDir: "." });
    connected = false;
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(starts, 0);
    assert.equal(connects, 1);
    assert.equal((await plugin.health()).status, "degraded");
    assert.deepEqual(await plugin.handle({ task: "收到消息后启动" }), { text: "千问回复" });
    assert.equal(starts, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("DSH 定时恢复只更新状态，收到任务时才启动桌面", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  let connected = true;
  let launches = 0;
  let connects = 0;
  const executable = "C:\\DeepSeek Harness.exe";
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    connects++;
    if (!connected) throw Object.assign(new Error("ECONNREFUSED"), { cause: { code: "ECONNREFUSED" } });
  });
  const connectedState = mock.method(DshCdpClient.prototype, "connected", () => connected);
  const find = mock.method(desktopLaunch, "findWindowsExecutable", async () => executable);
  const running = mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => false);
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    launches++;
    connected = true;
    await args[3]();
  });
  const clientMethods = {
    activeSession: async () => "session-1",
    createSession: async () => "session-1",
    activateSession: async () => undefined,
    complete: async () => ({ text: "DSH 回复" }),
  };
  const methods = Object.entries(clientMethods).map(([name, method]) => mock.method(DshCdpClient.prototype, name as keyof DshCdpClient, method as any));
  const plugin = new DshPlugin({ recoveryIntervalMs: 5 });
  try {
    await plugin.activate({ config: {} });
    connected = false;
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(launches, 0);
    assert.equal(connects, 1);
    assert.equal((await plugin.health()).status, "degraded");
    assert.deepEqual(await plugin.handle({ task: "收到消息后启动" }), { text: "DSH 回复", sessionId: "session-1" });
    assert.equal(launches, 1);
  } finally {
    await plugin.deactivate();
    for (const method of methods) method.mock.restore();
    launch.mock.restore(); running.mock.restore(); find.mock.restore(); connectedState.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
  }
});

test("DSH 默认 CDP 端口被占用时切换空闲端口并同步客户端", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  let connected = false;
  let launches = 0;
  let selectedPort = 9226;
  const executable = "C:\\DeepSeek Harness.exe";
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    if (!connected) throw new Error("DSH CDP /json HTTP 404");
  });
  const connectedState = mock.method(DshCdpClient.prototype, "connected", () => connected);
  const setPort = mock.method(DshCdpClient.prototype, "setPort", (port: number) => { selectedPort = port; });
  const find = mock.method(desktopLaunch, "findWindowsExecutable", async () => executable);
  const running = mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => false);
  const select = mock.method(desktopLaunch, "selectDesktopPort", async () => 9333);
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    launches++;
    assert.deepEqual(args[1], ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9333"]);
    connected = true;
    await args[3]();
  });
  const methods = [
    ["activeSession", async () => "session-1"],
    ["createSession", async () => "session-1"],
    ["activateSession", async () => undefined],
    ["complete", async () => ({ text: "DSH 回复" })],
  ].map(([name, method]) => mock.method(DshCdpClient.prototype, name as keyof DshCdpClient, method as any));
  const plugin = new DshPlugin();
  try {
    await plugin.activate({ config: {} });
    assert.equal((await plugin.health()).details?.port, 9333);
    assert.equal(selectedPort, 9333);
    assert.equal(launches, 1);
    assert.equal(select.mock.callCount(), 1);
  } finally {
    await plugin.deactivate();
    for (const method of methods) method.mock.restore();
    launch.mock.restore(); select.mock.restore(); running.mock.restore(); find.mock.restore(); setPort.mock.restore(); connectedState.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
  }
});

for (const [name, create] of [
  ["WorkBuddy", (client: any) => new WorkbuddyPlugin({ client })],
  ["豆包", (client: any) => new DoubaoPlugin(client)],
  ["ChatGPT", (client: any) => new ChatgptPlugin({ client })],
  ["ZCode", (client: any) => new ZcodePlugin({ client })],
] as const) {
  test(`${name} 连续查询健康状态不重连，收到消息后恢复连接并回复`, async () => {
    let connected = true;
    let connects = 0;
    const plugin = create({
      connect: async () => { connects++; connected = true; },
      close: () => { connected = false; },
      connected: () => connected,
      direct: async () => "按需恢复回复",
    });
    try {
      await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
      const before = connects;
      connected = false;
      for (let i = 0; i < 3; i++) assert.notEqual((await plugin.health()).status, "ready");
      assert.equal(connects, before);
      assert.equal((await plugin.handle({ task: "按需恢复" })).text, "按需恢复回复");
      assert.equal(connects, before + 1);
    } finally { await plugin.deactivate("stop"); }
  });
}

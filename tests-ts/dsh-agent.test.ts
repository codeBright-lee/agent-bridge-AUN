import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";
import { join } from "node:path";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveDshPaths } from "../src-ts/dsh-paths";
import { DshAgent } from "../src-ts/dsh-agent";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { DshChromePlugin } from "../src-ts/plugins/dsh-chrome";
import { DshCdpClient } from "../src-ts/plugins/dsh/cdp-client";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";
import { ChannelSessions } from "../src-ts/channel-sessions";

test.beforeEach(t => { (t as import("node:test").TestContext).mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => false); });

test("DSH Chrome 只暴露网页聊天，不注册 DSH 本地历史或模型 API", async () => {
  let receivedRequest: any;
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    activeSession: async () => "web-session", createSession: async () => "web-session",
    activateSession: async () => undefined, complete: async (request: any) => { receivedRequest = request; return { text: "网页回复" }; },
  };
  const plugin = new DshChromePlugin({ client });
  assert.equal(plugin.manifest.id, "dsh-chrome");
  assert.equal(plugin.modelProvider, undefined);
  assert.deepEqual(plugin.sessionOperations, ["new"]);
  const routes: unknown[] = [];
  await plugin.activate({ config: {}, http: { register: route => { routes.push(route); }, unregister: () => undefined } });
  assert.equal(plugin.sessionHistory, undefined);
  assert.deepEqual(routes, []);
  assert.deepEqual((await plugin.health()).details, { transport: "cdp", port: 9232, connected: true });
  assert.deepEqual(await plugin.handle({ task: "网页聊天", attachmentOutput: true }), { text: "网页回复", sessionId: "web-session" });
  assert.equal(receivedRequest.attachmentOutput, false);
  await plugin.deactivate();
});

test("DSH 插件声明由通用层处理的新会话能力", () => {
  const plugin = new DshPlugin();
  assert.deepEqual(plugin.sessionOperations, ["new"]);
  assert.equal((plugin as any).attachmentInput, true);
});

test("DSH 插件通过桌面 CDP 发送并返回真实会话标识", async () => {
  const calls: string[] = [];
  const client = {
    connect: async () => { calls.push("connect"); },
    close: () => { calls.push("close"); },
    connected: () => true,
    activeSession: async () => "",
    createSession: async () => { calls.push("new"); return "dsh-session-7"; },
    activateSession: async (id: string) => { calls.push(`select:${id}`); },
    complete: async (request: { task: string }) => { calls.push(`send:${request.task}`); return { text: "桌面回复" }; },
  };
  const plugin = Reflect.construct(DshPlugin, [{ client }]) as DshPlugin;
  await plugin.activate({ config: {} });
  const response = await plugin.handle({ task: "CDP 历史可见性测试", sessionId: "logical-id", newSession: true });
  assert.deepEqual(calls, ["connect", "new", "send:CDP 历史可见性测试"]);
  assert.deepEqual(response, { text: "桌面回复", sessionId: "dsh-session-7" });
  assert.deepEqual(await plugin.health(), { status: "ready", details: { transport: "cdp", port: 9226, connected: true } });
  await plugin.deactivate();
});

test("DSH CDP 不可用时保持降级并重试，不回退到后台 CLI", async () => {
  const calls: string[] = [];
  const client = {
    connect: async () => { throw new Error("DSH CDP 端口不可达"); },
    close: () => { calls.push("close"); },
    connected: () => false,
    activeSession: async () => "",
    createSession: async () => "",
    activateSession: async () => undefined,
    complete: async () => ({ text: "" }),
  };
  const plugin = new DshPlugin({ client, recoveryIntervalMs: 60_000 });
  await plugin.activate({ config: {} });
  assert.equal((await plugin.health()).status, "degraded");
  assert.deepEqual((await plugin.health()).details, { transport: "cdp", port: 9226, connected: false });
  assert.deepEqual(calls, ["close"]);
  await plugin.deactivate();
});

test("DSH 开放但失效的 CDP 在输入前恢复，生成失败不自动重发", async () => {
  let connections = 0, connected = false;
  const sent: string[] = [];
  const client = {
    connect: async () => { connections++; connected = true; },
    close: () => { connected = false; }, connected: () => connected,
    activeSession: async () => { if (connections === 1) throw new Error("DSH CDP Runtime.evaluate 超时"); return "desktop-session"; },
    createSession: async () => "desktop-session", activateSession: async () => undefined,
    complete: async (request: { task: string }) => { sent.push(request.task); throw new Error("DSH CDP Runtime.evaluate 超时"); },
  };
  const plugin = new DshPlugin({ client });
  try {
    await plugin.activate({ config: {} });
    await assert.rejects(plugin.handle({ task: "只发送一次" }), /DSH CDP Runtime.evaluate 超时/);
    assert.equal(connections, 2);
    assert.deepEqual(sent, ["只发送一次"]);
    assert.equal((await plugin.health()).status, "degraded");
  } finally { await plugin.deactivate(); }
});

test("DSH 桌面切换在后续消息和重载后保留，其他通道不能接管已有会话", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-desktop-selection-"));
  let active = "session-a";
  const sent: string[] = [];
  const selected: string[] = [];
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    activeSession: async () => active,
    createSession: async () => active = "session-new",
    activateSession: async (id: string) => { active = id; selected.push(id); },
    complete: async (request: any) => { sent.push(active); if (request.task === "执行期间切换") active = "session-b"; return { text: "已完成" }; },
  };
  let plugin = new DshPlugin({ client });
  try {
    await plugin.activate({ config: {}, dataDir: directory });
    await plugin.handle({ sessionId: "session-a", task: "执行期间切换" });
    assert.equal(active, "session-b");
    await plugin.deactivate("reload");
    plugin = new DshPlugin({ client });
    await plugin.activate({ config: {}, dataDir: directory });
    assert.equal((await plugin.handle({ sessionId: "session-a", task: "切换后继续" })).sessionId, "session-b");
    assert.deepEqual(selected, []);
    await plugin.handle({ sessionId: "session-other-peer", task: "另一通道" });
    assert.equal(active, "session-other-peer");
    await plugin.handle({ sessionId: "session-b", task: "原通道回来" });
    assert.equal(active, "session-b");
    active = "session-c";
    await plugin.handle({ sessionId: "session-b", task: "两轮之间切换" });
    assert.equal(active, "session-c");
    active = "session-other-peer";
    const before = sent.length;
    await assert.rejects(plugin.handle({ sessionId: "session-c", task: "不应串话" }), /其他通道/);
    assert.equal(sent.length, before);
    assert.equal(active, "session-other-peer");
    assert.deepEqual(sent, ["session-a", "session-b", "session-other-peer", "session-b", "session-c"]);
  } finally { await plugin.deactivate(); await rm(directory, { recursive: true, force: true }); }
});

test("DSH 升级后识别核心已有会话归属，失败后的桌面选择仍能恢复", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-selection-upgrade-"));
  const dataDir = join(directory, "dsh");
  await mkdir(dataDir);
  await writeFile(join(directory, "channel-sessions.json"), JSON.stringify({ version: 1, active: {}, sessions: { other: { agentPlugin: "dsh", sessionId: "other-owned" } } }));
  let active = "session-a";
  let fail = true;
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    activeSession: async () => active, createSession: async () => active = "new-session",
    activateSession: async (id: string) => { active = id; },
    complete: async () => { if (fail) { active = "session-b"; throw new Error("原任务真实失败"); } return { text: "继续成功" }; },
  };
  const plugin = new DshPlugin({ client });
  try {
    await plugin.activate({ config: {}, dataDir });
    await assert.rejects(plugin.handle({ sessionId: "session-a", task: "原任务" }), /原任务真实失败/);
    fail = false;
    const result = await plugin.handle({ sessionId: "session-a", newSession: true, task: "首轮失败后继续" });
    assert.equal(result.sessionId, "session-b");
    active = "other-owned";
    await assert.rejects(plugin.handle({ sessionId: "session-b", task: "不能串话" }), /其他通道/);
  } finally { await plugin.deactivate(); await rm(directory, { recursive: true, force: true }); }
});

test("DSH 首轮失败后沿用通道既有身份保存的桌面选择，重载后继续", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-first-failure-"));
  const dataDir = join(directory, "dsh");
  await mkdir(dataDir);
  let active = "initial";
  let created = 0;
  let fail = true;
  const sent: string[] = [];
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    activeSession: async () => active, createSession: async () => active = `created-${++created}`,
    activateSession: async (id: string) => { active = id; },
    complete: async () => { sent.push(active); if (fail) { active = "selected-after-first-failure"; throw new Error("原任务失败"); } return { text: "继续成功" }; },
  };
  const message = { channel: "aun", recipientId: "local.agentid.cn", peerId: "peer.agentid.cn", text: "任务", reply: async () => undefined };
  let sessions = new ChannelSessions(directory);
  let plugin = new DshPlugin({ client });
  const run = () => sessions.run(message, "dsh", (sessionId, newSession) => plugin.handle({ sessionId, newSession, task: message.text }));
  try {
    await sessions.current(message, "dsh");
    await plugin.activate({ config: {}, dataDir });
    await assert.rejects(run(), /原任务失败/);
    await plugin.deactivate("reload");
    plugin = new DshPlugin({ client });
    sessions = new ChannelSessions(directory);
    await plugin.activate({ config: {}, dataDir });
    fail = false;
    const response = await run();
    assert.equal(response.sessionId, "selected-after-first-failure");
    assert.equal(created, 1);
    assert.deepEqual(sent, ["created-1", "selected-after-first-failure"]);
  } finally { await plugin.deactivate(); await rm(directory, { recursive: true, force: true }); }
});

test("DSH 新通道不得复用另一通道已绑定的空白会话", async () => {
  for (const request of [{ sessionId: "new-peer-logical", newSession: true, task: "另一通道首轮" }, { task: "无绑定首轮" }]) {
    let active = "original";
    const requests: string[] = [];
    const client = {
      connect: async () => undefined, close: () => undefined, connected: () => true,
      activeSession: async () => active,
      createSession: async (forceNew?: boolean) => active = forceNew ? "new-peer-session" : "selected-blank",
      activateSession: async (id: string) => { active = id; },
      complete: async (request: any) => { requests.push(active); if (request.task === "选择新空白页") active = "selected-blank"; return { text: "完成" }; },
    };
    const plugin = new DshPlugin({ client });
    try {
      await plugin.activate({ config: {} });
      await plugin.handle({ sessionId: "original", task: "选择新空白页" });
      await plugin.handle(request);
      assert.deepEqual(requests, ["original", "new-peer-session"]);
    } finally { await plugin.deactivate(); }
  }
});

test("DSH 指定会话已不存在时创建新会话继续发送", async () => {
  let active = "当前会话";
  let created = 0;
  const sent: string[] = [];
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    activeSession: async () => active,
    createSession: async (forceNew?: boolean) => {
      assert.equal(forceNew, true);
      active = `新会话-${++created}`;
      return active;
    },
    activateSession: async (_id: string) => { throw new Error("DSH 桌面未找到可切换的会话 session-old，未发送消息"); },
    complete: async (request: any) => { sent.push(`${active}:${request.sessionId}`); return { text: "新会话回复", sessionId: active }; },
  };
  const plugin = new DshPlugin({ client });
  try {
    await plugin.activate({ config: {} });
    const result = await plugin.handle({ sessionId: "session-old", task: "继续任务" });
    assert.deepEqual(result, { text: "新会话回复", sessionId: "新会话-1" });
    assert.deepEqual(sent, ["新会话-1:新会话-1"]);
  } finally { await plugin.deactivate(); }
});

test("DSH 会话切换的非缺失错误仍然拒绝发送", async () => {
  let active = "当前会话";
  let created = 0;
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    activeSession: async () => active,
    createSession: async () => { active = `不应创建-${++created}`; return active; },
    activateSession: async () => { throw new Error("DSH 当前选择的是其他通道的会话，未发送消息"); },
    complete: async () => ({ text: "不应发送" }),
  };
  const plugin = new DshPlugin({ client });
  try {
    await plugin.activate({ config: {} });
    await assert.rejects(plugin.handle({ sessionId: "session-other", task: "不应发送" }), /其他通道/);
    assert.equal(created, 0);
  } finally { await plugin.deactivate(); }
});

test("DSH 已绑定的失效会话只新建一次，重载后旧标识继续恢复新会话", async () => {
  for (const newSession of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), "dsh-missing-binding-"));
    let active = "session-old", missing = false, created = 0;
    const sent: string[] = [];
    const client = {
      connect: async () => undefined, close: () => undefined, connected: () => true,
      activeSession: async () => active,
      createSession: async (forceNew?: boolean) => { assert.equal(forceNew, true); created++; return active = "session-replacement"; },
      activateSession: async (id: string) => {
        if (id === "session-old" && missing) throw new Error("DSH 桌面未找到可切换的会话 session-old，未发送消息");
        active = id;
      },
      complete: async (request: { sessionId?: string }) => { sent.push(request.sessionId!); return { text: "完成" }; },
    };
    let plugin = new DshPlugin({ client });
    try {
      await plugin.activate({ config: {}, dataDir: directory });
      await plugin.handle({ sessionId: "session-old", task: "原会话" });
      await plugin.handle({ sessionId: "session-other", task: "另一通道" });
      missing = true;
      assert.equal((await plugin.handle({ sessionId: "session-old", newSession, task: "原会话失效" })).sessionId, "session-replacement");
      const saved = JSON.parse(await readFile(join(directory, "desktop-selection.json"), "utf8"));
      assert.equal(saved.bindings["session-old"].selected, "session-replacement");
      assert.ok(saved.bindings["session-old"].aliases.includes("session-replacement"));
      await plugin.deactivate("reload");
      plugin = new DshPlugin({ client });
      await plugin.activate({ config: {}, dataDir: directory });
      await plugin.handle({ sessionId: "session-other", task: "切走" });
      assert.equal((await plugin.handle({ sessionId: "session-old", task: "重载后续聊" })).sessionId, "session-replacement");
      assert.equal(created, 1);
      assert.deepEqual(sent, ["session-old", "session-other", "session-replacement", "session-other", "session-replacement"]);
    } finally { await plugin.deactivate(); await rm(directory, { recursive: true, force: true }); }
  }
});

test("DSH Windows CDP 端口拒绝连接时带本机调试参数启动桌面", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-cdp-start-"));
  const executable = join(directory, "DeepSeek Harness.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  let connects = 0;
  let started = false;
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    if (++connects === 1) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const running = mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => false);
  const connected = mock.method(DshCdpClient.prototype, "connected", () => true);
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    assert.equal(args[0], executable);
    assert.deepEqual(args[1], ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9226"]);
    started = true;
    await args[2]();
  });
  const cleanup = mock.method(desktopLaunch, "terminateWindowsDesktop", async () => []);
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable } });
    assert.equal(started, true);
    assert.equal((await plugin.health()).status, "ready");
  } finally {
    await plugin.deactivate();
    cleanup.mock.restore(); launch.mock.restore(); running.mock.restore(); connected.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(directory, { recursive: true, force: true });
  }
});

test("DSH autoStart=false 时 CDP 端口拒绝后不启动桌面", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-cdp-disabled-"));
  const executable = join(directory, "DeepSeek Harness.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  let launches = 0;
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async () => { launches++; throw new Error("不应启动桌面"); });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable, autoStart: false } });
    assert.equal(launches, 0);
    assert.equal((await plugin.health()).status, "degraded");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(directory, { recursive: true, force: true });
  }
});

test("DSH 冷启动超过三十秒时仍等待同一次启动", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const readyAt = Date.now() + 35_000;
  let launches = 0;
  t.mock.method(desktopLaunch, "findWindowsExecutable", async () => "DSH.exe");
  const plugin = new DshPlugin() as any;
  plugin.client = { connect: async () => { if (Date.now() < readyAt) throw new Error("会话尚未就绪"); } };
  plugin.context = { config: {}, desktop: { supportsAsyncLaunch: true, recover: async (request: any) => {
    launches++;
    return desktopLaunch.waitFor(request.connect, request.timeoutMs, 250);
  } } };
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const started = plugin.startDesktop(new Error("ECONNREFUSED"));
    void started.catch(() => undefined);
    while (!launches) await new Promise<void>(resolve => setImmediate(resolve));
    for (let second = 0; second < 40; second++) {
      t.mock.timers.tick(1000);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    await started;
    assert.equal(launches, 1);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("DSH 显式配置启动等待时间时保留配置值", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let timeoutMs = 0;
  t.mock.method(desktopLaunch, "findWindowsExecutable", async () => "DSH.exe");
  const plugin = new DshPlugin() as any;
  plugin.client = { connect: async () => undefined };
  plugin.context = { config: { startupTimeoutMs: 12_000 }, desktop: { supportsAsyncLaunch: true, recover: async (request: any) => { timeoutMs = request.timeoutMs; } } };
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await plugin.startDesktop(new Error("ECONNREFUSED"));
    assert.equal(timeoutMs, 12_000);
  } finally { Object.defineProperty(process, "platform", platform); }
});

test("DSH 已运行但未开放 CDP 时清理旧实例并同步实际端口", async t => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-cdp-existing-desktop-"));
  const executable = join(directory, "DeepSeek Harness.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  let connected = false;
  t.mock.method(DshCdpClient.prototype, "connect", async () => { if (!connected) throw Object.assign(new Error("CDP 未连接"), { code: "ECONNREFUSED" }); });
  t.mock.method(DshCdpClient.prototype, "connected", () => connected);
  const setPort = t.mock.method(DshCdpClient.prototype, "setPort", () => {});
  t.mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => true);
  const launch = t.mock.method(desktopLaunch, "launchManagedAndWait", async (_file: string, args: string[], connect: () => Promise<void>) => {
    assert.ok(args.includes("--remote-debugging-port=19399"));
    connected = true;
    await connect();
  });
  const cleanup = t.mock.method(desktopLaunch, "terminateWindowsDesktop", async () => []);
  t.mock.method(desktopLaunch, "prepareDesktopPort", async (path: string) => { await desktopLaunch.terminateWindowsDesktop(path); return 19399; });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable }, dataDir: directory });
    assert.equal((await plugin.health()).status, "ready");
    assert.equal((await plugin.health()).details?.port, 19399);
    assert.deepEqual(setPort.mock.calls.map(call => call.arguments), [[19399]]);
    assert.deepEqual(JSON.parse(await readFile(join(directory, "desktop-cdp.json"), "utf8")), { preferredPort: 9226, port: 19399 });
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(cleanup.mock.callCount(), 2, "恢复前清理旧实例，连接后保留实际端口对应进程");
  } finally {
    await plugin.deactivate();
    Object.defineProperty(process, "platform", platform);
    await rm(directory, { recursive: true, force: true });
  }
});

test("DSH Chrome 的网页 CDP 断开时不启动本机 DSH 桌面", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async () => { assert.fail("网页插件不能启动桌面客户端"); });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshChromePlugin();
  try {
    await plugin.activate({ config: {} });
    assert.equal((await plugin.health()).status, "degraded");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
  }
});

test("DSH Chrome 在 Windows 连接正常时不查找或清理原生 DSH", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.mock.method(DshCdpClient.prototype, "connect", async () => {});
  t.mock.method(DshCdpClient.prototype, "connected", () => true);
  t.mock.method(desktopLaunch, "findWindowsExecutable", async () => { assert.fail("网页插件不得查找原生 DSH"); });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshChromePlugin();
  try {
    await plugin.activate({ config: {} });
    assert.equal((await plugin.health()).status, "ready");
  } finally { await plugin.deactivate(); Object.defineProperty(process, "platform", platform); }
});

test("DSH Chrome 离线时不创建浏览器副本，即使旧配置允许自动启动", { skip: process.platform !== "linux" }, async t => {
  t.mock.method(DshCdpClient.prototype, "connect", async () => {
    throw Object.assign(new Error("CDP 未连接"), { code: "ECONNREFUSED" });
  });
  const launch = t.mock.method(desktopLaunch, "launchManagedAndWait", async () => { assert.fail("不得启动浏览器副本"); });
  const plugin = new DshChromePlugin();
  try {
    await plugin.activate({ config: { autoStart: true, cdpPort: 19332 } });
    assert.equal(launch.mock.callCount(), 0);
    assert.equal((await plugin.health()).status, "degraded");
    assert.match((await plugin.health()).message ?? "", /现有.*Chrome.*CDP/);
  } finally { await plugin.deactivate(); }
});

test("DSH Chrome 离线后收到请求重新连接原调试实例", { skip: process.platform !== "linux" }, async t => {
  let online = false;
  t.mock.method(DshCdpClient.prototype, "connect", async () => {
    if (!online) throw Object.assign(new Error("CDP 未连接"), { code: "ECONNREFUSED" });
  });
  t.mock.method(DshCdpClient.prototype, "connected", () => online);
  const launch = t.mock.method(desktopLaunch, "launchManagedAndWait", async () => { assert.fail("不得另起浏览器"); });
  const plugin = new DshChromePlugin();
  try {
    await plugin.activate({ config: {} });
    assert.equal((await plugin.health()).status, "degraded");
    online = true;
    await (plugin as any).ensureConnected();
    assert.equal((await plugin.health()).status, "ready");
    assert.equal(launch.mock.callCount(), 0);
  } finally { await plugin.deactivate(); }
});

test("DSH Chrome 保留显式关闭自动启动的插件选项", { skip: process.platform !== "linux" }, async () => {
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  let launches = 0;
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async () => { launches++; });
  const plugin = new DshChromePlugin({ autoStart: false });
  try {
    await plugin.activate({ config: {} });
    assert.equal(launches, 0);
    assert.equal((await plugin.health()).status, "degraded");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); connect.mock.restore();
  }
});

test("DSH CDP 启动失败或运行中断开后仅在新请求恢复，任务只提交一次", async () => {
  let connected = false;
  let connects = 0;
  const tasks: string[] = [];
  const client = {
    connect: async () => { if (++connects === 1) throw new Error("fetch failed"); connected = true; },
    close: () => { connected = false; },
    connected: () => connected,
    activeSession: async () => "desktop-session",
    createSession: async () => "desktop-session",
    activateSession: async () => undefined,
    complete: async (request: { task: string }) => { tasks.push(request.task); return { text: "桌面回复" }; },
  };
  const plugin = new DshPlugin({ client, recoveryIntervalMs: 10 });
  try {
    await plugin.activate({ config: {} });
    assert.equal((await plugin.health()).status, "degraded");
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(connects, 1);
    assert.equal((await plugin.health()).status, "degraded");
    assert.deepEqual(await plugin.handle({ task: "启动失败后新请求" }), { text: "桌面回复", sessionId: "desktop-session" });
    connected = false;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(connects, 2);
    assert.equal((await plugin.health()).status, "degraded");
    assert.deepEqual(await plugin.handle({ task: "断线后新请求" }), { text: "桌面回复", sessionId: "desktop-session" });
    assert.deepEqual(tasks, ["启动失败后新请求", "断线后新请求"]);
    assert.equal(connects, 3);
    assert.equal((await plugin.health()).status, "ready");
  } finally { await plugin.deactivate(); }
});

function fakeSpawn(_file: string, _args: string[], _options: object): any {
  const child = new EventEmitter() as any;
  child.stdin = { end: (task: string) => { child.task = task; queueMicrotask(() => { child.stdout.emit("data", `{"type":"session","sessionId":"session-1"}\n`); child.stdout.emit("data", `{"type":"final","text":"hello from model"}\n`); child.emit("close", 0); }); } };
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => undefined;
  return child;
}

test("DSH agent sends stdin and parses session and final events", async () => {
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn: fakeSpawn });
  assert.deepEqual(await agent.send({ task: "hi" }), { text: "hello from model", sessionId: "session-1" });
});

test("DSH 纯文字请求不追加附件处理说明", async () => {
  let task = "";
  const spawn = (file: string, args: string[], options: object) => {
    const child = fakeSpawn(file, args, options);
    const end = child.stdin.end;
    child.stdin.end = (value: string) => { task = value; end(value); };
    return child;
  };
  await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "只回答这一句" });
  assert.equal(task, "只回答这一句");
});

test("DSH 为支持附件回复的通道提供回传目录但不声明空输入", async () => {
  let task = "";
  const spawn = (file: string, args: string[], options: object) => {
    const child = fakeSpawn(file, args, options);
    const end = child.stdin.end;
    child.stdin.end = (value: string) => { task = value; end(value); };
    return child;
  };
  await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "生成报告", attachmentOutput: true });
  assert.match(task, /附件传输：\n\{"outputDirectory":"/);
  assert.doesNotMatch(task, /"inputs":\[\]/);
  assert.match(task, /写入.*outputDirectory.*present/);
});

test("DSH agent includes a session id when continuing", async () => {
  let captured: string[] = [];
  const spawn = (file: string, args: string[], options: object) => { captured = args; return fakeSpawn(file, args, options); };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  await agent.send({ task: "again", sessionId: "session-old" });
  assert.deepEqual(captured.slice(-3), ["--session-id", "session-old", "-"]);
});

test("DSH 新会话首条消息不把逻辑 ID 当成已存在的后端会话", async () => {
  let captured: string[] = [];
  const spawn = (file: string, args: string[], options: object) => { captured = args; return fakeSpawn(file, args, options); };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  const response = await agent.send({ task: "首条消息", sessionId: "logical-id", newSession: true });
  assert.equal(captured.includes("--session-id"), false);
  assert.equal(response.sessionId, "session-1");
});

test("DSH 模型入口只发送决策提示，不追加普通附件任务指令", async () => {
  let input = "";
  const spawn = (file: string, args: string[], options: object) => {
    const child = fakeSpawn(file, args, options);
    const end = child.stdin.end;
    child.stdin.end = (task: string) => { input = task; end(task); };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }) as any;
  await agent.send({ task: "只返回结构化决策" }, true);
  assert.equal(input, "只返回结构化决策");
});

test("DSH 新会话缺少真实 ID 时拒绝用逻辑 ID 冒充创建成功", async () => {
  const spawn = () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = () => queueMicrotask(() => {
      child.stdout.emit("data", '{"type":"final","text":"回复"}\n');
      child.emit("close", 0);
    });
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  await assert.rejects(agent.send({ task: "首条消息", sessionId: "logical-id", newSession: true }), /未返回真实新会话标识/);
});

test("DSH 取消时只终止本次启动的 CLI 子进程", async () => {
  let child: any;
  let killed = 0;
  const spawn = () => {
    child = new EventEmitter() as any;
    child.stdin = { end: () => undefined };
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { killed++; queueMicrotask(() => child.emit("close", null)); return true; };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn, defaultTimeoutMs: 20 });
  const controller = new AbortController();
  const task = agent.send({ task: "长任务", signal: controller.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort(new Error("模型请求已取消"));
  await assert.rejects(task, /模型请求已取消/);
  assert.equal(killed, 1);
});

test("DSH 附件先落盘供真实工具读取，成功 present 后回传原字节与 MIME 并清理临时目录", async () => {
  const { readFile, copyFile, access } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const input = { kind: "file" as const, data: Buffer.from("随机附件内容"), filename: "输入.txt", contentType: "text/plain" };
  let inputPath = "";
  const spawn = () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = (task: string) => { void (async () => {
      const block = JSON.parse(task.slice(task.indexOf("\n附件传输：\n") + "\n附件传输：\n".length).split("\n")[0]);
      inputPath = block.inputs[0].path;
      assert.deepEqual(await readFile(inputPath), input.data);
      const outputPath = join(block.outputDirectory, input.filename);
      await copyFile(inputPath, outputPath);
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_call", callId: "p1", tool: "present", input: { files: [{ path: outputPath }] } })}\n`);
      child.stdout.emit("data", '{"type":"tool_result","callId":"p1","status":"completed","result":"Presented"}\n');
      child.stdout.emit("data", '{"type":"final","text":"附件已回传"}\n');
      child.emit("close", 0);
    })().catch((error) => child.emit("error", error)); };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  const response = await agent.send({ task: "读取并复制附件回传", attachments: [input] });
  assert.deepEqual(response.attachments, [{ ...input, data: new Uint8Array(input.data) }]);
  await assert.rejects(access(inputPath));
});

test("DSH 无效附件在启动进程前拒绝", async () => {
  let called = false;
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn: (...args) => { called = true; return fakeSpawn(...args); } });
  await assert.rejects(agent.send({ task: "读取", attachments: [{ kind: "file", filename: "x", contentType: "text/plain", data: new Uint8Array() }] }), /附件内容不能为空/);
  assert.equal(called, false);
});

test("DSH 回传图片和视频保持字节、MIME 与类型", async () => {
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const video = Uint8Array.from([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
  const inputs = [
    { kind: "image" as const, data: png, filename: "输入.png", contentType: "image/png" },
    { kind: "file" as const, data: video, filename: "输入.mp4", contentType: "video/mp4" },
  ];
  const spawn = () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = (task: string) => { void (async () => {
      const block = JSON.parse(task.slice(task.indexOf("\n附件传输：\n") + "\n附件传输：\n".length).split("\n")[0]);
      for (const item of inputs) await (await import("node:fs/promises")).copyFile(join(block.inputs[inputs.indexOf(item)].path), join(block.outputDirectory, item.filename));
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_call", callId: "p2", tool: "present", input: { files: inputs.map((item) => ({ path: join(block.outputDirectory, item.filename) })) } })}\n`);
      child.stdout.emit("data", '{"type":"tool_result","callId":"p2","status":"completed"}\n');
      child.stdout.emit("data", '{"type":"final","text":"已回传"}\n');
      child.emit("close", 0);
    })(); };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  const response = await agent.send({ task: "复制附件", attachments: inputs });
  assert.deepEqual(response.attachments?.map((item) => ({ kind: item.kind, filename: item.filename, contentType: item.contentType, data: [...item.data] })), [
    { kind: "image", filename: "输入.png", contentType: "image/png", data: [...png] },
    { kind: "file", filename: "输入.mp4", contentType: "video/mp4", data: [...video] },
  ]);
});

function presentSpawn(prepare: (block: any) => Promise<string[]>, status = "completed", text = "已完成"): any {
  return () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = (task: string) => { void (async () => {
      const block = JSON.parse(task.slice(task.indexOf("\n附件传输：\n") + "\n附件传输：\n".length).split("\n")[0]);
      const paths = await prepare(block);
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_call", callId: "p", tool: "present", input: { files: paths.map((path) => ({ path })) } })}\n`);
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_result", callId: "p", status })}\n`);
      child.stdout.emit("data", `${JSON.stringify({ type: "final", text })}\n`);
      child.emit("close", 0);
    })().catch((error) => child.emit("error", error)); };
    return child;
  };
}

test("DSH 为原附件提供可显式选择的回传文件，未 present 不自动回传", async () => {
  const input = { kind: "file" as const, data: Buffer.from("原始附件"), filename: "输入.txt", contentType: "text/plain" };
  const spawn = presentSpawn(async (block) => {
    assert.deepEqual(await (await import("node:fs/promises")).readFile(block.inputs[0].returnPath), input.data);
    return [block.inputs[0].returnPath];
  });
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "原样回传", attachments: [input] });
  assert.deepEqual(response.attachments, [{ ...input, data: new Uint8Array(input.data) }]);
  const withoutPresent = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn: fakeSpawn }).send({ task: "只读取", attachments: [input] });
  assert.equal(withoutPresent.attachments, undefined);
});

test("DSH 为支持附件回复的通道生成并回传无输入文件", async () => {
  const spawn = presentSpawn(async (block) => {
    assert.equal(block.inputs, undefined);
    const path = join(block.outputDirectory, "result.txt");
    await (await import("node:fs/promises")).writeFile(path, "生成文件");
    return [path];
  });
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "创建文本文件并回传", attachmentOutput: true });
  assert.equal(Buffer.from(response.attachments![0].data).toString(), "生成文件");
});

test("DSH 允许只有成功交付附件的空正文回复", async () => {
  const spawn = presentSpawn(async (block) => {
    const path = join(block.outputDirectory, "result.txt");
    await (await import("node:fs/promises")).writeFile(path, "附件正文");
    return [path];
  }, "completed", "");
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "只回传文件", attachmentOutput: true });
  assert.equal(response.text, "");
  assert.equal(response.attachments?.length, 1);
});

test("DSH 不回传失败 present 调用的文件", async () => {
  const spawn = presentSpawn(async () => ["/不存在的路径"], "error");
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "创建文件", attachments: [{ kind: "file", data: Buffer.from("x"), filename: "x.txt", contentType: "text/plain" }] });
  assert.equal(response.attachments, undefined);
});

test("DSH 拒绝回传输出目录外的文件与符号链接", async () => {
  for (const symlink of [false, true]) {
    const spawn = presentSpawn(async (block) => {
      const source = block.inputs[0].path;
      if (!symlink) return [source];
      const path = join(block.outputDirectory, "link.txt");
      await (await import("node:fs/promises")).symlink(source, path);
      return [path];
    });
    await assert.rejects(new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "回传文件", attachments: [{ kind: "file", data: Buffer.from("x"), filename: "x.txt", contentType: "text/plain" }] }), /输出目录|普通文件/);
  }
});

test("DSH 拒绝回传超量和超大附件", async () => {
  const input = { kind: "file" as const, data: Buffer.from("输入"), filename: "输入.txt", contentType: "text/plain" };
  for (const limit of ["count", "size"] as const) {
    const spawn = presentSpawn(async (block) => {
      const path = join(block.outputDirectory, "large.txt");
      const { writeFile, truncate } = await import("node:fs/promises");
      await writeFile(path, "x");
      if (limit === "size") await truncate(path, 32 * 1024 * 1024 + 1);
      return limit === "count" ? Array.from({ length: 9 }, (_, index) => join(block.outputDirectory, `${index}.txt`)) : [path];
    });
    await assert.rejects(new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "回传文件", attachments: [input] }), /最多|大小/);
  }
});


test("DSH 使用发现的真实安装路径构建 CLI 路径，启动前拒绝不存在的程序", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-install-"));
  const executable = join(root, "DeepSeek Harness.exe");
  const before = process.env.DSH_INSTALL_DIR;
  try {
    await writeFile(executable, "");
    const paths = await resolveDshPaths("patch.yml", executable);
    assert.equal(paths.executable, executable);
    assert.equal(paths.cli, join(root, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"));
    process.env.DSH_INSTALL_DIR = root;
    assert.equal((await resolveDshPaths("patch.yml")).executable, executable);
    await rm(executable);
    if (process.platform !== "win32") await assert.rejects(resolveDshPaths("patch.yml", executable), /未找到.*DeepSeek Harness/);
  } finally {
    if (before === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});


test("DSH 模型排队取消立即返回，桌面请求完成前不启动模型 CLI", async () => {
  let release!: () => void;
  const sent: unknown[] = [];
  const plugin = new DshPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    activeSession: async () => "desktop-session", createSession: async () => "desktop-session", activateSession: async () => undefined,
    complete: async request => { sent.push(request); if (request.task === "用户任务") await new Promise<void>(resolve => { release = resolve; }); return { text: "回复" }; },
  } });
  await plugin.activate({ config: {} });
  (plugin as any).agent = { send: async () => { throw new Error("排队取消后不应调用模型 CLI"); } };
  const running = plugin.handle({ task: "用户任务" });
  await new Promise<void>(resolve => setImmediate(resolve));
  const controller = new AbortController();
  let error: any;
  const model = (plugin as any).modelProvider.complete({ prompt: "不应发送", sessionId: "pa-queued", timeoutMs: 5000, signal: controller.signal }).catch((value: unknown) => { error = value; });
  controller.abort(new Error("排队取消"));
  await new Promise<void>(resolve => setImmediate(resolve));
  const canceledImmediately = Boolean(error);
  release();
  await Promise.all([running, model]);
  await plugin.handle({ task: "用户续聊" });
  await plugin.deactivate();
  assert.equal(canceledImmediately, true);
  assert.match(error.stage, /queue/);
  assert.deepEqual(sent, [{ task: "用户任务", sessionId: "desktop-session" }, { task: "用户续聊", sessionId: "desktop-session" }]);
});

test("DSH 模型会话在重载后恢复，普通桌面任务不调用 CLI 或写入模型映射", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-model-session-"));
  const executablePath = join(directory, "DeepSeek Harness.exe");
  await writeFile(executablePath, "");
  const requests: any[] = [];
  const desktopRequests: string[] = [];
  const { mock } = await import("node:test");
  const stub = mock.method(DshAgent.prototype, "send", async (request: import("../src-ts/agent").AgentRequest, modelRequest?: boolean) => {
    assert.equal(modelRequest, true);
    requests.push(request);
    return { text: "模型回复", sessionId: "native-model-session" };
  });
  try {
    for (let round = 0; round < 2; round++) {
      const plugin = new DshPlugin({ client: {
        connect: async () => undefined, close() {}, connected: () => true,
        activeSession: async () => "ordinary-session", createSession: async () => "ordinary-session", activateSession: async () => undefined,
        complete: async request => { desktopRequests.push(request.task); return { text: "桌面回复" }; },
      } });
      await plugin.activate({ config: { executablePath }, dataDir: directory });
      await plugin.handle({ task: "普通用户任务", sessionId: "ordinary-session" });
      assert.equal((plugin as any).agent, undefined);
      await plugin.modelProvider!.complete({ prompt: "模型提示", sessionId: "pa-logical", timeoutMs: 1000, signal: new AbortController().signal });
      await plugin.deactivate();
    }
    assert.deepEqual(desktopRequests, ["普通用户任务", "普通用户任务"]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].newSession, true);
    assert.equal(requests[1].sessionId, "native-model-session");
    assert.equal(requests[1].newSession, undefined);
    assert.deepEqual(JSON.parse(await readFile(join(directory, "model-provider-sessions.json"), "utf8")), { "pa-logical": "native-model-session" });
  } finally { stub.mock.restore(); await rm(directory, { recursive: true, force: true }); }
});

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as desktop from "../src-ts/plugins/desktop-launch";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { AgentOperationError, errorDetails } from "../src-ts/agent";

test.beforeEach(t => { (t as import("node:test").TestContext).mock.method(desktop, "isWindowsExecutableRunning", async () => false); });

function startupFixture(error = new TypeError("fetch failed", { cause: Object.assign(new Error("端口拒绝连接"), { code: "ECONNREFUSED" }) })) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  let online = false;
  let connections = 0;
  const launches: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
  const discovery = mock.method(desktop, "findWindowsExecutable", async () => "D:\\自定义安装\\ZCode\\ZCode.exe");
  mock.method(desktop, "prepareDesktopPort", async (_executable: string, port: number) => port);
  const cleanup = mock.method(desktop, "terminateWindowsDesktop", async () => []);
  mock.method(ZcodeCdpClient.prototype, "connect", async () => { connections++; if (!online) throw error; });
  mock.method(ZcodeCdpClient.prototype, "connected", () => online);
  mock.method(desktop, "launchWindowsDesktopInteractive", async (file: string, args: string[], env: NodeJS.ProcessEnv = {}, unsetEnv: string[] = []) => {
    const childEnv = { ...process.env, ...env };
    for (const name of unsetEnv) delete childEnv[name];
    launches.push({ file, args, env: childEnv }); online = true;
    return { unref() {}, exitCode: null, signalCode: null };
  });
  return { launches, discovery, cleanup, connections: () => connections, online(value: boolean) { online = value; }, restore() { mock.restoreAll(); Object.defineProperty(process, "platform", platform); } };
}

const startupContext = (config: Record<string, unknown> = {}) => ({ config, runtime: { ports: { workbuddy: 9229 } }, logger: { info() {}, warn() {}, error() {} } }) as any;

test("ZCode 插件向路由声明实际客户端的附件输入能力并传递附件", async () => {
  const attachment = { kind: "file" as const, filename: "测试.txt", contentType: "text/plain", data: Buffer.from("附件内容") };
  let received: unknown;
  const plugin = new ZcodePlugin({ client: { attachmentInput: true, connect: async () => undefined, connected: () => true, close() {}, direct: async () => "", complete: async request => { received = request.attachments; return { text: "已读取" }; } } });
  assert.equal((plugin as any).attachmentInput, false);
  try { await plugin.activate(startupContext()); assert.equal((plugin as any).attachmentInput, true); assert.equal((await plugin.handle({ task: "读取文件", attachments: [attachment] })).text, "已读取"); assert.deepEqual(received, [attachment]); }
  finally { await plugin.deactivate("stop"); }
  assert.equal((plugin as any).attachmentInput, false);
});

test("ZCode 后台激活自动发现程序并带 CDP 和附加参数启动，重载重新启动自有桌面", async () => {
  const fixture = startupFixture();
  const previous = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = "1";
  const plugin = new ZcodePlugin();
  try {
    const context = startupContext({ cdpPort: 19321, startupArgs: ["--lang=zh-CN", "--test-value=含 空格"] });
    await plugin.activate(context);
    assert.equal((await plugin.health()).status, "ready");
    assert.equal((await plugin.health()).details?.port, 19321, "ZCode 健康端口不能继承宿主的 WorkBuddy 端口");
    assert.equal(fixture.discovery.mock.calls[0].arguments[0], "ZCode.exe");
    assert.equal(fixture.launches[0].file, "D:\\自定义安装\\ZCode\\ZCode.exe");
    assert.deepEqual(fixture.launches[0].args, ["--lang=zh-CN", "--test-value=含 空格", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=19321"]);
    assert.equal(fixture.launches[0].env.ELECTRON_RUN_AS_NODE, undefined);
    await plugin.deactivate("reload");
    fixture.online(false);
    await plugin.activate(context);
    assert.equal(fixture.launches.length, 2);
    assert.ok(fixture.connections() >= 3);
  } finally { await plugin.deactivate("stop"); fixture.restore(); if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE; else process.env.ELECTRON_RUN_AS_NODE = previous; }
});

test("ZCode 自动升级保留自有桌面进程并复用原 CDP", async () => {
  const fixture = startupFixture();
  const terminate = mock.method(desktop, "terminateOwnedProcess", async () => { fixture.online(false); });
  const plugin = new ZcodePlugin();
  try {
    await plugin.activate(startupContext());
    await plugin.deactivate("reload", { preserveDesktop: true });
    assert.equal(terminate.mock.callCount(), 0);
    await plugin.activate(startupContext());
    assert.equal(fixture.launches.length, 1);
    await plugin.deactivate("stop");
  } finally { fixture.restore(); }
});

test("ZCode 已有 CDP、禁用自动启动和页面错误均不拉起桌面", async () => {
  for (const mode of ["connected", "disabled", "page"] as const) {
    const fixture = startupFixture(mode === "page" ? new Error("未找到 ZCode 页面 target") : undefined);
    const plugin = new ZcodePlugin();
    try {
      if (mode === "connected") fixture.online(true);
      const start = plugin.activate(startupContext({ autoStart: mode !== "disabled" }));
      if (mode === "connected") await start;
      else await assert.rejects(start, mode === "page" ? /未找到 ZCode 页面/ : /fetch failed/);
      assert.equal(fixture.launches.length, 0);
      assert.equal(fixture.discovery.mock.callCount(), mode === "connected" ? 1 : 0);
      assert.equal(fixture.cleanup.mock.callCount(), mode === "connected" ? 1 : 0);
      if (mode === "connected") assert.deepEqual(fixture.cleanup.mock.calls[0].arguments, ["D:\\自定义安装\\ZCode\\ZCode.exe", 9231]);
    } finally { await plugin.deactivate("stop"); fixture.restore(); }
  }
});

test("ZCode 找不到安装记录时给出自身程序的配置提示", async () => {
  const fixture = startupFixture();
  fixture.discovery.mock.mockImplementation(async () => undefined as any);
  const plugin = new ZcodePlugin();
  try {
    await assert.rejects(plugin.activate(startupContext()), /未找到 ZCode.exe.*executablePath/);
    assert.equal(fixture.launches.length, 0);
  } finally { await plugin.deactivate("stop"); fixture.restore(); }
});

test("ZCode 附加启动参数不能覆盖配置中的 CDP 地址或端口", async () => {
  const fixture = startupFixture();
  const plugin = new ZcodePlugin();
  try {
    for (const startupArgs of [["--remote-debugging-port=9999"], ["--remote-debugging-address", "0.0.0.0"], [123]]) {
      await assert.rejects(plugin.activate(startupContext({ startupArgs })), /startupArgs/);
    }
    assert.equal(fixture.launches.length, 0);
  } finally { await plugin.deactivate("stop"); fixture.restore(); }
});

test("ZCode 重载时清理自有进程，委托退出失败也执行清理", async () => {
  for (const delegateFails of [false, true]) {
    const fixture = startupFixture();
    const plugin = new ZcodePlugin();
    const child = { pid: 4321, exitCode: null, signalCode: null, unref() {} };
    const cleanup = mock.method(desktop, "terminateOwnedProcess", async () => undefined);
    try {
      await plugin.activate(startupContext());
      (plugin as any).process = child;
      if (delegateFails) (plugin as any).delegate.deactivate = async () => { throw new Error("委托退出失败"); };
      if (delegateFails) await assert.rejects(plugin.deactivate("reload"), /委托退出失败/);
      else await plugin.deactivate("reload");
      assert.equal(cleanup.mock.callCount(), 1);
      assert.equal(cleanup.mock.calls[0].arguments[0], child);
    } finally { await plugin.deactivate("stop"); fixture.restore(); }
  }
});

test("zcode CDP 客户端选择 zcode 页面", async () => {
  const original = globalThis.WebSocket;
  let url = "";
  class TestWebSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(target: string) { url = target; queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    send(message: string) { const { id } = JSON.parse(message) as { id: number }; queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, result: { result: { value: true } } }) })); }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  const client = new ZcodeCdpClient({
    timeoutMs: 20,
    fetchImpl: async () => new Response(JSON.stringify([
      { type: "page", title: "WorkBuddy", url: "app://workbuddy", webSocketDebuggerUrl: "ws://127.0.0.1:9231/devtools/page/1" },
      { type: "page", title: "ZCode", url: "app://zcode", webSocketDebuggerUrl: "ws://127.0.0.1:9231/devtools/page/2" },
    ])),
  });
  try {
    await client.connect();
    assert.equal(url, "ws://127.0.0.1:9231/devtools/page/2");
  } finally {
    client.close();
    globalThis.WebSocket = original;
  }
});

test("zcode CDP 客户端拒绝其他桌面页面", async () => {
  const client = new ZcodeCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([
      { type: "page", title: "WorkBuddy", url: "app://workbuddy", webSocketDebuggerUrl: "ws://127.0.0.1:9231/devtools/page/1" },
    ])),
  });
  await assert.rejects(() => client.connect(), /未找到 ZCode 页面 target/);
});

test("ZCode 重载后仅对发现请求的旧连接重置重试一次，保留端口拒绝错误", async () => {
  for (const mode of ["reset", "reset-refused", "refused"] as const) {
    let attempts = 0;
    const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("端口拒绝连接"), { code: "ECONNREFUSED" }) });
    const client = new ZcodeCdpClient({ fetchImpl: async () => {
      attempts++;
      if (mode !== "refused" && attempts === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("旧连接重置"), { code: "ECONNRESET" }) });
      if (mode !== "reset") throw refused;
      return new Response("[]");
    } });
    await assert.rejects(client.connect(), mode === "reset" ? /未找到 ZCode 页面 target/ : error => error === refused);
    assert.equal(attempts, mode === "refused" ? 1 : 2);
  }
});

test("zcode 插件通过 CDP 客户端返回桌面回复", async () => {
  const calls: string[] = [];
  const plugin = new ZcodePlugin({ client: {
    connect: async () => undefined,
    close() {},
    connected: () => true,
    createTask: async () => undefined,
    direct: async (text) => { calls.push(text); return "ZCODE_DESKTOP_REPLY"; },
  } });
  await plugin.activate({ config: { cdpPort: 9231 }, logger: { info() {}, warn() {}, error() {} } } as any);
  assert.deepEqual(await plugin.handle({ task: "请回复固定文本", sessionId: "zcode:test" }), { text: "ZCODE_DESKTOP_REPLY", sessionId: "zcode:test" });
  assert.deepEqual(calls, ["请回复固定文本"]);
  await plugin.deactivate("stop");
});

test("ZCode 将包含专家称呼的消息作为普通文本发送", async () => {
  const plugin = new ZcodePlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async (text, _timeout, expert) => { assert.equal(expert, undefined); return text; },
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  try { assert.equal((await plugin.handle({ task: "用数学专家解释这个题" })).text, "用数学专家解释这个题"); }
  finally { await plugin.deactivate("stop"); }
});

test("ZCode 复用会话层时保留原有等待配置", async () => {
  const timeouts: Array<number | undefined> = [];
  const plugin = new ZcodePlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async (_text, timeout) => { timeouts.push(timeout); return "回复"; },
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  try {
    await plugin.handle({ task: "默认" });
    await plugin.handle({ task: "短等待", timeoutMs: 1234 });
    await plugin.handle({ task: "既有长等待", timeoutMs: 7_200_000 });
    assert.deepEqual(timeouts, [3_600_000, 1234, 7_200_000]);
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode 失败后保留原任务绑定，续聊必须恢复原任务", async () => {
  let desktop = "A";
  let fail = false;
  const sent: string[] = [];
  const restored: string[] = [];
  const plugin = new ZcodePlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { desktop = "A"; },
    conversationId: async () => desktop,
    activateConversation: async id => { restored.push(id); desktop = id; },
    direct: async () => { if (fail) { desktop = "B"; throw new Error("桌面任务已切换"); } sent.push(desktop); return "回复"; },
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  try {
    await plugin.handle({ task: "首轮", sessionId: "peer-A" });
    fail = true;
    await assert.rejects(() => plugin.handle({ task: "切换", sessionId: "peer-A" }), /桌面任务已切换/);
    fail = false;
    await plugin.handle({ task: "续聊", sessionId: "peer-A" });
    assert.deepEqual(restored, ["A"]);
    assert.deepEqual(sent, ["A", "A"]);
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode 会话管理失败使用自身错误码和文案，不冒充 WorkBuddy", async () => {
  let desktop = "session_original";
  const plugin = new ZcodePlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { desktop = "session_original"; },
    conversationId: async () => desktop,
    direct: async () => "回复",
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  try {
    await plugin.handle({ task: "首轮", sessionId: "peer-A" });
    desktop = "session_other";
    await assert.rejects(plugin.handle({ task: "续聊", sessionId: "peer-A" }), error => {
      assert.ok(error instanceof AgentOperationError);
      assert.equal(error.code, "ZCODE_TASK_FAILED");
      assert.equal(error.stage, "准备或恢复 ZCode 会话");
      assert.doesNotMatch(errorDetails(error), /WorkBuddy|WORKBUDDY/);
      assert.match(errorDetails(error), /ZCode 桌面任务已切换/);
      return true;
    });
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode 排队请求取消后不创建或切换桌面任务", async () => {
  let created = 0;
  const plugin = new ZcodePlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { created++; }, direct: async () => "回复",
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  const controller = new AbortController();
  controller.abort(new Error("已取消"));
  try {
    await assert.rejects(() => plugin.handle({ task: "已取消请求", sessionId: "cancelled", signal: controller.signal }), /已取消/);
    assert.equal(created, 0);
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode 委托将原生任务绑定传给发送端复核", async () => {
  let desktop: string | undefined;
  const expected: Array<string | null | undefined> = [];
  const plugin = new ZcodePlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { desktop = undefined; }, conversationId: async () => desktop,
    direct: async () => "",
    complete: async (_request, _expert, _newTask, expectedConversationId) => { expected.push(expectedConversationId); desktop = "A"; return { text: "回复" }; },
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  try {
    await plugin.handle({ task: "首轮", sessionId: "peer-A" });
    await plugin.handle({ task: "续聊", sessionId: "peer-A" });
    assert.deepEqual(expected, [null, "A"]);
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode CDP 协议错误、页面异常、超时和断线会拒绝请求并清理等待", async () => {
  const original = globalThis.WebSocket;
  let socket: TestWebSocket;
  let reply: "error" | "exception" | "silent" = "error";
  class TestWebSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void; onclose?: () => void; onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() { socket = this; queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    send(raw: string) {
      const { id } = JSON.parse(raw);
      if (reply === "silent") return;
      const response = reply === "error" ? { id, error: { code: -32000, message: "协议失败" } } : { id, result: { exceptionDetails: { text: "页面异常" } } };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(response) }));
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  const client = new ZcodeCdpClient({ timeoutMs: 20, fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "ZCode", webSocketDebuggerUrl: "ws://127.0.0.1:9231/devtools/page/1" }])) });
  const internal = client as any;
  try {
    await client.connect();
    await assert.rejects(() => internal.cdp("Runtime.evaluate"), /协议失败/);
    reply = "exception";
    await assert.rejects(() => internal.evaluate("1"), /页面异常/);
    reply = "silent";
    await assert.rejects(() => internal.cdp("Runtime.evaluate"), /超时/);
    assert.equal(internal.pending.size, 0);
    const pending = internal.cdp("Runtime.evaluate");
    const rejected = assert.rejects(pending, /已关闭|已断开/);
    socket!.close();
    await rejected;
    assert.equal(internal.pending.size, 0);
    assert.equal(client.connected(), false);
  } finally { client.close(); globalThis.WebSocket = original; }
});

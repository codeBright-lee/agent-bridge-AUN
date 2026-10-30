import assert from "node:assert/strict";
import test from "node:test";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { AgentOperationError, errorDetails } from "../src-ts/agent";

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

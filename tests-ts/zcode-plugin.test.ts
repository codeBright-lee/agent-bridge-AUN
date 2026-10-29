import assert from "node:assert/strict";
import test from "node:test";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";
import { ZcodePlugin } from "../src-ts/plugins/zcode";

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
  const client = new WorkbuddyCdpClient({
    timeoutMs: 20,
    targetName: "zcode",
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
  const client = new WorkbuddyCdpClient({
    targetName: "zcode",
    fetchImpl: async () => new Response(JSON.stringify([
      { type: "page", title: "WorkBuddy", url: "app://workbuddy", webSocketDebuggerUrl: "ws://127.0.0.1:9231/devtools/page/1" },
    ])),
  });
  await assert.rejects(() => client.connect(), /未找到 zcode 页面 target/);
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

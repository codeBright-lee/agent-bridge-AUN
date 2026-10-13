import assert from "node:assert/strict";
import test from "node:test";
import { ChatgptCdpClient, ChatgptPlugin, chatgptManifest } from "../src-ts/plugins/chatgpt";

test("ChatGPT 插件通过已连接 CDP 客户端转发请求", async () => {
  const calls: string[] = [];
  const plugin = new ChatgptPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async (text) => { calls.push(text); return "回复"; } } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(await plugin.handle({ task: "你好", sessionId: "s1" }), { text: "回复", sessionId: "s1" });
  assert.deepEqual(calls, ["你好"]);
  assert.equal(chatgptManifest.id, "chatgpt");
  assert.equal((await plugin.health()).details?.remote, false);
  await plugin.deactivate();
});

test("ChatGPT CDP 客户端选择 ChatGPT 页面并建立 WebSocket", async () => {
  let connectedUrl = "";
  const fakeSocket = {
    onopen: undefined as ((event: Event) => void) | undefined,
    onerror: undefined as ((event: Event) => void) | undefined,
    onclose: undefined as ((event: Event) => void) | undefined,
    onmessage: undefined as ((event: MessageEvent) => void) | undefined,
    send() {},
    close() {},
  } as unknown as WebSocket & { onopen?: (event: Event) => void };
  const client = new ChatgptCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "ChatGPT", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/1" }])),
    webSocketFactory: (url) => { connectedUrl = url.href; queueMicrotask(() => fakeSocket.onopen?.(new Event("open"))); return fakeSocket; },
  });
  await client.connect();
  assert.equal(connectedUrl, "ws://127.0.0.1:9230/devtools/page/1");
  assert.equal(client.connected(), true);
  client.close();
});

test("ChatGPT/Codex 桌面端使用 app 页面 target 时可以连接", async () => {
  let connectedUrl = "";
  const client = new ChatgptCdpClient({
    timeoutMs: 100,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "请只回复：CDP连通测试成功", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/2" }])),
    webSocketFactory: (url) => {
      connectedUrl = url.toString();
      return { set onmessage(_: unknown) {}, set onclose(_: unknown) {}, set onerror(_: unknown) {}, set onopen(handler: () => void) { queueMicrotask(handler); }, close() {}, send() {} } as unknown as WebSocket;
    },
  });
  await client.connect();
  assert.equal(connectedUrl, "ws://127.0.0.1:9230/devtools/page/2");
  client.close();
});

test("ChatGPT CDP 只返回本轮新用户消息之后的回复", async () => {
  let messageHandler: ((event: MessageEvent) => void) | undefined;
  let sentText = "";
  let states = 0;
  const expressions: string[] = [];
  const fakeSocket = {
    onopen: undefined as ((event: Event) => void) | undefined,
    onerror: undefined as ((event: Event) => void) | undefined,
    onclose: undefined as ((event: Event) => void) | undefined,
    set onmessage(handler: ((event: MessageEvent) => void) | undefined) { messageHandler = handler; },
    get onmessage() { return messageHandler; },
    send(raw: string) {
      const command = JSON.parse(raw) as { id: number; method: string; params: { text?: string; expression?: string } };
      if (command.method === "Input.insertText") sentText = command.params.text ?? "";
      let value: unknown = true;
      if (command.method === "Runtime.evaluate") {
        const expression = command.params.expression ?? "";
        expressions.push(expression);
        if (expression.includes("findLast((item, index)")) {
          states++;
          value = JSON.stringify(states === 1
            ? { reply: "", active: true }
            : { reply: "本轮回复", active: false });
        } else if (expression.includes("data-chatgpt-conversation-turn-id") && expression.startsWith("JSON.stringify")) value = "[]";
        else if (expression.startsWith("Boolean(document.querySelector")) value = true;
        else if (expression.includes("editor.focus()")) value = true;
        else if (expression.includes("button[aria-label")) value = true;
        else if (expression.includes(".trim() ===")) value = true;
        else value = false;
      }
      queueMicrotask(() => messageHandler?.({ data: JSON.stringify({ id: command.id, result: { result: { value } } }) } as MessageEvent));
    },
    close() {},
  } as unknown as WebSocket & { onopen?: (event: Event) => void };
  const client = new ChatgptCdpClient({
    timeoutMs: 5_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "ChatGPT", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/1" }])),
    webSocketFactory: () => { queueMicrotask(() => fakeSocket.onopen?.(new Event("open"))); return fakeSocket; },
  });
  await client.connect();
  try {
    assert.equal(await client.direct("你好", 5_000), "本轮回复");
    assert.equal(sentText, "你好");
    assert.ok(expressions.some((expression) => expression.includes("data-codex-composer")));
    assert.ok(expressions.some((expression) => expression.includes("data-chatgpt-conversation-turn-id")));
    assert.ok(expressions.some((expression) => expression.includes("data-user-message-bubble")));
    assert.ok(expressions.some((expression) => expression.includes("button[aria-label")));
    assert.ok(expressions.some((expression) => expression.includes("data-content-search-unit-key")));
  } finally { client.close(); }
});

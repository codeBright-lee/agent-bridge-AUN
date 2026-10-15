import assert from "node:assert/strict";
import test from "node:test";
import { DoubaoCdpClient, doubaoStreamErrorMessage, requestBody, responseTextScript } from "../src-ts/plugins/doubao/cdp-client";

test("未配置豆包参数时保留默认 CDP 端口", async () => {
  let url = "";
  const client = new DoubaoCdpClient({ port: undefined, conversationId: undefined, botId: undefined, timeoutMs: undefined, fetchImpl: async (input) => { url = String(input); return new Response("[]"); } });
  await assert.rejects(client.connect(), /未找到豆包/);
  assert.match(url, /:\d+\/json$/);
});

test("请求可显式携带飞书伙伴标识", () => {
  const body = JSON.parse(requestBody("查询我的飞书文档", "conversation", "bot", ["feishu"]));
  assert.equal(body.option.aggregate_params.mention_plugin_list, '["feishu"]');
});

test("豆包新版 FULL_MSG_NOTIFY 事件可提取回复文本", () => {
  const message = { data: { message: { content: { content_block: [{ content: { text_block: { text: "测试回复" } } }] } } } };
  const extract = new Function(`return (${responseTextScript})`)() as (value: unknown) => string[];
  assert.deepEqual(extract(message), ["测试回复"]);
  assert.deepEqual(extract(null), []);
});

test("豆包流式错误返回平台错误码和公开错误消息", () => {
  const message = doubaoStreamErrorMessage(JSON.stringify({ error_code: 710022004, error_msg: "rate limited", detail: "private-token" }));
  assert.equal(message, "豆包平台返回错误（错误码 710022004）：rate limited");
  assert.doesNotMatch(message, /private-token/);
});

test("豆包错误兼容旧版 code 字段", () => {
  assert.equal(doubaoStreamErrorMessage(JSON.stringify({ code: "E_LIMIT" })), "豆包平台返回流式错误（错误码 E_LIMIT）");
});

test("停止豆包客户端时向页面发送请求取消指令", async () => {
  const original = globalThis.WebSocket;
  const messages: string[] = [];
  class TestWebSocket {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(_url: string) { queueMicrotask(() => this.onopen?.()); }
    send(raw: string) {
      messages.push(raw);
      const request = JSON.parse(raw) as { id: number; method: string };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value: "ok" } } }) }));
    }
    close() {}
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  try {
    const client = new DoubaoCdpClient({ fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "https://www.doubao.com/chat/test", webSocketDebuggerUrl: "ws://test" }])) });
    await client.connect();
    const pending = client.direct("停止测试").catch((error: unknown) => String(error));
    await new Promise((resolve) => setImmediate(resolve));
    await client.cancel();
    assert.match(messages.map((message) => JSON.parse(message).params?.expression ?? "").join("\n"), /new AbortController\(\).*signal: window\.__mab_doubao_controller\.signal/s);
    assert.match(messages.at(-1) ?? "", /__mab_doubao_controller\?\.abort\(\)/);
    assert.match(await pending, /请求已取消/);
    client.close();
  } finally { globalThis.WebSocket = original; }
});

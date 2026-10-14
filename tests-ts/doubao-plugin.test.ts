import assert from "node:assert/strict";
import test from "node:test";
import { DoubaoCdpClient, requestBody, responseTextScript } from "../src-ts/plugins/doubao/cdp-client";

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

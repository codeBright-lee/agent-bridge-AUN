import assert from "node:assert/strict";
import test from "node:test";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";

test("未配置豆包参数时保留默认 CDP 端口", async () => {
  let url = "";
  const client = new DoubaoCdpClient({ port: undefined, conversationId: undefined, botId: undefined, timeoutMs: undefined, fetchImpl: async (input) => { url = String(input); return new Response("[]"); } });
  await assert.rejects(client.connect(), /未找到豆包/);
  assert.match(url, /:\d+\/json$/);
});

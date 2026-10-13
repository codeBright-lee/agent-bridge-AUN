import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { WSClient } from "@larksuiteoapi/node-sdk";
import { FeishuClient, parseFeishuEvent } from "../src-ts/plugins/feishu/client";

test("飞书长连接使用官方 SDK 且握手失败不能报连接成功", async () => {
  let failed = false;
  const start = mock.method(WSClient.prototype, "start", async function (this: any) {
    if (failed) this.onError(new Error("应用未开启长连接")); else this.onReady();
  });
  const originalClose = WSClient.prototype.close;
  const close = mock.method(WSClient.prototype, "close", function (this: WSClient, params?: { force?: boolean }) { originalClose.call(this, params); });
  const client = new FeishuClient({ app_id: "cli_test", app_secret: "private" });
  try {
    await client.start(async () => undefined);
    assert.equal(start.mock.calls.length, 1);
    client.close();
    assert.equal(close.mock.calls.length, 1);
    failed = true;
    await assert.rejects(client.start(async () => undefined), /应用未开启长连接/);
    assert.equal(close.mock.calls.length, 2);
  } finally { client.close(); start.mock.restore(); close.mock.restore(); }
});

test("解析飞书文本事件并忽略非文本消息", () => {
  assert.deepEqual(parseFeishuEvent({ event: { sender: { sender_id: { open_id: "ou_1" } }, message: { message_id: "om_1", chat_id: "oc_1", message_type: "text", content: JSON.stringify({ text: "你好" }) } } }), { messageId: "om_1", peerId: "ou_1", chatId: "oc_1", text: "你好" });
  assert.equal(parseFeishuEvent({ event: { sender: { sender_id: { open_id: "ou_1" } }, message: { message_id: "om_2", message_type: "image", content: "{}" } } }), undefined);
});

import assert from "node:assert/strict";
import test from "node:test";
import { parseFeishuEvent } from "../src-ts/plugins/feishu/client";

test("解析飞书文本事件并忽略非文本消息", () => {
  assert.deepEqual(parseFeishuEvent({ event: { sender: { sender_id: { open_id: "ou_1" } }, message: { message_id: "om_1", chat_id: "oc_1", message_type: "text", content: JSON.stringify({ text: "你好" }) } } }), { messageId: "om_1", peerId: "ou_1", chatId: "oc_1", text: "你好" });
  assert.equal(parseFeishuEvent({ event: { sender: { sender_id: { open_id: "ou_1" } }, message: { message_id: "om_2", message_type: "image", content: "{}" } } }), undefined);
});

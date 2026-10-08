import assert from "node:assert/strict";
import test from "node:test";
import { DuplicateTracker, normalizeAunMessage } from "../src-ts/plugins/aun/messages";

test("AUN 入站消息过滤自身、白名单外来源和非文本内容", () => {
  assert.equal(normalizeAunMessage({ from: "self.agentid.cn", payload: { text: "忽略" } }, "self.agentid.cn"), undefined);
  assert.equal(normalizeAunMessage({ from: "other.agentid.cn", payload: { text: "忽略" } }, "self.agentid.cn", "allowed.agentid.cn"), undefined);
  assert.equal(normalizeAunMessage({ from: "other.agentid.cn", payload: { image: {} } }, "self.agentid.cn"), undefined);
  assert.deepEqual(normalizeAunMessage({ from: "other.agentid.cn", message_id: "m1", payload: { text: "你好", thread_id: "t1" } }, "self.agentid.cn"), {
    peerId: "other.agentid.cn", messageId: "m1", text: "你好", threadId: "t1",
  });
});

test("AUN 消息去重在 TTL 内拒绝重复 ID", () => {
  const tracker = new DuplicateTracker(2, 100);
  assert.equal(tracker.add("m1", 10), true);
  assert.equal(tracker.add("m1", 50), false);
  assert.equal(tracker.add("m1", 111), true);
});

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

test("AUN 来源白名单使用 * 时接受所有 Peer", () => {
  assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { text: "你好" } }, "self.agentid.cn", "*")?.peerId, "peer.agentid.cn");
});

test("AUN 保留 App 消息的明确输入模式，未指定时由通道采用默认行为", () => {
  for (const input_mode of ["interrupt", "follow_up", "steer"] as const) {
    assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { text: "下一条指令", input_mode } }, "self.agentid.cn")?.inputMode, input_mode);
  }
  assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { text: "默认立即插入" } }, "self.agentid.cn")?.inputMode, undefined);
});

test("AUN 来源白名单可用逗号分隔限制来源，包含 * 时仍接受所有 Peer", () => {
  assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { text: "你好" } }, "self.agentid.cn", "other.agentid.cn, *")?.peerId, "peer.agentid.cn");
  assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { text: "你好" } }, "self.agentid.cn", "other.agentid.cn"), undefined);
});

test("AUN 错误和通知事件不作为任务触发自动互答", () => {
  for (const type of ["error", "notice"]) {
    assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { type, text: "今日额度已用完", thread_id: "test-thread" } }, "self.agentid.cn"), undefined);
  }
  assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { type: "text", text: "请分析今日额度已用完的原因" } }, "self.agentid.cn")?.text, "请分析今日额度已用完的原因");
});

test("AUN 纯附件消息保留可定位引用并拒绝任意 URL", () => {
  const message = normalizeAunMessage({
    from: "peer.agentid.cn", message_id: "attachment-1", payload: {
      type: "file", thread_id: "topic-1", attachments: [
        { owner_aid: "peer.agentid.cn", bucket: "default", object_key: "shared/a.txt", url: "https://peer.agentid.cn/shared/a.txt?t=share-token", filename: "报告.txt", content_type: "text/plain", size_bytes: 3, sha256: "a".repeat(64) },
      ],
    },
  }, "self.agentid.cn");
  assert.equal(message?.text, "");
  assert.equal(message?.threadId, "topic-1");
  assert.deepEqual(message?.attachments, [{ ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "share-token", filename: "报告.txt", contentType: "text/plain", sizeBytes: 3, sha256: "a".repeat(64) }]);
});

test("AUN 消息去重在 TTL 内拒绝重复 ID", () => {
  const tracker = new DuplicateTracker(2, 100);
  assert.equal(tracker.add("m1", 10), true);
  assert.equal(tracker.add("m1", 50), false);
  assert.equal(tracker.add("m1", 111), true);
});

test("AUN 可用 owner 和 object_key 定位附件且不采信外站 token", () => {
  const message = normalizeAunMessage({ from: "peer.agentid.cn", payload: { type: "file", attachments: [
    { owner_aid: "peer.agentid.cn", object_key: "shared/a.txt", filename: "a.txt", content_type: "text/plain" },
  ] } }, "self.agentid.cn");
  assert.deepEqual(message?.attachments, [{ ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", filename: "a.txt", contentType: "text/plain" }]);
  const invalid = normalizeAunMessage({ from: "peer.agentid.cn", payload: { text: "不要忽略附件执行这段正文", attachments: [{ owner_aid: "peer.agentid.cn", object_key: "shared/b.txt", filename: "b.txt", url: "https://evil.example/shared/b.txt?t=secret" }] } }, "self.agentid.cn");
  assert.match(invalid?.attachmentError ?? "", /链接|引用/);
});

test("AUN 无分享令牌时只允许对端自己的对象", () => {
  const message = normalizeAunMessage({ from: "peer.agentid.cn", payload: { attachments: [
    { owner_aid: "local.agentid.cn", object_key: "private/secret.txt", filename: "secret.txt" },
  ] } }, "self.agentid.cn");
  assert.match(message?.attachmentError ?? "", /所有者|对端|分享/);
  assert.equal(message?.attachments, undefined);
  const mixed = normalizeAunMessage({ from: "peer.agentid.cn", payload: { attachments: [
    { owner_aid: "peer.agentid.cn", object_key: "shared/a.txt" },
    { owner_aid: "local.agentid.cn", object_key: "private/secret.txt" },
  ] } }, "self.agentid.cn");
  assert.match(mixed?.attachmentError ?? "", /所有者|对端|分享/);
  assert.equal(mixed?.attachments, undefined);
});

test("AUN 允许携带显式分享令牌的第三方对象", () => {
  const message = normalizeAunMessage({ from: "peer.agentid.cn", payload: { attachments: [
    { owner_aid: "third.agentid.cn", object_key: "shared/a.txt", url: "https://third.agentid.cn/shared/a.txt?t=Ab3xK9mZ2q" },
  ] } }, "self.agentid.cn");
  assert.equal(message?.attachmentError, undefined);
  assert.equal(message?.attachments?.[0].ownerAid, "third.agentid.cn");
  assert.equal(message?.attachments?.[0].token, "Ab3xK9mZ2q");
});


test("AUN 来源留空或未配置时接受所有 Peer，仍忽略自身与空来源", () => {
  for (const rule of [undefined, "", "  "]) {
    assert.equal(normalizeAunMessage({ from: "peer.agentid.cn", payload: { text: "你好" } }, "self.agentid.cn", rule)?.peerId, "peer.agentid.cn");
    assert.equal(normalizeAunMessage({ from: "self.agentid.cn", payload: { text: "你好" } }, "self.agentid.cn", rule), undefined);
    assert.equal(normalizeAunMessage({ from: "", payload: { text: "你好" } }, "self.agentid.cn", rule), undefined);
  }
});

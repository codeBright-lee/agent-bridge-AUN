import assert from "node:assert/strict";
import test from "node:test";
import { aunGroupConversationKey, parseAunGroupMessage } from "../src-ts/plugins/aun/group-messages";

const selfAid = "self.agentid.cn";
const senderAid = "sender.agentid.cn";
const groupAid = "work.agentid.cn";
const loadSdk = new Function("return import('@agentunion/fastaun')") as () => Promise<{ normalizeGroupAid: (raw: unknown) => string }>;
const sdk = loadSdk();

test("群业务卡片和操作消息不转换为新的模型对话", async () => {
  const { normalizeGroupAid } = await sdk;
  for (const type of ["action_card", "widget_card", "action_card_reply", "widget_card_reply", "menu.query", "menu.response", "input.receipt", "task.update", "group.rules.updated"]) {
    assert.equal(parseAunGroupMessage(event(groupAid, { payload: { type, text: "操作提示正文", actions: [{ id: "confirm", label: "确认" }] } }), selfAid, normalizeGroupAid), undefined, type);
  }
  assert.ok(parseAunGroupMessage(event(), selfAid, normalizeGroupAid));
  assert.ok(parseAunGroupMessage(event(groupAid, { payload: { type: "audio", url: "https://example.invalid/audio" } }), selfAid, normalizeGroupAid));
});

function event(groupId = groupAid, overrides: Record<string, unknown> = {}) {
  return {
    group_id: groupId,
    from: senderAid,
    encrypted: true,
    message_id: "message-1",
    envelope: { group_id: groupId, from: senderAid, encrypted: true },
    payload: { type: "text", text: "群消息", thread_id: "topic-1" },
    ...overrides,
  };
}

test("按 SDK 群 AID 规范接收旧式与新式群事件信封", async () => {
  const { normalizeGroupAid } = await sdk;
  const old = parseAunGroupMessage(event("group.agentid.cn/Work"), selfAid, normalizeGroupAid);
  const current = parseAunGroupMessage(event(groupAid), selfAid, normalizeGroupAid);
  assert.deepEqual(old, {
    groupAid,
    senderAid,
    encrypted: true,
    threadId: "topic-1",
    messageId: "message-1",
    payload: { type: "text", text: "群消息", thread_id: "topic-1" },
  });
  assert.equal(current?.groupAid, groupAid);
  const plain = parseAunGroupMessage(event(groupAid, { encrypted: false, envelope: { group_id: groupAid, from: senderAid, encrypted: false } }), selfAid, normalizeGroupAid);
  assert.equal(plain?.encrypted, false);
});

test("群和发言人只取自信封，顶层只保留 SDK 消息 ID 与兼容别名", async () => {
  const { normalizeGroupAid } = await sdk;
  const payload = { type: "text", text: "无话题群消息" };
  const result = parseAunGroupMessage({
    envelope: { group_id: "group.agentid.cn/work", from: senderAid, encrypted: true },
    message_id: "sdk-message",
    sender_aid: senderAid,
    group_id: groupAid,
    group_aid: groupAid,
    payload,
  }, selfAid, normalizeGroupAid);
  assert.deepEqual(result, { groupAid, senderAid, encrypted: true, messageId: "sdk-message", payload });
  assert.equal(result?.payload, payload);
  assert.equal(parseAunGroupMessage({ envelope: { group_id: groupAid, from: senderAid, encrypted: false }, message_id: "plain", payload }, selfAid, normalizeGroupAid)?.encrypted, false);
});

test("拒绝顶层和 SDK 信封中互相矛盾的群、发言人或加密字段", async () => {
  const { normalizeGroupAid } = await sdk;
  assert.equal(parseAunGroupMessage(event(groupAid, { group_id: "other.agentid.cn" }), selfAid, normalizeGroupAid), undefined);
  assert.equal(parseAunGroupMessage(event(groupAid, { from: "other.agentid.cn" }), selfAid, normalizeGroupAid), undefined);
  assert.equal(parseAunGroupMessage(event(groupAid, { encrypted: false }), selfAid, normalizeGroupAid), undefined);
  for (const field of ["group_id", "group_aid"]) {
    assert.equal(parseAunGroupMessage(event(groupAid, { [field]: "other.agentid.cn" }), selfAid, normalizeGroupAid), undefined, field);
    assert.equal(parseAunGroupMessage(event(groupAid, { envelope: { group_id: groupAid, group_aid: "other.agentid.cn", from: senderAid, encrypted: true } }), selfAid, normalizeGroupAid), undefined);
  }
  for (const field of ["from", "from_aid", "sender_aid"]) {
    assert.equal(parseAunGroupMessage(event(groupAid, { [field]: "other.agentid.cn" }), selfAid, normalizeGroupAid), undefined, field);
  }
});

test("私聊携带业务层群字段仍不能成为群事件", async () => {
  const { normalizeGroupAid } = await sdk;
  const payload = { type: "text", text: "私聊", group_id: groupAid };
  for (const value of [
    { from: senderAid, encrypted: true, payload },
    { envelope: { from: senderAid, encrypted: true }, message_id: "private", payload },
    event(groupAid, { envelope: { from: senderAid, encrypted: true }, payload }),
  ]) {
    assert.equal(parseAunGroupMessage(value, selfAid, normalizeGroupAid), undefined);
  }
});

test("拒绝私聊、无效信封、自发消息和自动回复", async () => {
  const { normalizeGroupAid } = await sdk;
  for (const value of [
    null,
    {},
    [],
    { ...event(), envelope: undefined },
    event(groupAid, { envelope: [] }),
    event(groupAid, { envelope: { group_id: groupAid, from: senderAid } }),
    event(groupAid, { envelope: { group_id: groupAid, from: senderAid, encrypted: "true" } }),
    event(groupAid, { envelope: { group_id: groupAid, from: senderAid, encrypted: false } }),
    event(groupAid, { envelope: { group_id: groupAid, from: "invalid", encrypted: true } }),
    event(groupAid, { group_aid: 42 }),
    event("bad@group"),
    event("invalid"),
    event(groupAid, { message_id: "" }),
    event(groupAid, { message_id: undefined }),
    event(groupAid, { message_id: "  " }),
    event(groupAid, { payload: null }),
    event(groupAid, { payload: [] }),
    event(groupAid, { payload: "not-an-object" }),
    event(groupAid, { payload: { text: "话题无效", thread_id: 42 } }),
    event(groupAid, { envelope: { group_id: groupAid, from: selfAid, encrypted: true }, from: selfAid }),
    event(groupAid, { payload: { type: "text", role: "reply", text: "自动回复" } }),
  ]) {
    assert.equal(parseAunGroupMessage(value, selfAid, normalizeGroupAid), undefined);
  }
  assert.equal(parseAunGroupMessage(event(), "invalid", normalizeGroupAid), undefined);
});

test("复用既有自动回复识别，避免群内自动互答", async () => {
  const { normalizeGroupAid } = await sdk;
  for (const role of ["reply", "response", "assistant", "result", "ack"]) {
    assert.equal(parseAunGroupMessage(event(groupAid, { payload: { type: "text", role, text: "自动回复" } }), selfAid, normalizeGroupAid), undefined, role);
  }
  for (const type of ["error", "notice", "event", "topic-renamed", "tool_call", "tool_result", "thought", "status", "task.status"]) {
    assert.equal(parseAunGroupMessage(event(groupAid, { payload: { type, text: "状态事件" } }), selfAid, normalizeGroupAid), undefined, type);
  }
});

test("会话键按本机、群和话题隔离，同群同话题不按发言人拆分", async () => {
  const { normalizeGroupAid } = await sdk;
  const first = parseAunGroupMessage(event(), selfAid, normalizeGroupAid)!;
  const sameConversation = parseAunGroupMessage(event(groupAid, {
    from: "other.agentid.cn",
    envelope: { group_id: groupAid, from: "other.agentid.cn", encrypted: true },
    message_id: "message-2",
  }), selfAid, normalizeGroupAid)!;
  const otherGroup = parseAunGroupMessage(event("second.agentid.cn"), selfAid, normalizeGroupAid)!;
  const otherTopic = parseAunGroupMessage(event(groupAid, { payload: { type: "text", text: "另一个话题", thread_id: "topic-2" } }), selfAid, normalizeGroupAid)!;
  assert.equal(aunGroupConversationKey(selfAid, first), aunGroupConversationKey(selfAid, sameConversation));
  assert.notEqual(aunGroupConversationKey(selfAid, first), aunGroupConversationKey(selfAid, otherGroup));
  assert.notEqual(aunGroupConversationKey(selfAid, first), aunGroupConversationKey(selfAid, otherTopic));
  assert.notEqual(aunGroupConversationKey(selfAid, first), aunGroupConversationKey("other-self.agentid.cn", first));
  assert.deepEqual(JSON.parse(aunGroupConversationKey(selfAid, first)), [selfAid, "group", groupAid, "topic-1"]);
});

test("无话题和空话题共用本群主会话，群键与私聊键不同", async () => {
  const { normalizeGroupAid } = await sdk;
  const noTopic = parseAunGroupMessage(event(groupAid, { payload: { type: "text", text: "群主会话" } }), selfAid, normalizeGroupAid)!;
  const emptyTopic = parseAunGroupMessage(event(groupAid, { payload: { type: "text", text: "群主会话", thread_id: "" } }), selfAid, normalizeGroupAid)!;
  assert.equal(aunGroupConversationKey(selfAid, noTopic), aunGroupConversationKey(selfAid, emptyTopic));
  assert.deepEqual(JSON.parse(aunGroupConversationKey(selfAid, noTopic)), [selfAid, "group", groupAid, ""]);
  assert.notEqual(aunGroupConversationKey(selfAid, noTopic), JSON.stringify([selfAid, groupAid, ""]));
});

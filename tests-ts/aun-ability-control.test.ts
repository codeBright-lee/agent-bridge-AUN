import assert from "node:assert/strict";
import test from "node:test";
import { parseAbilityControl, parseAbilityControlMessage } from "../src-ts/plugins/aun/ability-control";

const providerAid = "provider.agentid.cn";
const ownerAid = "owner.agentid.cn";
const key = "a".repeat(64);
const confirmationFingerprint = "b".repeat(64);
const command = `/ability approve ${key} ${confirmationFingerprint}`;
const event = (extra: Record<string, unknown> = {}) => ({
  from: ownerAid, to: providerAid, encrypted: true, message_id: "消息一",
  payload: { type: "text", text: command, thread_id: "话题一" }, ...extra,
});

test("Ability 管理解析无参数命令", () => {
  for (const action of ["help", "list", "revoke", "pending", "grants"]) {
    assert.deepEqual(parseAbilityControl(`/ability ${action}`), { action });
  }
});

test("Ability 管理解析完整发布列表和审批指纹", () => {
  assert.deepEqual(parseAbilityControl("/ability publish agent/status/readiness agent/task/run"), {
    action: "publish", paths: ["agent/status/readiness", "agent/task/run"],
  });
  for (const action of ["approve", "reject"]) {
    assert.deepEqual(parseAbilityControl(`/ability ${action} ${key} ${confirmationFingerprint}`), { action, key, confirmationFingerprint });
  }
  assert.deepEqual(parseAbilityControl("  /ability   list  "), { action: "list" });
});

test("普通正文和引用中的 Ability 命令不被执行", () => {
  for (const text of ["确认一下", "拒绝吧", "请使用 /ability list 查询", "> /ability list", "```\n/ability list\n```", "/ability-owner abc"]) {
    assert.equal(parseAbilityControl(text), undefined);
  }
});

test("Owner 可用精确确认或拒绝命令处理当前审批视图", () => {
  assert.deepEqual(parseAbilityControl("确认"), { action: "confirm-view" });
  assert.deepEqual(parseAbilityControl("拒绝"), { action: "reject-view" });
  assert.deepEqual(parseAbilityControlMessage(event({ payload: { type: "text", text: "确认" } }), providerAid, ownerAid)?.command, { action: "confirm-view" });
  assert.deepEqual(parseAbilityControlMessage(event({ payload: { type: "text", text: "拒绝" } }), providerAid, ownerAid)?.command, { action: "reject-view" });
});

test("Owner 可使用持续授权措辞并按编号选择已展示清单", () => {
  assert.deepEqual(parseAbilityControl("永久允许该 Peer 使用此能力"), { action: "grant-view", grantDurationMs: null });
  assert.deepEqual(parseAbilityControl("允许该 Peer 使用此能力12小时"), { action: "grant-view", grantDurationMs: 43_200_000 });
  assert.deepEqual(parseAbilityControl("1,2,4"), { action: "select-view", indexes: [1, 2, 4] });
  assert.deepEqual(parseAbilityControl("1 2 4"), { action: "select-view", indexes: [1, 2, 4] });
  assert.throws(() => parseAbilityControl("0"), /编号|格式/);
  assert.throws(() => parseAbilityControl("1,1"), /重复/);
});

test("Ability 管理只接受单条完整命令和规定参数数量", () => {
  for (const text of ["/ability", "/ability unknown", "/ability list extra", "/ability publish", `/ability approve ${key}`, `/ability reject ${key} ${confirmationFingerprint} extra`, "/ability list\n/ability pending", "/ability\tlist"]) {
    assert.throws(() => parseAbilityControl(text), /命令|参数|格式/);
  }
});

test("Ability 发布路径和审批摘要必须符合协议格式", () => {
  for (const path of ["agent", "Agent/status", "/agent/status", "agent/status/", "agent//status"]) {
    assert.throws(() => parseAbilityControl(`/ability publish ${path}`), /路径|格式/);
  }
  assert.throws(() => parseAbilityControl("/ability publish agent/status agent/status"), /重复/);
  assert.throws(() => parseAbilityControl(`/ability approve abc ${confirmationFingerprint}`), /指纹|格式/);
  assert.throws(() => parseAbilityControl(`/ability approve ${key} ${"B".repeat(64)}`), /指纹|格式/);
});

test("Ability 发布路径使用插件定义允许的协议字符", () => {
  assert.deepEqual(parseAbilityControl("/ability publish agent/v2.1_status/run-test"), {
    action: "publish", paths: ["agent/v2.1_status/run-test"],
  });
  assert.throws(() => parseAbilityControl("/ability publish protocol/discover"), /路径|保留/);
  assert.throws(() => parseAbilityControl("/ability publish definitions/private/read"), /路径|保留/);
});

test("Ability 控制文本长度有上限", () => {
  assert.throws(() => parseAbilityControl(`/ability publish agent/${"a".repeat(5000)}`), /长度|过长/);
  assert.throws(() => parseAbilityControl(`/ability ${"x".repeat(5000)}`), /长度|过长/);
  assert.throws(() => parseAbilityControl(`${" ".repeat(5000)}/ability list`), /长度|过长/);
  assert.deepEqual(parseAbilityControl(`/ability list${" ".repeat(4096 - "/ability list".length)}`), { action: "list" });
});

test("Owner 的确认或拒绝同样要求完整私聊身份校验", () => {
  for (const text of ["确认", "拒绝"]) {
    const payload = { type: "text", text };
    assert.throws(() => parseAbilityControlMessage(event({ payload, encrypted: false }), providerAid, ownerAid), /加密私聊/);
    assert.throws(() => parseAbilityControlMessage(event({ payload, from: "peer.agentid.cn" }), providerAid, ownerAid), /Owner/);
    assert.throws(() => parseAbilityControlMessage(event({ payload, group_id: "工作群" }), providerAid, ownerAid), /私聊/);
  }
  for (const text of [" 确认", "确认\n", "拒绝一次"]) assert.equal(parseAbilityControl(text), undefined);
});

test("Ability 控制兼容对象正文并保留线程和消息标识", () => {
  assert.deepEqual(parseAbilityControlMessage(event(), providerAid, ownerAid), {
    command: { action: "approve", key, confirmationFingerprint }, peerId: ownerAid, messageId: "消息一", threadId: "话题一",
  });
});

test("Ability 控制兼容字符串正文和认证信封来源", () => {
  assert.deepEqual(parseAbilityControlMessage(event({ payload: "/ability list" }), providerAid, ownerAid), {
    command: { action: "list" }, peerId: ownerAid, messageId: "消息一",
  });
  assert.deepEqual(parseAbilityControlMessage({ encrypted: true, envelope: { from: ownerAid, to: providerAid }, payload: "/ability pending" }, providerAid, ownerAid), {
    command: { action: "pending" }, peerId: ownerAid,
  });
});

test("Ability 控制不处理普通聊天和非对象 SDK 事件", () => {
  for (const value of [undefined, null, "聊天", [], {}, event({ payload: { text: "你好" } })]) {
    assert.equal(parseAbilityControlMessage(value, providerAid, ownerAid), undefined);
  }
});

test("Ability 控制只能由本机配置的 Owner 发送加密私聊", () => {
  assert.throws(() => parseAbilityControlMessage(event(), providerAid), /Owner.*配置|配置.*Owner/);
  assert.throws(() => parseAbilityControlMessage(event({ from: "peer.agentid.cn" }), providerAid, ownerAid), /Owner/);
  assert.throws(() => parseAbilityControlMessage(event({ encrypted: false }), providerAid, ownerAid), /加密私聊/);
});

test("Ability 控制检查所有存在的来源、收件者和信封身份", () => {
  const other = "other.agentid.cn";
  for (const extra of [
    { to: other }, { sender_aid: other }, { from: undefined },
    { payload: { type: "text", text: command, from: other } },
    { payload: { type: "text", text: command, to: other } },
    { envelope: { from: other, to: providerAid } },
    { envelope: { from: ownerAid, to: other } },
    { envelope: { from: ownerAid, to: providerAid, sender_aid: other } },
    { envelope: "无效信封" },
  ]) {
    assert.throws(() => parseAbilityControlMessage(event(extra), providerAid, ownerAid), /身份|来源|信封|收件|Owner/);
  }
  assert.equal(parseAbilityControlMessage(event({ envelope: { from: ownerAid, to: providerAid, sender_aid: ownerAid } }), providerAid, ownerAid)?.peerId, ownerAid);
});

test("Ability 控制拒绝群消息、通知、错误及附件消息", () => {
  for (const extra of [
    { group_id: "工作群" }, { group_aid: "group.agentid.cn" }, { chat_type: "group" },
    { envelope: { from: ownerAid, group_id: "工作群" } },
    { payload: { text: command, group_id: "工作群" } },
    ...["notice", "error", "file", "image", "ability"].map(type => ({ payload: { type, text: command } })),
    { payload: { text: command, attachments: [] } },
  ]) {
    assert.throws(() => parseAbilityControlMessage(event(extra), providerAid, ownerAid), /私聊|文本|附件/);
  }
});

test("App 审批卡片按完整动作值解析，保留原申请键及线程", () => {
  const payload = { type: "action_card_reply", card_message_id: "审批卡片一", ref_message_id: "审批卡片一",
    action_value: `${command} permanent`, value: `${command} permanent`, action_label: "永久允许", behavior: "reply", thread_id: "话题一" };
  const parsed = parseAbilityControlMessage(event({ payload }), providerAid, ownerAid)!;
  assert.deepEqual(parsed.command, { action: "approve", key, confirmationFingerprint, grantDurationMs: null });
  assert.equal(parsed.threadId, "话题一");
  assert.throws(() => parseAbilityControlMessage(event({ payload: { ...payload, behavior: "compose" } }), providerAid, ownerAid), /卡片回复无效/);
  assert.throws(() => parseAbilityControlMessage(event({ payload: { ...payload, value: "确认" } }), providerAid, ownerAid), /卡片回复无效/);
  assert.throws(() => parseAbilityControlMessage(event({ payload, encrypted: false }), providerAid, ownerAid), /加密私聊/);
});

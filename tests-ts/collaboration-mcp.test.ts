import assert from "node:assert/strict";
import test from "node:test";
import { COLLABORATION_TOOLS, collaborationToolInput, maskInvalidatedCollaborationResponse } from "../src-ts/plugins/aun/collaboration-mcp";

test("协作原生工具公布协作和好友动作，工具参数不包含身份或调用链", () => {
  assert.deepEqual(COLLABORATION_TOOLS.map(tool => tool.name), ["aun_self", "aun_catalog", "aun_discover", "aun_devices", "aun_call", "aun_result",
    "aun_friends", "aun_friend_invite", "aun_friend_status", "aun_friend_approve", "aun_friend_reject"]);
  for (const tool of COLLABORATION_TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const field of ["selfAid", "sessionId", "action", "chain"]) assert.equal(Object.hasOwn(tool.inputSchema.properties, field), false);
  }
  assert.deepEqual(collaborationToolInput("aun_self", {}), { action: "self" });
  assert.deepEqual(collaborationToolInput("aun_friend_invite", { peerAid: "peer.agentid.cn", introduction: "希望协作" }), { action: "friend_invite", peerAid: "peer.agentid.cn", introduction: "希望协作" });
  assert.deepEqual(collaborationToolInput("aun_result", { requestId: "原请求", waitSeconds: 0 }), { action: "result", requestId: "原请求", waitSeconds: 0 });
});

test("协作原生工具拒绝未知工具、缺失业务参数和无关字段", () => {
  assert.throws(() => collaborationToolInput("unknown", {}), /未知协作工具/);
  assert.throws(() => collaborationToolInput("aun_self", { sessionId: "无关字段" }), /参数/);
  assert.throws(() => collaborationToolInput("aun_call", {}), /参数/);
  assert.throws(() => collaborationToolInput("aun_discover", { providerAid: "agent", windowSeconds: 31 }), /参数/);
});

test("桌面共用遮罩只保留安全原请求和发送状态，剥离正文目录与附件", () => {
  const mask = maskInvalidatedCollaborationResponse;
  assert.equal(typeof mask, "function");
  for (const sent of [true, false, null]) {
    const response = { ok: true, message: "旧正文", data: { request_id: "original-one", sent, result: { text: "旧结果" }, agents: ["旧目录"] }, attachments: ["旧附件"] };
    const output = mask(response);
    assert.equal(output.ok, false);
    assert.deepEqual(output.data, { code: "COLLABORATION_CONTEXT_EXPIRED", sent, may_have_executed: sent !== false,
      request_id: "original-one", next_action: { action: "result", requestId: "original-one", resend_allowed: false } });
    assert.doesNotMatch(JSON.stringify(output), /旧正文|旧结果|旧目录|旧附件/);
  }
  assert.deepEqual(mask({ ok: true, message: "旧正文", data: { request_id: "无效编号", sent: true } }).data, { code: "COLLABORATION_CONTEXT_EXPIRED", sent: false, may_have_executed: false });
});

test("好友回执经过宿主和桌面两次失效遮罩仍保留原邀请查询路径", () => {
  const saved = { ok: true, message: "原好友信息", data: { inviteId: "friend-saved", sent: false, may_have_executed: true, peer: "原对方信息",
    next_action: { action: "friend_status", inviteId: "friend-saved", resend_allowed: false } } };
  const once = maskInvalidatedCollaborationResponse(saved), twice = maskInvalidatedCollaborationResponse(once);
  assert.deepEqual(once, twice); assert.equal(twice.data.may_have_executed, true); assert.equal(twice.data.sent, false);
  assert.deepEqual(twice.data.next_action, { action: "friend_status", inviteId: "friend-saved", resend_allowed: false });
  assert.doesNotMatch(JSON.stringify(twice), /原好友信息|原对方信息/);
});

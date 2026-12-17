import assert from "node:assert/strict";
import test from "node:test";
import { AunCollaborationService } from "../src-ts/plugins/aun/collaboration-service";
import { CollaborationContextStore } from "../src-ts/plugins/aun/collaboration-context";

const selfAid = "desktop.agentid.cn", managerAid = "manager.agentid.cn";
test("桌面好友工具固定当前身份，透传好友结果和审批权限错误，拒绝跨身份参数", async () => {
  const instance = {}, contexts = new CollaborationContextStore(() => [{ pluginId: "workbuddy", instance, selfAid, managerAid, bindingVersion: "one" }]);
  const handle = contexts.issue(instance, { pluginId: "workbuddy", nativeSessionId: "first", toolCallId: "friend-one" });
  const calls: unknown[] = [];
  const service = new AunCollaborationService({ dataDir: "/unused", readContext: () => contexts.read(handle),
    readAunFile: async () => { throw new Error("不应读取文件"); },
    peerMessaging: { send: async () => { throw new Error("不应发普通消息"); }, query: async () => { throw new Error("不应查询普通消息"); } },
    friends: async (aid: string, input: any) => {
      calls.push({ aid, input });
      if (input.action === "friend_approve" || input.action === "friend_reject") throw Object.assign(new Error("只有真实 Owner 可以审批"), { code: "FRIEND_OWNER_REQUIRED" });
      return { inviteId: "friend-one", state: "queued" };
    },
  } as any);
  for (const input of [{ action: "friends" }, { action: "friend_invite", peerAid: "peer.agentid.cn", introduction: "希望协作" },
    { action: "friend_status", inviteId: "friend-one" }]) {
    const response = await service.execute(input); assert.equal(response.ok, true, response.message); assert.equal(response.data.state, "queued");
  }
  assert.ok(calls.every((item: any) => item.aid === selfAid));
  for (const action of ["friend_approve", "friend_reject"]) {
    const response = await service.execute({ action, requestId: "request-one" });
    assert.equal(response.ok, false); assert.equal(response.data.code, "FRIEND_OWNER_REQUIRED");
  }
  const count = calls.length;
  assert.equal((await service.execute({ action: "friend_invite", peerAid: "peer.agentid.cn", selfAid: managerAid })).data.code, "COLLABORATION_INPUT_INVALID");
  assert.equal((await service.execute({ action: "friend_status", inviteId: "" })).data.code, "COLLABORATION_INPUT_INVALID");
  assert.equal(calls.length, count);
  contexts.revoke(handle);
  assert.equal((await service.execute({ action: "friends" })).ok, false);
  assert.equal(calls.length, count);
});

test("好友邀请保存后会话失效仍保留邀请号，不能误报尚未发送", async () => {
  const instance = {}, contexts = new CollaborationContextStore(() => [{ pluginId: "workbuddy", instance, selfAid, managerAid, bindingVersion: "one" }]);
  const handle = contexts.issue(instance, { pluginId: "workbuddy", nativeSessionId: "first", toolCallId: "friend-one" });
  let saved = false;
  const service = new AunCollaborationService({ dataDir: "/unused", readContext: () => contexts.read(handle),
    readAunFile: async () => "", peerMessaging: {} as any,
    friends: async () => { saved = true; contexts.revoke(handle); return { inviteId: "friend-saved", peer: "peer.agentid.cn", state: "pending" }; },
  });
  const result = await service.execute({ action: "friend_invite", peerAid: "peer.agentid.cn" });
  assert.equal(saved, true); assert.equal(result.ok, false); assert.equal(result.data.may_have_executed, true);
  assert.equal(result.data.inviteId, "friend-saved"); assert.equal(result.data.sent, true);
  assert.deepEqual(result.data.next_action, { action: "friend_status", inviteId: "friend-saved", resend_allowed: false });
  assert.doesNotMatch(JSON.stringify(result), /peer.agentid.cn/);
});

test("好友决定保存后会话失效须提示查列表，不能报告操作未执行", async () => {
  const instance = {}, contexts = new CollaborationContextStore(() => [{ pluginId: "workbuddy", instance, selfAid, managerAid, bindingVersion: "one" }]);
  const handle = contexts.issue(instance, { pluginId: "workbuddy", nativeSessionId: "first", toolCallId: "friend-one" });
  const service = new AunCollaborationService({ dataDir: "/unused", readContext: () => contexts.read(handle),
    readAunFile: async () => "", peerMessaging: {} as any,
    friends: async () => { contexts.revoke(handle); return { id: "request-saved", state: "approved" }; },
  });
  const result = await service.execute({ action: "friend_approve", requestId: "request-saved" });
  assert.equal(result.ok, false); assert.equal(result.data.may_have_executed, true); assert.equal(result.data.request_id, "request-saved");
  assert.deepEqual(result.data.next_action, { action: "friends", resend_allowed: false });
});

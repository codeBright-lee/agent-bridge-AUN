import assert from "node:assert/strict";
import test from "node:test";
import { DesktopFriends, validateFriendsInput } from "../installer/node/desktop-friends";
import { validateDesktopInput } from "../installer/node/desktop";

test("桌面好友接口只接受单一目标和原申请，不能提交任意白名单或 Owner", () => {
  assert.deepEqual(validateDesktopInput("friends-status", {}), {});
  const input = { aid: "qwen.agentid.cn", requestId: "friend-request-123", decision: "approve" };
  assert.deepEqual(validateDesktopInput("friends-decide", input), input);
  for (const invalid of [{}, { ...input, aid: "*" }, { ...input, decision: "all" }, { ...input, requestId: "--self" }, { ...input, ownerAid: "other.agentid.cn" }, { ...input, allowedAids: ["other.agentid.cn"] }])
    assert.throws(() => validateFriendsInput("friends-decide", invalid));
  assert.throws(() => validateFriendsInput("friends-status", { aid: input.aid }));
});

test("桌面批准只交给 AUN 原请求处理，再回读实际各 Agent 名单", async () => {
  const calls: string[][] = [], agents = [{ aid: "qwen.agentid.cn", allowedAids: ["friend.agentid.cn"] }, { aid: "doubao.agentid.cn", allowedAids: [] }];
  const api: any = { command: async (args: string[]) => { calls.push(args); return { data: { agents } }; } };
  const service = new DesktopFriends(api);
  assert.deepEqual(await service.run("friends-decide", { aid: "qwen.agentid.cn", requestId: "friend-request-123", decision: "approve" }), { agents });
  assert.deepEqual(calls, [["friends", "approve", "friend-request-123", "--self", "qwen.agentid.cn"], ["friends", "list"]]);
});

test("拒绝与归属变更失败不伪装成空白名单或已成功", async () => {
  const calls: string[][] = [], service = new DesktopFriends({ command: async (args: string[]) => { calls.push(args); throw new Error("Owner 归属已变化"); } } as any);
  await assert.rejects(service.run("friends-decide", { aid: "qwen.agentid.cn", requestId: "friend-request-123", decision: "reject" }), /Owner 归属已变化/);
  assert.deepEqual(calls, [["friends", "reject", "friend-request-123", "--self", "qwen.agentid.cn"]]);
  const invalid = new DesktopFriends({ command: async () => ({ data: {} }) } as any);
  await assert.rejects(invalid.run("friends-status", {}), /列表/);
});

test("桌面可用已关联身份发送邀请，保留排队状态且不要求审批权限", async () => {
  const input = { aid: "bridge.agentid.cn", peerAid: "peer.agentid.cn", introduction: "希望成为好友" };
  assert.deepEqual(validateDesktopInput("friends-invite", input), input);
  for (const invalid of [{ ...input, aid: "" }, { ...input, peerAid: "*" }, { ...input, introduction: "x".repeat(1001) }, { ...input, ownerAid: "other.agentid.cn" }])
    assert.throws(() => validateFriendsInput("friends-invite", invalid));
  const calls: string[][] = [], invite = { inviteId: "invite-desktop", peer: input.peerAid, state: "queued", createdAt: 1, expiresAt: 2 };
  const service = new DesktopFriends({ command: async (args: string[]) => { calls.push(args); return { data: invite }; } } as any);
  assert.deepEqual(await service.run("friends-invite", input), invite);
  assert.deepEqual(calls, [["friends", "invite", input.peerAid, "--self", input.aid, "--note", input.introduction]]);
});

test("邀请失败或无有效邀请回执时不宣称已发送", async () => {
  const input = { aid: "bridge.agentid.cn", peerAid: "peer.agentid.cn" };
  const service = new DesktopFriends({ command: async () => { throw new Error("好友通道离线"); } } as any);
  await assert.rejects(service.run("friends-invite", input), /离线/);
  const invalid = new DesktopFriends({ command: async () => ({ data: {} }) } as any);
  await assert.rejects(invalid.run("friends-invite", input), /邀请/);
});


test("手机审批核对原 Agent、Owner、申请人与版本，重试已完成决定不再次写名单", async () => {
  const request = { id: "request-1", peer: "guest.agentid.cn", revision: "rev-1", state: "pending", expiresAt: Date.now() + 60000 };
  const agent = { aid: "qwen.agentid.cn", ownerAid: "owner.agentid.cn", canApprove: true, requests: [request] };
  const calls: string[][] = [];
  const api: any = { command: async (args: string[]) => { calls.push(args); return { data: args[0] === "friends" && args[1] === "list" ? { agents: [agent] } : { state: "approved" } }; } };
  const service = new DesktopFriends(api);
  const input = { aid: agent.aid, ownerAid: agent.ownerAid, peerAid: request.peer, requestId: request.id, revision: request.revision, decision: "approve" };
  await service.run("friends-mobile-decide", input);
  assert.deepEqual(calls[1], ["friends", "approve", request.id, "--self", agent.aid, "--owner", agent.ownerAid, "--revision", request.revision]);
  for (const changed of [{ ownerAid: "other.agentid.cn" }, { peerAid: "other.agentid.cn" }, { revision: "old-revision" }])
    await assert.rejects(service.run("friends-mobile-decide", { ...input, ...changed }), /变化|匹配/);
  request.state = "approved";
  calls.length = 0;
  await service.run("friends-mobile-decide", input);
  assert.equal(calls.filter(args => args[1] === "approve").length, 0);
});


test("手机原决定在处理中版本变化后可幂等恢复，冲突决定仍由原账本拒绝", async () => {
  const input = { aid: "qwen.agentid.cn", ownerAid: "owner.agentid.cn", peerAid: "guest.agentid.cn", requestId: "request-retry", revision: "original-revision", decision: "approve" };
  const calls: string[][] = [];
  const service = new DesktopFriends({ command: async (args: string[]) => {
    calls.push(args);
    if (args[1] === "list") return { data: { agents: [{ aid: input.aid, ownerAid: input.ownerAid, canApprove: true, requests: [{ id: input.requestId, peer: input.peerAid, state: "processing", revision: "processing-revision", expiresAt: Date.now() - 1 }] }] } };
    if (args[1] === "reject") throw new Error("原申请已有不同决定");
    return { data: { state: "approved" } };
  } } as any);
  assert.deepEqual(await service.run("friends-mobile-decide", input), { state: "approved" });
  assert.equal(calls[1][8], input.revision);
  await assert.rejects(service.run("friends-mobile-decide", { ...input, decision: "reject" }), /不同决定/);
});

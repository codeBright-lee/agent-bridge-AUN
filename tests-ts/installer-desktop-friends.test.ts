import assert from "node:assert/strict";
import test from "node:test";
import { DesktopFriends, validateFriendsInput } from "../installer/node/desktop-friends";
import { validateDesktopInput } from "../installer/node/desktop";
import { BridgeApiError } from "../installer/node/common";

const contactInput = { aid: "bridge.agentid.cn", peerAid: "peer.agentid.cn", ownerAid: "owner.agentid.cn", relationVersion: 3, association: " [\"manager\",\"关联 v1\"] ", expectedAccessRevision: " 策略版本/1 " };

test("联系人维护严格接受六个原始比较字段，并校验类型、AID 与边界", () => {
  const invalid: unknown[] = [null, [], "联系人", { ...contactInput, allowedAids: [] }, { ...contactInput, aid: contactInput.peerAid }];
  for (const field of Object.keys(contactInput)) {
    const missing: Record<string, unknown> = { ...contactInput };
    delete missing[field];
    invalid.push(missing, { ...contactInput, [field]: undefined });
  }
  for (const field of ["aid", "peerAid", "ownerAid"])
    for (const aid of ["", "agent", "other agent.agentid.cn", `${"a".repeat(244)}.agentid.cn`, 1]) invalid.push({ ...contactInput, [field]: aid });
  for (const relationVersion of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3", null]) invalid.push({ ...contactInput, relationVersion });
  for (const [field, limit] of [["association", 4096], ["expectedAccessRevision", 256]] as const)
    for (const value of ["", " \n ", "x".repeat(limit + 1), "关联\0版本", 1, null]) invalid.push({ ...contactInput, [field]: value });
  for (const operation of ["friends-remove", "friends-block", "friends-unblock"]) {
    assert.strictEqual(validateDesktopInput(operation, contactInput), contactInput);
    assert.doesNotThrow(() => validateFriendsInput(operation, { ...contactInput, aid: `${"a".repeat(243)}.agentid.cn`, relationVersion: Number.MAX_SAFE_INTEGER, association: "x".repeat(4096), expectedAccessRevision: "x".repeat(256) }));
    for (const value of invalid) assert.throws(() => validateFriendsInput(operation, value));
  }
});

test("联系人操作逐项固定转译原始期望值，仅接受与目标一致的完成回执", async () => {
  for (const [action, state] of [["remove", "removed"], ["block", "blocked"], ["unblock", "unblocked"]]) {
    for (const managementState of ["revoked", "retained", "none", "not_applicable"]) {
      const calls: string[][] = [], receipt = { aid: contactInput.aid, peerAid: contactInput.peerAid, state, accessRevision: "新策略/2", contactGeneration: 1, managementState, managementNote: "独立授权按原权限保留" };
      const service = new DesktopFriends({ command: async (args: string[]) => { calls.push(args); return { data: receipt }; } } as any);
      assert.strictEqual(await service.run(`friends-${action}`, contactInput), receipt);
      assert.deepEqual(calls, [["friends", action, contactInput.peerAid, "--self", contactInput.aid, "--owner", contactInput.ownerAid, "--relation-version", String(contactInput.relationVersion), "--association", contactInput.association, "--revision", contactInput.expectedAccessRevision]]);
    }
  }
});

test("联系人维护拒绝错误目标、无效版本、未确认撤权及处理中回执，保留原操作详情", async () => {
  const receipt = { aid: contactInput.aid, peerAid: contactInput.peerAid, state: "removed", accessRevision: "revision-2", contactGeneration: 1, managementState: "revoked" };
  const invalid: unknown[] = [undefined, null, [], { ...receipt, aid: "other.agentid.cn" }, { ...receipt, peerAid: "other.agentid.cn" }, { ...receipt, state: "blocked" }, { ...receipt, error: "保存失败" }];
  for (const field of Object.keys(receipt)) {
    const missing: Record<string, unknown> = { ...receipt };
    delete missing[field];
    invalid.push(missing);
  }
  for (const accessRevision of ["", " ", "x".repeat(257), "新\0版本", 2]) invalid.push({ ...receipt, accessRevision });
  for (const contactGeneration of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) invalid.push({ ...receipt, contactGeneration });
  for (const managementState of ["", "revoking", "processing", "failed", true]) invalid.push({ ...receipt, managementState });
  invalid.push({ ...receipt, state: "processing", managementState: "revoking", operationId: "contact-operation-1", phase: "revoking", error: "管理撤权待确认" });
  for (const data of invalid) {
    const service = new DesktopFriends({ command: async () => ({ data }) } as any);
    await assert.rejects(service.run("friends-remove", contactInput), error => error instanceof BridgeApiError && error.data === data && /尚未核验/.test(error.message));
  }
  const failed = new DesktopFriends({ command: async () => ({ ok: false, data: receipt }) } as any);
  await assert.rejects(failed.run("friends-remove", contactInput), /尚未核验/);
});

test("联系人并发冲突原样传播，不回读或替换用户确认的期望值", async () => {
  const calls: string[][] = [], conflict = new BridgeApiError("Owner、关联或访问策略已变化，请刷新", { code: "CONTACT_CONFLICT", accessRevision: "new-revision", operationId: "original-operation" });
  const service = new DesktopFriends({ command: async (args: string[]) => { calls.push(args); throw conflict; } } as any);
  await assert.rejects(service.run("friends-block", contactInput), error => error === conflict);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(5), ["--owner", contactInput.ownerAid, "--relation-version", String(contactInput.relationVersion), "--association", contactInput.association, "--revision", contactInput.expectedAccessRevision]);
});

test("好友查询完整透传联系人、黑名单、能力与未完成原操作", async () => {
  const listing = { agents: [{ aid: contactInput.aid, ownerAid: contactInput.ownerAid, relationVersion: contactInput.relationVersion, association: contactInput.association, accessRevision: contactInput.expectedAccessRevision, contactManagementSupported: true,
    contacts: [{ aid: contactInput.peerAid, state: "friend", sources: ["explicit", "approved"], contactGeneration: 0 }], deniedAids: ["blocked.agentid.cn"], operations: [{ operationId: "contact-operation-1", state: "processing", phase: "revoking" }] }] };
  const calls: string[][] = [], service = new DesktopFriends({ command: async (args: string[]) => { calls.push(args); return { data: listing }; } } as any);
  assert.strictEqual(await service.run("friends-status", {}), listing);
  assert.deepEqual(calls, [["friends", "list", "--desktop"]]);
});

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
  assert.deepEqual(calls, [["friends", "approve", "friend-request-123", "--self", "qwen.agentid.cn"], ["friends", "list", "--desktop"]]);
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

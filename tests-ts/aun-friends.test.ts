import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunFriends, type FriendBinding, type FriendPort } from "../src-ts/plugins/aun/friends";
import { AunMenu } from "../src-ts/plugins/aun/menu";

const aid = "qwen.agentid.cn", second = "doubao.agentid.cn", manager = "bridge.agentid.cn", peer = "outside.agentid.cn";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aun-friends-"));
  let binding: FriendBinding = { aid, pluginId: "qwen", ownerAid: manager, relationVersion: 2, association: "qwen@1", canApprove: true };
  let sendsFail = false, persistent = true, sendHook: (() => Promise<void>) | undefined, bindingHook: (() => Promise<void>) | undefined;
  const sent: Array<{ from: string; to: string; payload: any; params: any }> = [];
  const menu = new AunMenu(root, { target: target => target === aid ? "qwen@1" : "doubao@1", baseagent: target => target === aid ? "qwen" : "doubao", owner: async () => binding.ownerAid,
    directory: async () => { throw new Error("名录暂不可读"); }, send: async () => ({ status: "delivered" }), allowFrom: () => "", log() {} });
  await menu.load();
  const port: FriendPort = { agents: () => [{ aid, pluginId: "qwen" }, { aid: second, pluginId: "doubao" }],
    binding: async target => { await bindingHook?.(); return { ...binding, aid: target, pluginId: target === aid ? "qwen" : "doubao", association: target === aid ? binding.association : "doubao@1" }; },
    peerOwner: async target => target === "internal.agentid.cn" ? manager : "other.agentid.cn",
    verifyResult: async (target, _viaAid, responder, relationVersion) => target === peer && responder === "other.agentid.cn" && relationVersion === 4,
    menu, async send(from, to, payload, params) { if (sendsFail) throw new Error("回执网络中断"); sent.push({ from, to, payload, params }); await sendHook?.(); return { status: "delivered", delivery_mode: "store", ...(persistent ? { storage: "persistent", persistent_seq: 1 } : {}) }; }, log() {} };
  let friends = new AunFriends(root, port); await friends.load();
  const invite = (id = "invite-1", applicant = peer) => { const now = Date.now(); return { type: "friend.invite.v1", schema_version: 1, invite_id: id, applicant_aid: applicant, target_aid: aid,
    created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "希望添加你为好友" }; };
  const capture = async (payload: any, raw: Record<string, unknown> = {}) => friends.capture(aid, { from: payload.applicant_aid ?? peer, to: aid, message_id: `message-${payload.invite_id ?? "other"}`, encrypted: true, payload, ...raw });
  return { root, menu, port, sent, invite, capture, get friends() { return friends; },
    setBinding(value: Partial<FriendBinding>) { binding = { ...binding, ...value }; }, setSendFailure(value: boolean) { sendsFail = value; }, setPersistent(value: boolean) { persistent = value; },
    setSendHook(value?: () => Promise<void>) { sendHook = value; }, setBindingHook(value?: () => Promise<void>) { bindingHook = value; },
    async restart() { await friends.close(); friends = new AunFriends(root, port); await friends.load(); },
    async close() { await friends.close(); await rm(root, { recursive: true, force: true }); } };
}

test("好友收据先可靠保存再异步核验，外部申请只改选中 Agent 白名单并由真实 Owner 发结果", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.capture(f.invite()), true);
    const disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.equal(disk.inbox.length, 1);
    await f.friends.flush();
    let list = await f.friends.list(); const request = list.agents[0].requests[0]; assert.equal(request.peer, peer); assert.equal(request.state, "pending");
    assert.deepEqual(list.agents[0].allowedAids, []); assert.equal(list.agents[0].allowAllContacts, true, "旧开放策略如实保留");
    assert.equal(f.sent[0].from, aid); assert.equal(f.sent[0].to, manager); assert.equal(f.sent[0].payload.type, "friend.request.v1");
    await f.friends.decide(aid, request.id, "approve"); list = await f.friends.list();
    assert.deepEqual(list.agents[0].allowedAids, [peer]); assert.deepEqual(list.agents[1].allowedAids, []);
    const result = f.sent.find(item => item.payload.type === "friend.invite.result.v1")!;
    assert.equal(result.from, manager); assert.equal(result.payload.responder_aid, manager); assert.equal(result.payload.relation_version, 2); assert.equal(result.payload.status, "accepted");
    assert.equal(result.params.encrypt, true); assert.equal(result.params.ttl, 0); assert.equal(result.params.message_class, "control");
    await f.friends.decide(aid, request.id, "approve"); assert.equal(f.sent.filter(item => item.payload.type === "friend.invite.result.v1").length, 1);
    await assert.rejects(f.friends.decide(aid, request.id, "reject"));
  } finally { await f.close(); }
});

test("零好友且 Owner 不在本机时仍可主动邀请，可靠投递与对方接受分别记录并可重启查询", async () => {
  const f = await fixture();
  try {
    f.setBinding({ canApprove: false }); f.setSendFailure(true);
    const invite = await (f.friends as any).invite(aid, peer, "希望与你协作");
    assert.equal(invite.state, "queued");
    assert.equal((await (f.friends as any).invite(aid, peer, "希望与你协作")).inviteId, invite.inviteId);
    await f.restart(); f.setSendFailure(false); await f.friends.flush();
    const sent = f.sent.filter(item => item.payload.type === "friend.invite.v1");
    assert.equal(sent.length, 1); assert.equal(sent[0].from, aid); assert.equal(sent[0].to, peer);
    assert.equal(sent[0].payload.invite_id, invite.inviteId); assert.equal(sent[0].params.encrypt, true);
    assert.equal(sent[0].params.ttl, 0); assert.equal(sent[0].params.message_class, "control");
    assert.equal((await (f.friends as any).status(aid, invite.inviteId)).state, "pending");
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, []);
    const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: invite.inviteId, applicant_aid: aid, target_aid: peer,
      responder_aid: "other.agentid.cn", relation_version: 4, status: "accepted", decision_id: "outgoing-approved", decided_at_ms: Date.now() };
    await f.capture(result, { from: result.responder_aid }); await f.friends.flush(); await f.restart();
    assert.equal((await (f.friends as any).status(aid, invite.inviteId)).state, "accepted");
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, [peer], "接受回执本身即可完成本机授权");
    await f.capture(f.invite("external-owner-reverse")); await f.friends.flush();
    assert.equal((await f.friends.list()).agents[0].requests[0].state, "approved");
    assert.equal(f.sent.length, 1, "不再转交审批，也不冒用外部 Owner 发回执");
    await assert.rejects((f.friends as any).status(second, invite.inviteId), { code: "FRIEND_NOT_FOUND" });
    assert.deepEqual((await f.friends.list()).agents[1].allowedAids, []);
  } finally { await f.close(); }
});

test("对方接受主动邀请后，匹配的反向邀请自动批准并写入本机白名单", async () => {
  const f = await fixture();
  try {
    const original = await (f.friends as any).invite(aid, peer);
    await f.friends.flush();
    const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: original.inviteId, applicant_aid: aid, target_aid: peer,
      responder_aid: "other.agentid.cn", relation_version: 4, status: "accepted", decision_id: "remote-accepted", decided_at_ms: Date.now() };
    await f.capture(result, { from: result.responder_aid }); await f.friends.flush();
    const reverse = f.invite("reverse-invite", peer);
    await f.capture(reverse, { from: peer }); await f.friends.flush();
    const list = await f.friends.list(), request = list.agents[0].requests.find(item => item.peer === peer && item.id !== original.inviteId);
    assert.equal(request?.state, "approved");
    assert.deepEqual(list.agents[0].allowedAids, [peer]);
    const accepted = f.sent.find(item => item.payload.type === "friend.invite.result.v1" && item.payload.invite_id === reverse.invite_id);
    assert.equal(accepted?.payload.status, "accepted");
  } finally { await f.close(); }
});

test("反向邀请早于接受回执到达时，接受回执到达后自动完成批准", async () => {
  const f = await fixture();
  try {
    f.setBinding({ canApprove: false });
    const original = await (f.friends as any).invite(aid, peer);
    await f.friends.flush();
    const reverse = f.invite("reverse-before-result", peer);
    await f.capture(reverse, { from: peer }); await f.friends.flush();
    assert.equal((await f.friends.list()).agents[0].requests.find(item => item.peer === peer)?.state, "pending");
    const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: original.inviteId, applicant_aid: aid, target_aid: peer,
      responder_aid: "other.agentid.cn", relation_version: 4, status: "accepted", decision_id: "remote-accepted-late", decided_at_ms: Date.now() };
    await f.capture(result, { from: result.responder_aid }); await f.friends.flush();
    assert.equal((await f.friends.list()).agents[0].requests.find(item => item.peer === peer)?.state, "approved");
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, [peer]);
  } finally { await f.close(); }
});

test("管理白名单未确认时重启补写，完成后重复回执不会重新授权", async () => {
  const f = await fixture();
  try {
    let confirmed = false, writes = 0;
    f.port.grantManagement = async (binding, target, guard) => {
      await guard(); assert.equal(binding.aid, aid); assert.equal(target, peer);
      if (!confirmed) throw new Error("管理配置暂不可用");
      writes++;
    };
    const original = await f.friends.invite(aid, peer);
    await f.friends.flush();
    const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: original.inviteId, applicant_aid: aid, target_aid: peer,
      responder_aid: "other.agentid.cn", relation_version: 4, status: "accepted", decision_id: "retry-grant", decided_at_ms: Date.now() };
    await f.capture(result, { from: result.responder_aid }); await f.friends.flush();
    assert.equal(writes, 0);
    await f.restart(); confirmed = true; await f.friends.flush();
    assert.equal(writes, 1);
    await f.capture(result, { from: result.responder_aid, message_id: "duplicate-result" }); await f.friends.flush();
    assert.equal(writes, 1);
  } finally { await f.close(); }
});

test("主动邀请的接受记录不能用于新归属下的反向审批", async () => {
  const f = await fixture();
  try {
    const original = await f.friends.invite(aid, peer);
    await f.friends.flush();
    const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: original.inviteId, applicant_aid: aid, target_aid: peer,
      responder_aid: "other.agentid.cn", relation_version: 4, status: "accepted", decision_id: "old-owner-accepted", decided_at_ms: Date.now() };
    await f.capture(result, { from: result.responder_aid }); await f.friends.flush();
    f.setBinding({ ownerAid: "new-owner.agentid.cn", relationVersion: 3 });
    await f.capture(f.invite("new-owner-reverse")); await f.friends.flush();
    assert.equal((await f.friends.list()).agents[0].requests[0].state, "pending");
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, []);
  } finally { await f.close(); }
});

test("主动邀请在归属变化和到期后停止投递，非持久回执保持排队", async () => {
  const f = await fixture(), actualNow = Date.now;
  try {
    f.setSendFailure(true);
    const invite = await (f.friends as any).invite(aid, peer);
    await f.friends.flush(); f.setBinding({ relationVersion: 3 }); f.setSendFailure(false); await f.friends.flush();
    assert.equal(f.sent.length, 0); assert.equal((await (f.friends as any).status(aid, invite.inviteId)).state, "invalidated");
    f.setBinding({ relationVersion: 2 }); f.setPersistent(false); await f.friends.flush();
    assert.equal((await (f.friends as any).status(aid, invite.inviteId)).state, "queued");
    Date.now = () => invite.expiresAt + 1; const before = f.sent.length; await f.friends.flush();
    assert.equal(f.sent.length, before); assert.equal((await (f.friends as any).status(aid, invite.inviteId)).state, "expired");
  } finally { Date.now = actualNow; await f.close(); }
});

test("已有反向邀请时主动邀请沿用原邀请，不创建第二条好友申请", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush();
    const request = (await f.friends.list()).agents[0].requests[0];
    await f.friends.decide(aid, request.id, "approve"); await f.friends.flush();
    const reverse = f.sent.find(item => item.payload.type === "friend.invite.v1")!;
    const manual = await f.friends.invite(aid, peer);
    assert.equal(manual.inviteId, reverse.payload.invite_id);
    await f.friends.flush(); assert.equal(f.sent.filter(item => item.payload.type === "friend.invite.v1").length, 1);
  } finally { await f.close(); }
});

test("并发恢复只发送一次，同步归属核验不会阻塞另一条收据保存", async () => {
  const f = await fixture(); let release!: () => void;
  try {
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    f.setBindingHook(async () => { entered(); await blocked; });
    await f.capture(f.invite()); await started;
    const secondCapture = f.capture(f.invite("invite-2"));
    const captured = await Promise.race([secondCapture.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 80))]);
    release(); await secondCapture; f.setBindingHook(); await f.friends.flush();
    assert.equal(captured, true, "后台网络核验期间仍须先保存下一条 SDK 收据");
    f.setSendFailure(true); await f.capture(f.invite("invite-retry")); await f.friends.flush();
    const before = f.sent.length; f.setSendFailure(false);
    const sending = new Promise<void>(resolve => { entered = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
    f.setSendHook(async () => { entered(); await waiting; });
    const first = f.friends.flush(); await sending; const secondFlush = f.friends.flush(); release();
    await Promise.all([first, secondFlush]); assert.equal(f.sent.length - before, 1, "一个 outbox 同时只能有一个发送者");
  } finally { release?.(); await f.close(); }
});

test("二维码补充凭据保持原邀请内容并转交 Owner，不能作为自动允许依据", async () => {
  const f = await fixture();
  try {
    const invite = f.invite("invite-proof", "internal.agentid.cn"), proof = { version: 1, token: "a".repeat(43) };
    const payload = { type: "friend.invite.proof.v1", schema_version: 1, proof_id: "proof-1", invite, qr_proof: proof };
    await f.capture(payload, { from: invite.applicant_aid }); await f.friends.flush();
    const request = (await f.friends.list()).agents[0].requests[0]; assert.equal(request.state, "pending");
    const forwarded = f.sent[0].payload; assert.deepEqual(forwarded.invite, invite); assert.equal(forwarded.proof_id, payload.proof_id); assert.deepEqual(forwarded.qr_proof, proof);
  } finally { await f.close(); }
});

test("列表与已保存审批不等待通知网络完成", async () => {
  const f = await fixture(); let release!: () => void;
  try {
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    const waiting = new Promise<void>(resolve => { release = resolve; }); f.setSendHook(() => waiting);
    const decision = f.friends.decide(aid, request.id, "approve");
    const decided = await Promise.race([decision.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100))]);
    const listing = f.friends.list();
    const listed = await Promise.race([listing.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100))]);
    release(); await decision; await listing; await f.friends.flush();
    assert.equal(decided, true); assert.equal(listed, true);
  } finally { release?.(); await f.close(); }
});

test("时钟超过一分钟偏差时不创建可批准申请，批准期间时钟回拨也不写名单", async () => {
  const f = await fixture(), actualNow = Date.now;
  try {
    const future = f.invite("future"); future.created_at_ms += 120_000; future.expires_at_ms += 120_000;
    await f.capture(future); await f.friends.flush(); assert.equal((await f.friends.list()).agents[0].requests.length, 0);
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    Date.now = () => actualNow() - 120_000;
    await assert.rejects(f.friends.decide(aid, request.id, "approve"), { code: "FRIEND_CLOCK_UNAVAILABLE" });
    Date.now = actualNow; assert.deepEqual((await f.friends.list()).agents[0].allowedAids, []);
  } finally { Date.now = actualNow; await f.close(); }
});

test("不完整的已保存申请必须明确报错，不能恢复成可批准申请", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); await f.friends.close();
    const path = join(f.root, "friends.json"), state = JSON.parse(await readFile(path, "utf8")); delete state.requests[0].invite.expires_at_ms;
    await writeFile(path, JSON.stringify(state)); await assert.rejects(f.restart(), { code: "FRIEND_STORE_INVALID" });
  } finally { await f.close(); }
});

test("缺少必要字段的结果待办不能发送，也不能标为完成", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    f.setSendFailure(true); await f.friends.decide(aid, request.id, "approve"); await f.friends.close();
    const path = join(f.root, "friends.json"), state = JSON.parse(await readFile(path, "utf8"));
    delete state.outbox.find((item: any) => item.payload.type === "friend.invite.result.v1").payload.decided_at_ms;
    await writeFile(path, JSON.stringify(state));
    await assert.rejects(f.restart(), { code: "FRIEND_STORE_INVALID" });
  } finally { await f.close(); }
});

test("归属变化后批准好友不会继承旧 Owner 的历史开放行为", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); let request = (await f.friends.list()).agents[0].requests[0];
    await f.friends.decide(aid, request.id, "approve"); await f.friends.flush(); assert.equal(await f.menu.allowsChat(aid, "unrelated.agentid.cn"), true);
    f.setBinding({ ownerAid: "new-owner.agentid.cn", relationVersion: 3 });
    await f.capture(f.invite("invite-new-owner")); await f.friends.flush(); request = (await f.friends.list()).agents[0].requests.find(item => item.state === "pending")!;
    await f.friends.decide(aid, request.id, "approve"); await f.friends.flush();
    assert.equal(await f.menu.allowsChat(aid, "unrelated.agentid.cn"), false); assert.equal(await f.menu.allowsChat(aid, peer), true);
    assert.equal((await f.friends.list()).agents[0].allowAllContacts, false);
  } finally { await f.close(); }
});

test("有效期内保存决定后跨过到期时间，白名单提交与重启恢复仍使用原决定时间", async () => {
  const f = await fixture(), actualNow = Date.now, now = actualNow(), expiry = now + 1000;
  let clock = now;
  Date.now = () => clock;
  try {
    const invite = f.invite("expiry-commit"); invite.created_at_ms = expiry - 3 * 86400000; invite.expires_at_ms = expiry;
    await f.capture(invite); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    const approve = f.menu.approveFriend.bind(f.menu);
    f.menu.approveFriend = async (...args) => { await approve(...args); clock = expiry + 1; throw new Error("白名单提交后响应中断"); };
    await assert.rejects(f.friends.decide(aid, request.id, "approve"));
    await f.friends.close(); assert.deepEqual(f.menu.friendSnapshot(aid, manager, "qwen@1").allowedAids, [peer]);
    f.menu.approveFriend = approve; await f.restart(); await f.friends.flush();
    const result = await f.friends.decide(aid, request.id, "approve"); assert.equal(result.state, "approved");
    const notifications = f.sent.filter(item => item.payload.type === "friend.invite.result.v1"); assert.equal(notifications.length, 1);
    assert.equal(notifications[0].payload.decided_at_ms, now); assert.ok(notifications[0].payload.decided_at_ms < expiry);
    const disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.equal(disk.requests[0].state, "approved"); assert.equal(disk.requests[0].decidedAt, now);
  } finally { Date.now = actualNow; await f.close(); }
});

test("好友重复邀请不创建第二个申请，收据重启恢复并保存固定决定和回执", async () => {
  const f = await fixture();
  try {
    const invite = f.invite(); await f.capture(invite); await f.capture(invite); await f.restart(); await f.friends.flush();
    const request = (await f.friends.list()).agents[0].requests[0]; assert.equal((await f.friends.list()).agents[0].requests.length, 1);
    f.setSendFailure(true); await f.friends.decide(aid, request.id, "approve");
    assert.equal((await f.friends.list()).agents[0].requests[0].state, "approved");
    await f.restart(); f.setSendFailure(false); await f.friends.flush();
    assert.equal(f.sent.filter(item => item.payload.type === "friend.invite.result.v1").length, 1);
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, [peer]);
  } finally { await f.close(); }
});

test("Owner 不在本机时仅转交，归属或绑定版本变化不能批准旧申请", async () => {
  const f = await fixture();
  try {
    f.setBinding({ canApprove: false }); await f.capture(f.invite()); await f.friends.flush();
    const request = (await f.friends.list()).agents[0].requests[0]; await assert.rejects(f.friends.decide(aid, request.id, "approve"));
    f.setBinding({ canApprove: true, relationVersion: 3 }); await assert.rejects(f.friends.decide(aid, request.id, "approve"));
    f.setBinding({ relationVersion: 2, association: "qwen@2" }); await assert.rejects(f.friends.decide(aid, request.id, "approve"));
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, []);
  } finally { await f.close(); }
});

test("拒绝只关闭本次邀请，同 Owner 无需新增待审且不生成永久显式名单", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    await f.friends.decide(aid, request.id, "reject"); assert.deepEqual((await f.friends.list()).agents[0].allowedAids, []);
    await f.capture(f.invite("invite-internal", "internal.agentid.cn")); await f.friends.flush();
    const list = await f.friends.list(); assert.equal(list.agents[0].requests.filter(item => item.state === "pending").length, 0);
    assert.deepEqual(list.agents[0].allowedAids, []);
  } finally { await f.close(); }
});

test("非持久回执不能消掉结果 outbox，无法保存收据时必须让 SDK 收到失败", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    f.setPersistent(false); await f.friends.decide(aid, request.id, "approve");
    let disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.ok(disk.outbox.some((item: any) => item.payload.type === "friend.invite.result.v1" && !item.sent));
    f.setPersistent(true); await f.friends.flush(); disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.ok(disk.outbox.every((item: any) => item.sent));
    await rm(join(f.root, "friends.json")); await writeFile(join(f.root, "friends.json"), "冲突目录不参与本测试");
    await rm(f.root, { recursive: true, force: true }); await writeFile(f.root, "不可用的状态目录");
    await assert.rejects(f.capture(f.invite("invite-write-failure")));
  } finally { await f.friends.close(); await rm(f.root, { recursive: true, force: true }); }
});


test("手机审批在原写事务内复核 Owner 和申请版本，旧通知不改白名单", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush();
    const request = (await f.friends.list()).agents[0].requests[0];
    await assert.rejects(f.friends.decide(aid, request.id, "approve", { ownerAid: manager, revision: "old-revision" }));
    await assert.rejects(f.friends.decide(aid, request.id, "approve", { ownerAid: "old-owner.agentid.cn", revision: request.revision! }));
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, []);
    await f.friends.decide(aid, request.id, "approve", { ownerAid: manager, revision: request.revision! });
    assert.deepEqual((await f.friends.list()).agents[0].allowedAids, [peer]);
  } finally { await f.close(); }
});

test("明确批准后以原目标 Agent 反向申请，重复批准、重复邀请和重启不循环申请", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush();
    const request = (await f.friends.list()).agents[0].requests[0];
    assert.equal(f.sent.some(item => item.payload.type === "friend.invite.v1"), false);
    await f.friends.decide(aid, request.id, "approve"); await f.friends.flush();
    const reverse = f.sent.filter(item => item.payload.type === "friend.invite.v1");
    assert.equal(reverse.length, 1, "批准后必须反向申请");
    assert.equal(reverse[0].from, aid); assert.equal(reverse[0].to, peer);
    assert.equal(reverse[0].payload.applicant_aid, aid); assert.equal(reverse[0].payload.target_aid, peer);
    assert.equal(reverse[0].payload.expires_at_ms - reverse[0].payload.created_at_ms, 3 * 86400000);
    assert.equal(reverse[0].params.encrypt, true); assert.equal(reverse[0].params.message_class, "control");
    assert.equal((await f.friends.list()).agents[0].requests[0].reciprocal?.state, "pending");
    await f.friends.decide(aid, request.id, "approve"); await f.restart(); await f.friends.flush();
    await f.capture(f.invite("invite-again")); await f.friends.flush();
    assert.equal(f.sent.filter(item => item.payload.type === "friend.invite.v1").length, 1);
  } finally { await f.close(); }
});

test("反向申请断线保留原 ID，归属变化停止投递且不把投递当作对方接受", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    f.setSendFailure(true); await f.friends.decide(aid, request.id, "approve"); await f.friends.flush();
    const queued = (await f.friends.list()).agents[0].requests[0].reciprocal!;
    assert.equal(queued?.state, "queued"); assert.ok(queued?.inviteId);
    await f.restart(); f.setBinding({ relationVersion: 3 }); f.setSendFailure(false); await f.friends.flush();
    assert.equal(f.sent.some(item => item.payload.type === "friend.invite.v1"), false);
    f.setBinding({ relationVersion: 2 }); await f.friends.flush();
    const reverse = f.sent.find(item => item.payload.type === "friend.invite.v1"); assert.equal(reverse?.payload.invite_id, queued.inviteId);
    assert.equal((await f.friends.list()).agents[0].requests[0].reciprocal?.state, "pending");
    await f.restart(); await f.friends.flush(); assert.equal(f.sent.filter(item => item.payload.type === "friend.invite.v1").length, 1);
  } finally { await f.close(); }
});

test("反向申请只有收到对方真实 Owner 的匹配结果才标为接受，重启不再申请", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    await f.friends.decide(aid, request.id, "approve"); await f.friends.flush();
    const invite = f.sent.find(item => item.payload.type === "friend.invite.v1")!.payload;
    const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: invite.invite_id, applicant_aid: aid, target_aid: peer,
      responder_aid: "other.agentid.cn", relation_version: 4, status: "accepted", decision_id: "remote-decision", decided_at_ms: Date.now() };
    await f.capture(result, { from: "other.agentid.cn", message_id: "reverse-result", to: aid }); await f.friends.flush();
    assert.equal((await f.friends.list()).agents[0].requests[0].reciprocal?.state, "accepted");
    await f.restart(); await f.friends.flush(); assert.equal((await f.friends.list()).agents[0].requests[0].reciprocal?.state, "accepted");
    assert.equal(f.sent.filter(item => item.payload.type === "friend.invite.v1").length, 1);
    assert.deepEqual((await f.friends.list()).agents[1].allowedAids, []);
  } finally { await f.close(); }
});

test("拒绝与同 Owner 内部联系人不发反向申请", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
    await f.friends.decide(aid, request.id, "reject"); await f.friends.flush();
    await f.capture(f.invite("internal-invite", "internal.agentid.cn")); await f.friends.flush();
    assert.equal(f.sent.some(item => item.payload.type === "friend.invite.v1"), false);
  } finally { await f.close(); }
});

test("反向申请到期停止投递，对方拒绝及临时许可保留各自状态", async () => {
  for (const status of ["rejected", "temporary", "expired"]) {
    const f = await fixture(), actualNow = Date.now;
    try {
      await f.capture(f.invite()); await f.friends.flush(); const request = (await f.friends.list()).agents[0].requests[0];
      f.setSendFailure(status === "expired"); await f.friends.decide(aid, request.id, "approve"); await f.friends.flush();
      const disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")), invite = disk.requests[0].reciprocal.invite;
      if (status === "expired") {
        Date.now = () => invite.expires_at_ms + 1; f.setSendFailure(false); await f.friends.flush();
        assert.equal(f.sent.some(item => item.payload.type === "friend.invite.v1"), false);
      } else {
        const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: invite.invite_id, applicant_aid: aid, target_aid: peer,
          responder_aid: "other.agentid.cn", relation_version: 4, status, decision_id: "remote-decision", decided_at_ms: Date.now(),
          ...(status === "temporary" ? { expires_at_ms: Date.now() + 60_000 } : {}) };
        await f.capture(result, { from: "other.agentid.cn", message_id: "reverse-result" }); await f.friends.flush();
      }
      assert.equal((await f.friends.list()).agents[0].requests[0].reciprocal?.state, status);
      await f.restart(); await f.friends.flush(); assert.equal((await f.friends.list()).agents[0].requests[0].reciprocal?.state, status);
      if (status === "temporary") { Date.now = () => actualNow() + 120_000; assert.equal((await f.friends.list()).agents[0].requests[0].reciprocal?.state, "expired"); }
    } finally { Date.now = actualNow; await f.close(); }
  }
});

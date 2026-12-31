import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunFriends, type FriendBinding, type FriendPort, type Invite, type ContactOwnerAuthorization } from "../src-ts/plugins/aun/friends";
import { AunMenu } from "../src-ts/plugins/aun/menu";

const aid = "contacts.agentid.cn", owner = "owner.agentid.cn", peer = "friend.agentid.cn", second = "second.agentid.cn";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aun-contacts-"));
  let canApprove = true, failSend = false, channelRules = "";
  const binding = (target: string): FriendBinding => ({ aid: target, ownerAid: owner, relationVersion: 2, pluginId: "qwen", association: `${target}@1`, canApprove });
  const sent: Array<{ from: string; to: string; payload: Record<string, any> }> = [];
  const directory: { entries: Array<Record<string, any>>; blocked_aids: Array<Record<string, any>>; personal_assistant: null } = { entries: [], blocked_aids: [], personal_assistant: null };
  const menuReplies: Array<Record<string, any>> = [];
  const menu = new AunMenu(root, { target: target => `${target}@1`, baseagent: () => "qwen", owner: async () => owner,
    directory: async () => directory, allowFrom: () => channelRules, send: async (_aid, params) => { menuReplies.push(params); return { status: "delivered" }; }, log() {} });
  await menu.load();
  const port: FriendPort = { agents: () => [{ aid, pluginId: "qwen" }, { aid: second, pluginId: "qwen" }], binding: async target => binding(target), menu,
    peerOwner: async () => "remote-owner.agentid.cn", verifyResult: async () => true,
    async send(from, to, payload, _params, guard) { await guard(); if (failSend) throw new Error("暂时离线"); sent.push({ from, to, payload }); return { status: "accepted", storage: "persistent" }; }, log() {} };
  let friends = new AunFriends(root, port); await friends.load();
  const invite = (id = "normal-invite", self = aid, createdAt = Date.now()): Invite => ({ type: "friend.invite.v1", schema_version: 1, invite_id: id, applicant_aid: peer, target_aid: self,
    created_at_ms: createdAt, expires_at_ms: createdAt + 3 * 86400000, introduction: "申请建立测试好友关系" });
  const capture = (payload: Record<string, any>, self = aid, messageId = `message-${payload.invite_id}`) => friends.capture(self, { from: payload.responder_aid ?? payload.applicant_aid, to: self, encrypted: true, message_id: messageId, payload });
  const view = async () => (await friends.list(aid)).agents[0];
  const expected = async () => { const row = await view(); return { ownerAid: owner, relationVersion: 2, association: `${aid}@1`, expectedAccessRevision: row.accessRevision! }; };
  return { root, port, menu, sent, invite, capture, view, expected, directory, get friends() { return friends; },
    setApprove(value: boolean) { canApprove = value; }, setOffline(value: boolean) { failSend = value; },
    setRules(value: string) { channelRules = value; },
    async menuRequest(payload: Record<string, unknown>) { const id = randomUUID(); await menu.accept(aid, { from: owner, to: aid, encrypted: true, payload: { ...payload, id } }); return menuReplies.find(row => row.payload?.id === id)?.payload; },
    async restart() { await friends.close(); friends = new AunFriends(root, port); await friends.load(); },
    async close() { await friends.close(); await rm(root, { recursive: true, force: true }); } };
}

test("升级前显式好友和已批准历史按 AID 合并，查询不重放授权", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush();
    const request = (await f.view()).requests[0]; await f.friends.decide(aid, request.id, "approve"); await f.friends.flush();
    const before = f.sent.length; await f.restart(); const row = await f.view();
    const contact = (row as any).contacts?.find((item: any) => item.aid === peer);
    assert.equal(contact?.state, "friend"); assert.ok(contact.sources.includes("explicit")); assert.ok(contact.sources.includes("approved"));
    assert.equal(f.sent.length, before); assert.equal((await f.friends.list(second)).agents[0].allowedAids?.includes(peer), false);
  } finally { await f.close(); }
});

test("拉黑后新邀请直接持久拒绝且没有普通待办，解除后不恢复旧好友", async () => {
  const f = await fixture();
  try {
    await (f.friends as any).changeContact(aid, peer, "block", await f.expected());
    const original = f.invite(); await f.capture(original); await f.friends.flush();
    assert.equal((await f.view()).requests.some(row => row.peer === peer && row.state === "pending"), false);
    assert.equal(f.sent.some(row => row.payload.type === "friend.request.v1"), false);
    assert.equal(f.sent.find(row => row.payload.invite_id === "normal-invite")?.payload.status, "rejected");
    await f.capture(original, aid, "duplicate-message"); await f.friends.flush();
    assert.equal(f.sent.filter(row => row.payload.status === "rejected").length, 1);
    await (f.friends as any).changeContact(aid, peer, "unblock", await f.expected()); await f.restart();
    assert.equal((await f.menu.bindingAccess(aid, peer)).allowed, false);
    assert.equal((await f.view()).requests.some(row => row.state === "pending"), false);
  } finally { await f.close(); }
});

test("删除取消旧主动邀请授权和反向恢复，新申请由用户批准才恢复", async () => {
  const f = await fixture();
  try {
    const outgoing = await f.friends.invite(aid, peer); await f.friends.flush();
    const result = { type: "friend.invite.result.v1", schema_version: 1, invite_id: outgoing.inviteId, applicant_aid: aid, target_aid: peer,
      responder_aid: "remote-owner.agentid.cn", relation_version: 1, status: "accepted", decision_id: "old-accepted", decided_at_ms: Date.now() };
    await f.capture(result); await f.friends.flush();
    assert.equal((await f.view()).contacts?.find(row => row.aid === peer)?.state, "friend");
    const removed = await f.friends.changeContact(aid, peer, "remove", await f.expected());
    assert.equal(removed.state, "removed"); assert.equal(removed.contactGeneration, 1);
    await f.capture(result, aid, "replayed-accepted"); await f.friends.flush(); await f.restart(); await f.friends.flush();
    assert.equal((await f.menu.bindingAccess(aid, peer)).allowed, false);
    assert.equal((await f.friends.status(aid, outgoing.inviteId)).state, "invalidated");
    await f.capture(f.invite("fresh-after-remove")); await f.friends.flush();
    const request = (await f.view()).requests.find(row => row.state === "pending")!;
    assert.ok(request); await f.friends.decide(aid, request.id, "approve");
    assert.equal((await f.menu.bindingAccess(aid, peer)).allowed, true);
    assert.equal((await f.view()).contacts?.filter(row => row.aid === peer && row.state === "friend").length, 1);
  } finally { await f.close(); }
});

test("版本或Owner不符的联系人操作不修改关系", async () => {
  const f = await fixture();
  try {
    const expected = await f.expected();
    await assert.rejects(f.friends.changeContact(aid, peer, "block", { ...expected, expectedAccessRevision: "stale" }), { code: "CONTACT_CONFLICT" });
    await assert.rejects(f.friends.changeContact(aid, peer, "block", { ...expected, ownerAid: peer }), { code: "CONTACT_CONFLICT" });
    f.setApprove(false);
    await assert.rejects(f.friends.changeContact(aid, peer, "block", expected), { code: "CONTACT_OWNER_SYNC_REQUIRED" });
    assert.deepEqual((await f.view()).deniedAids, []);
  } finally { await f.close(); }
});

test("外部Owner的旧黑名单静默等待真实策略，不伪造拒绝和人工通知", async () => {
  const f = await fixture();
  try {
    await f.friends.changeContact(aid, peer, "block", await f.expected()); f.setApprove(false);
    await f.capture(f.invite()); await f.friends.flush(); await f.restart(); await f.friends.flush();
    assert.equal(f.sent.length, 0); assert.equal((await f.view()).requests.length, 0);
    const { createHash } = await import("node:crypto");
    const file = join(f.root, "friend-auto-rejections", `${createHash("sha256").update(aid).digest("hex")}.json`);
    const disk = JSON.parse(await readFile(file, "utf8")); assert.equal(disk.groups[0].state, "waiting_policy"); assert.equal(disk.groups[0].decision, undefined);
  } finally { await f.close(); }
});

test("拉黑超过256条旧待审申请时全部迁移并释放普通额度，重启不恢复待办", async () => {
  const f = await fixture();
  try {
    f.setOffline(true);
    for (let index = 0; index < 260; index++) await f.capture(f.invite(`backlog-${index}`));
    await f.friends.flush(); assert.equal((await f.view()).requests.filter(row => row.state === "pending").length, 260);
    const changed = await f.friends.changeContact(aid, peer, "block", await f.expected()); assert.equal(changed.state, "blocked");
    const disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8"));
    assert.equal(disk.requests.length, 0); assert.equal(disk.inbox.length, 0); assert.equal(disk.outbox.length, 0);
    await f.restart(); f.setOffline(false); await f.friends.flush();
    assert.equal((await f.view()).requests.length, 0); assert.equal(f.sent.filter(row => row.payload.status === "rejected").length, 260);
    await f.restart(); await f.friends.flush(); assert.equal(f.sent.filter(row => row.payload.status === "rejected").length, 260);
  } finally { await f.close(); }
});

test("自动拒绝每个AID独立256条且按原邀请整组清理", async () => {
  const f = await fixture(), actualNow = Date.now;
  try {
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    const store = new FriendAutoRejections(f.root); await store.load([aid, second]);
    const groups = Array.from({ length: 256 }, (_, index) => ({ id: `auto-${index}`, aid, from: peer, messageId: `message-${index}`, receivedAt: Date.now(),
      invite: f.invite(`quota-${index}`), contactGeneration: 0, policyGeneration: 1, policySource: "manual", transferKeys: [], state: "waiting_policy" as const }));
    await store.put(aid, groups);
    await assert.rejects(store.put(aid, [{ ...groups[0], id: "overflow", invite: f.invite("overflow") }]), { code: "FRIEND_AUTO_CAPACITY" });
    await store.put(second, [{ ...groups[0], aid: second, invite: f.invite("second-only", second) }]);
    assert.equal(store.groups(aid).length, 256); assert.equal(store.groups(second).length, 1);
    Date.now = () => actualNow() + 7 * 86400000; await store.prune();
    assert.equal(store.groups().length, 0);
    const restored = new FriendAutoRejections(f.root); await restored.load([aid, second]); assert.equal(restored.groups().length, 0);
  } finally { Date.now = actualNow; await f.close(); }
});

test("Owner回调未确认投递时保持等待，远端确认后不冒用Owner再次发送", async () => {
  const f = await fixture();
  try {
    await f.friends.changeContact(aid, peer, "block", await f.expected()); f.setApprove(false);
    let delivered = false, decision: any;
    f.port.autoReject = async (binding, context, guard) => { await guard(); decision ??= { type: "friend.invite.result.v1", schema_version: 1,
      invite_id: context.invite.invite_id, applicant_aid: peer, target_aid: aid, responder_aid: owner, relation_version: binding.relationVersion,
      status: "rejected", decision_id: "owner-confirmed", decided_at_ms: Date.now() }; return { decision, delivered }; };
    await f.capture(f.invite()); await f.friends.flush();
    assert.equal(f.sent.length, 0); delivered = true; await f.friends.flush(); await f.restart(); await f.friends.flush();
    assert.equal(f.sent.length, 0); assert.equal((await f.view()).requests.length, 0);
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    const ledger = new FriendAutoRejections(f.root); await ledger.load([aid]);
    assert.equal(ledger.groups(aid)[0].group.state, "sent"); assert.equal(ledger.groups(aid)[0].group.decision?.decision_id, "owner-confirmed");
  } finally { await f.close(); }
});

test("自动拒绝磁盘保存失败会拒绝capture，不能ACK未保存申请", async () => {
  const f = await fixture();
  try {
    await f.friends.changeContact(aid, peer, "block", await f.expected());
    await writeFile(join(f.root, "friend-auto-rejections"), "阻止目录创建");
    await assert.rejects(f.capture(f.invite()), { code: "EEXIST" });
    assert.equal(f.sent.length, 0); assert.equal(JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")).inbox.length, 0);
  } finally { await f.close(); }
});

test("迁移快照中的邀请重复送达只保留原决定且不占新收件额度", async () => {
  const f = await fixture();
  try {
    const original = f.invite(); await f.capture(original); await f.friends.flush();
    await f.friends.changeContact(aid, peer, "block", await f.expected()); await f.friends.flush();
    await f.capture(original, aid, "after-backlog-transfer"); await f.friends.flush();
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    const ledger = new FriendAutoRejections(f.root); await ledger.load([aid]);
    assert.equal(ledger.groups(aid).length, 1); assert.equal(ledger.groups(aid)[0].backlog, true);
    assert.equal(f.sent.filter(row => row.payload.status === "rejected").length, 1);
  } finally { await f.close(); }
});

test("2MiB自动账本上限独立于条数且损坏决定不能加载", async () => {
  const f = await fixture();
  try {
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    const store = new FriendAutoRejections(f.root); await store.load([aid]);
    const row = { id: "large-group", aid, from: peer, messageId: "large-message", receivedAt: Date.now(), invite: { ...f.invite(), introduction: "大".repeat(800000) },
      contactGeneration: 0, policyGeneration: 1, policySource: "manual", transferKeys: [], state: "waiting_policy" as const };
    await assert.rejects(store.put(aid, [row]), { code: "FRIEND_AUTO_CAPACITY" });
    await store.put(aid, [{ ...row, invite: f.invite() }]);
    const { createHash } = await import("node:crypto"); const file = join(f.root, "friend-auto-rejections", `${createHash("sha256").update(aid).digest("hex")}.json`);
    const disk = JSON.parse(await readFile(file, "utf8")); disk.groups[0].state = "sent"; await writeFile(file, JSON.stringify(disk));
    await assert.rejects(new FriendAutoRejections(f.root).load([aid]), { code: "FRIEND_AUTO_STORE_INVALID" });
  } finally { await f.close(); }
});

test("管理撤权失败保留原操作并显示处理中，恢复后按原代次确认", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); await f.friends.decide(aid, (await f.view()).requests[0].id, "approve");
    let available = false; const generations: number[] = [];
    f.port.revokeManagement = async (_binding, _peer, generation, guard) => { await guard(); generations.push(generation); if (!available) throw new Error("管理配置暂不可用"); return { managementState: "retained", reason: "仍有独立管理授权" }; };
    const expected = await f.expected(), result = await f.friends.changeContact(aid, peer, "remove", expected);
    assert.equal(result.state, "processing"); assert.equal(result.managementState, "revoking");
    assert.equal((await f.menu.bindingAccess(aid, peer)).allowed, false);
    assert.ok((await f.view()).contactOperations?.some(row => row.operationId === result.operationId && row.phase === "revoking"));
    available = true; await f.friends.flush();
    const operation = (await f.view()).contactOperations?.find(row => row.operationId === result.operationId);
    assert.equal(operation?.phase, "completed"); assert.equal(operation?.managementState, "retained"); assert.ok(generations.every(value => value === 0));
    assert.equal(f.menu.contactGeneration(aid, owner, peer), 1);
  } finally { await f.close(); }
});

test("旧版账本缺少关系代次时首次查询直接显示好友且不写授权", async () => {
  const f = await fixture();
  try {
    await f.capture(f.invite()); await f.friends.flush(); await f.friends.decide(aid, (await f.view()).requests[0].id, "approve"); await f.friends.flush();
    await f.friends.close();
    const file = join(f.root, "friends.json"), disk = JSON.parse(await readFile(file, "utf8"));
    for (const row of [...disk.inbox, ...disk.requests, ...disk.outbox]) delete row.contactGeneration;
    delete disk.contactOperations; await writeFile(file, JSON.stringify(disk));
    const prior = await readFile(join(f.root, "access-policy.json"), "utf8");
    await f.restart(); const view = await f.view();
    assert.equal(view.contacts?.find(row => row.aid === peer)?.state, "friend");
    assert.equal(view.contacts?.find(row => row.aid === peer)?.contactGeneration, 0);
    assert.equal(await readFile(join(f.root, "access-policy.json"), "utf8"), prior);
  } finally { await f.close(); }
});

test("远端Owner只有匹配持久意图的同步入口可修改且重放回读冻结回执", async () => {
  const f = await fixture();
  try {
    f.setApprove(false); const expected = await f.expected(), authorization: ContactOwnerAuthorization = { operationId: "owner-registered-operation", policyRevision: 1, expectedContactGeneration: 0, restrictions: [{ restriction_source: "manual" }], restrictionSource: "manual" };
    await assert.rejects(f.friends.applyOwnerContact(aid, peer, "block", expected, authorization), { code: "CONTACT_OWNER_SYNC_REQUIRED" });
    let checked = 0;
    f.port.authorizeOwnerContact = async (binding, target, action, saved, guard) => { await guard(); checked++; assert.equal(binding.canApprove, false); assert.equal(target, peer);
      if (action !== "block" || saved.operationId !== authorization.operationId || saved.policyRevision !== 1) throw new Error("Owner记录不匹配"); };
    const result = await f.friends.applyOwnerContact(aid, peer, "block", expected, authorization);
    assert.equal(result.state, "blocked"); assert.equal(result.operationId, authorization.operationId); assert.equal(result.policyRevision, 1); assert.ok(checked > 1);
    const newer = await f.menu.approveFriend(aid, "another.agentid.cn", owner, `${aid}@1`, async () => {});
    assert.notEqual(newer, result.accessRevision);
    const replay = await f.friends.applyOwnerContact(aid, peer, "block", expected, authorization);
    assert.deepEqual(replay, result, "原操作重放返回完成时持久回执，不用新策略版本冒充");
    const operation = (await f.view()).contactOperations?.find(row => row.operationId === result.operationId);
    assert.deepEqual(operation?.result, result); assert.equal(operation?.expectedAccessRevision, expected.expectedAccessRevision);
  } finally { await f.close(); }
});

test("多来源Owner解除手工黑名单保留名录限制和原代次，后续邀请使用当前屏蔽代次", async () => {
  const f = await fixture();
  try {
    f.setApprove(false); f.port.authorizeOwnerContact = async (_binding, _peer, _action, _authorization, guard) => { await guard(); };
    const directory = { restriction_source: "owner_directory" as const, source_revision: "directory-1" }, manual = { restriction_source: "manual" as const };
    const apply = async (action: "block" | "unblock", revision: number, restrictions: ContactOwnerAuthorization["restrictions"], restrictionSource: ContactOwnerAuthorization["restrictionSource"]) => f.friends.applyOwnerContact(aid, peer, action, await f.expected(),
      { operationId: `multi-source-${revision}`, policyRevision: revision, expectedContactGeneration: f.menu.contactGeneration(aid, owner, peer), restrictions, restrictionSource });
    await apply("block", 1, [directory], "owner_directory");
    assert.deepEqual(f.menu.contactRestrictions(aid, owner, peer), [directory]);
    await apply("block", 2, [manual, directory], "manual");
    const result = await apply("unblock", 3, [directory], "manual");
    assert.equal(result.state, "unblocked"); assert.equal(result.blocked, true); assert.equal(result.contactGeneration, 2);
    assert.deepEqual(f.menu.contactRestrictions(aid, owner, peer), [directory]); assert.equal((await f.menu.bindingAccess(aid, peer)).blocked, true);
    assert.deepEqual((await f.view()).deniedAids, []); assert.equal((await f.view()).contacts?.find(row => row.aid === peer)?.canUnblock, false);
    await f.capture(f.invite("after-manual-unblock")); await f.friends.flush();
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    const ledger = new FriendAutoRejections(f.root); await ledger.load([aid]); const group = ledger.groups(aid)[0].group;
    assert.equal(group.policyGeneration, 2); assert.equal(group.policySource, "owner_directory"); assert.equal(group.state, "waiting_policy");
    await f.restart(); assert.deepEqual(f.menu.contactRestrictions(aid, owner, peer), [directory]);
    assert.deepEqual((await f.view()).contactOperations?.find(row => row.operationId === "multi-source-3")?.result, result);
  } finally { await f.close(); }
});

test("旧禁止项等待Owner确认后提升屏蔽代次，保留原申请代次并由真实Owner拒绝", async () => {
  const f = await fixture();
  const { ContactOwnerPolicies } = await import("../src-ts/plugins/aun/contact-owner-policies");
  const authority = new ContactOwnerPolicies(join(f.root, "owner-authority"), { binding: target => f.port.binding(target), connection: () => "test-owner-connection",
    send: (from, to, payload, params, guard) => f.port.send(from, to, payload, params, guard) });
  try {
    const policy = f.menu.friendSnapshot(aid, owner, `${aid}@1`);
    await f.menu.changeContact(aid, peer, owner, `${aid}@1`, "block", policy.accessRevision, async () => {});
    await f.friends.close(); const file = join(f.root, "access-policy.json"), disk = JSON.parse(await readFile(file, "utf8"));
    delete disk.records[aid].removedAids; delete disk.records[aid].contactGeneration; delete disk.records[aid].contactRestrictions;
    await writeFile(file, JSON.stringify(disk)); await f.menu.load(); await f.restart(); await authority.load();
    f.port.autoReject = (binding, context, guard) => authority.remoteAutoReject(binding, context, guard); f.setApprove(false);
    await f.capture(f.invite("legacy-waiting-policy")); await f.friends.flush();
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    let ledger = new FriendAutoRejections(f.root); await ledger.load([aid]); const waiting = ledger.groups(aid)[0].group;
    assert.equal(waiting.policyGeneration, 1); assert.equal(waiting.state, "waiting_policy"); assert.equal(waiting.decision, undefined);
    f.setApprove(true); f.port.contactApplied = async (binding, target, _action, operationId, guard) => {
      await authority.recordAppliedWithinContact(binding, target, true, f.menu.contactGeneration(aid, owner, target), f.menu.contactRestrictions(aid, owner, target), guard,
        { operationId, accessRevision: f.menu.friendSnapshot(aid, owner, `${aid}@1`).accessRevision });
    };
    await f.friends.changeContact(aid, peer, "block", await f.expected()); await f.friends.flush();
    ledger = new FriendAutoRejections(f.root); await ledger.load([aid]); const applied = ledger.groups(aid)[0].group;
    assert.equal(applied.policyGeneration, 2); assert.equal(applied.contactGeneration, waiting.contactGeneration); assert.equal(applied.state, "sent");
    assert.equal(authority.currentPolicy(await f.port.binding(aid), peer)?.contactGeneration, 2);
    assert.equal(f.sent.filter(row => row.payload.status === "rejected" && row.payload.invite_id === "legacy-waiting-policy").length, 1);
    assert.equal((await f.view()).requests.some(row => row.state === "pending"), false);
  } finally { await authority.close(); await f.close(); }
});

test("2048条未完成联系人操作时拒绝新意图并保留可重启账本和原关系", async () => {
  const f = await fixture();
  try {
    const expected = { ownerAid: owner, relationVersion: 2, association: `${aid}@1`, expectedAccessRevision: f.menu.friendSnapshot(aid, owner, `${aid}@1`).accessRevision };
    const binding = await f.port.binding(aid); await f.friends.close();
    const contactOperations = Array.from({ length: 2048 }, (_, index) => ({ id: `unfinished-${index}`, binding, peer: `pending-${index}.agentid.cn`, action: "remove",
      generation: 0, expectedAccessRevision: "original-access", phase: "revoking" }));
    const file = join(f.root, "friends.json"); await writeFile(file, JSON.stringify({ schemaVersion: 1, inbox: [], requests: [], outbox: [], contactOperations }));
    await f.restart(); await assert.rejects(f.friends.changeContact(aid, peer, "remove", expected), { code: "FRIEND_CAPACITY" });
    await assert.rejects(f.friends.changeContact(aid, peer, "remove", { ...expected, expectedAccessRevision: "earlier-access" }), { code: "FRIEND_CAPACITY" });
    assert.equal(JSON.parse(await readFile(file, "utf8")).contactOperations.length, 2048);
    const policy = f.menu.friendSnapshot(aid, owner, `${aid}@1`); assert.equal(policy.accessRevision, expected.expectedAccessRevision); assert.equal(policy.removedAids.includes(peer), false);
    await f.restart(); assert.equal(JSON.parse(await readFile(file, "utf8")).contactOperations.length, 2048);
  } finally { await f.close(); }
});

test("仅Owner名录屏蔽且本机无denied时，新邀请进入自动账本并由真实Owner可靠拒绝", async () => {
  const f = await fixture();
  const { ContactOwnerPolicies } = await import("../src-ts/plugins/aun/contact-owner-policies");
  const authority = new ContactOwnerPolicies(join(f.root, "directory-owner"), { binding: target => f.port.binding(target), connection: () => "directory-owner-connection",
    ownerSources: async () => [{ restriction_source: "owner_directory", source_revision: "directory-2" }],
    send: (from, to, payload, params, guard) => f.port.send(from, to, payload, params, guard) });
  try {
    await authority.load(); await f.menu.approveFriend(aid, "another.agentid.cn", owner, `${aid}@1`, async () => {});
    f.directory.blocked_aids = [{ target_type: "aid", target_id: peer }];
    f.port.autoReject = async (binding, context, guard) => {
      assert.equal(context.policySource, "owner_directory");
      const sources = [{ restriction_source: "owner_directory" as const, source_revision: "directory-2" }];
      await authority.recordApplied(binding, peer, true, context.policyGeneration, sources, guard);
      return authority.remoteAutoReject(binding, context, guard);
    };
    await f.capture(f.invite("directory-only-invite")); await f.friends.flush();
    assert.deepEqual(f.menu.friendSnapshot(aid, owner, `${aid}@1`).deniedAids, []);
    assert.equal((await f.view()).requests.some(row => row.state === "pending"), false);
    assert.equal(f.sent.find(row => row.payload.invite_id === "directory-only-invite")?.payload.status, "rejected");
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    const ledger = new FriendAutoRejections(f.root); await ledger.load([aid]);
    assert.equal(ledger.groups(aid)[0].group.state, "sent"); assert.equal(ledger.groups(aid)[0].group.policySource, "owner_directory");
  } finally { await authority.close(); await f.close(); }
});

test("普通菜单版本并发更新后未生效联系人意图终结，刷新新版本可重新操作", async () => {
  const f = await fixture();
  try {
    await f.menu.approveFriend(aid, peer, owner, `${aid}@1`, async () => {});
    const token = (await f.menuRequest({ type: "menu.token.request" })).data.menu_token;
    const expected = await f.expected(), originalBinding = f.port.binding; let changed = false;
    f.port.binding = async target => {
      const binding = await originalBinding(target);
      const disk = await readFile(join(f.root, "friends.json"), "utf8").then(JSON.parse).catch(() => undefined);
      if (!changed && disk?.contactOperations?.some((row: any) => row.phase === "intent")) {
        changed = true;
        const reply = await f.menuRequest({ type: "menu.update", name: "connect", menu_token: token, value: JSON.stringify({ maxTimes: 7, coolDown: 60 }),
          args: { self: aid, resource: "requestLimit", expectedAccessRevision: expected.expectedAccessRevision } });
        assert.equal(reply.data.changed, true);
      }
      return binding;
    };
    await assert.rejects(f.friends.changeContact(aid, peer, "remove", expected), { code: "CONFLICT" });
    assert.equal((await f.menu.bindingAccess(aid, peer)).explicit, true);
    const failed = (await f.view()).contactOperations?.find(row => row.expectedAccessRevision === expected.expectedAccessRevision);
    assert.equal(failed?.phase, "invalidated"); assert.equal(failed?.state, "unconfirmed"); assert.equal(failed?.retryable, true); assert.equal(failed?.result, undefined);
    const result = await f.friends.changeContact(aid, peer, "remove", await f.expected()); assert.equal(result.state, "removed");
    await f.restart(); assert.equal((await f.view()).contactOperations?.find(row => row.operationId === failed.operationId)?.state, "unconfirmed");
  } finally { await f.close(); }
});

test("联系人writer已写入后返回冲突时保留原操作恢复，不把已应用关系标可重试", async () => {
  const f = await fixture();
  try {
    await f.menu.approveFriend(aid, peer, owner, `${aid}@1`, async () => {});
    const change = f.menu.changeContact.bind(f.menu), expected = await f.expected();
    f.menu.changeContact = async (...args) => { await change(...args); throw Object.assign(new Error("写后确认中断"), { code: "CONFLICT" }); };
    await assert.rejects(f.friends.changeContact(aid, peer, "remove", expected), { code: "CONFLICT" });
    const disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.equal(disk.contactOperations[0].phase, "intent");
    assert.equal(f.menu.contactGeneration(aid, owner, peer), 1); assert.equal((await f.menu.bindingAccess(aid, peer)).allowed, false);
    f.menu.changeContact = change; await f.friends.flush();
    const saved = (await f.view()).contactOperations?.find(row => row.expectedAccessRevision === expected.expectedAccessRevision);
    assert.equal(saved?.phase, "completed"); assert.equal(saved?.retryable, undefined); assert.equal(saved?.result?.state, "removed");
  } finally { await f.close(); }
});

test("黑名单详情投影等待Owner、投递确认与处理错误，不影响修改能力", async () => {
  const f = await fixture();
  try {
    await f.friends.changeContact(aid, peer, "block", await f.expected()); f.setApprove(false);
    await f.capture(f.invite("status-reason")); await f.friends.flush();
    assert.match((await f.view()).contacts?.find(row => row.aid === peer)?.reason ?? "", /等待 Owner 策略确认/);
    f.setApprove(true); f.setOffline(true); await f.friends.flush();
    const row = (await f.view()).contacts?.find(row => row.aid === peer);
    assert.match(row?.reason ?? "", /等待持久投递确认/); assert.match(row?.reason ?? "", /暂时离线/); assert.equal(row?.canUnblock, true);
  } finally { await f.close(); }
});

test("真实通道规则限制的邀请不冒充Owner黑名单自动拒绝", async () => {
  for (const existingPolicy of [false, true]) {
    const f = await fixture();
    try {
      if (existingPolicy) await f.menu.approveFriend(aid, "another.agentid.cn", owner, `${aid}@1`, async () => {});
      f.setRules(owner); let invoked = false; f.port.autoReject = async () => { invoked = true; return undefined; };
      await f.capture(f.invite(`channel-limited-${existingPolicy}`)); await f.friends.flush();
      assert.equal((await f.menu.bindingAccess(aid, peer)).blockSource, "channel_rule"); assert.equal(invoked, false); assert.equal(f.sent.length, 0);
      const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
      const ledger = new FriendAutoRejections(f.root); await ledger.load([aid]); assert.equal(ledger.groups(aid).length, 0);
    } finally { await f.close(); }
  }
});

test("旧版仅名录屏蔽隔离收据在无本机策略记录时仍可迁移并可靠拒绝", async () => {
  const f = await fixture();
  try {
    const invite = f.invite("legacy-directory-quarantine"); await f.friends.close();
    await writeFile(join(f.root, "friends.json"), JSON.stringify({ schemaVersion: 1, requests: [], outbox: [], inbox: [{ id: "legacy-directory-receipt", aid,
      from: peer, messageId: "legacy-source-message", receivedAt: Date.now(), payload: invite, state: "quarantined", error: "申请人已被明确禁止" }] }));
    f.directory.blocked_aids = [{ target_type: "aid", target_id: peer }]; await f.restart(); await f.friends.flush();
    assert.equal(f.sent.find(row => row.payload.invite_id === invite.invite_id)?.payload.status, "rejected");
    const { FriendAutoRejections } = await import("../src-ts/plugins/aun/friend-auto-rejections");
    const ledger = new FriendAutoRejections(f.root); await ledger.load([aid]);
    assert.equal(ledger.groups(aid)[0].backlog, true); assert.equal(ledger.groups(aid)[0].group.policySource, "owner_directory");
    assert.equal(JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")).inbox.length, 0);
  } finally { await f.close(); }
});

test("写意图前策略版本冲突保存唯一未生效终态，刷新后可操作原好友", async () => {
  const f = await fixture(), otherPeer = "other-contact.agentid.cn";
  try {
    await f.menu.approveFriend(aid, peer, owner, `${aid}@1`, async () => {});
    await f.menu.approveFriend(aid, otherPeer, owner, `${aid}@1`, async () => {});
    const stale = await f.expected();
    await f.friends.changeContact(aid, otherPeer, "remove", stale);
    const before = await readFile(join(f.root, "access-policy.json"), "utf8");
    await Promise.all(Array.from({ length: 2 }, () => assert.rejects(f.friends.changeContact(aid, peer, "remove", stale), { code: "CONTACT_CONFLICT" })));
    let records = (await f.view()).contactOperations?.filter(row => row.peerAid === peer && row.action === "remove" && row.expectedAccessRevision === stale.expectedAccessRevision) ?? [];
    assert.equal(records.length, 1); const failed = records[0];
    assert.equal(failed.phase, "invalidated"); assert.equal(failed.state, "unconfirmed"); assert.equal(failed.retryable, true); assert.equal(failed.result, undefined);
    assert.equal(failed.ownerAid, stale.ownerAid); assert.equal(failed.relationVersion, stale.relationVersion); assert.equal(failed.association, stale.association);
    assert.equal((await f.menu.bindingAccess(aid, peer)).explicit, true); assert.equal(await readFile(join(f.root, "access-policy.json"), "utf8"), before);
    await assert.rejects(f.friends.changeContact(aid, peer, "remove", stale), { code: "CONTACT_CONFLICT" });
    await f.restart();
    records = (await f.view()).contactOperations?.filter(row => row.peerAid === peer && row.action === "remove" && row.expectedAccessRevision === stale.expectedAccessRevision) ?? [];
    assert.equal(records.length, 1); assert.equal(records[0].operationId, failed.operationId);
    const fresh = await f.expected(), result = await f.friends.changeContact(aid, peer, "remove", fresh); assert.equal(result.state, "removed");
    assert.deepEqual(await f.friends.changeContact(aid, peer, "remove", fresh), result);
    await assert.rejects(f.friends.changeContact(aid, peer, "remove", stale), { code: "CONTACT_CONFLICT" });
    assert.equal((await f.view()).contactOperations?.filter(row => row.peerAid === peer && row.expectedAccessRevision === stale.expectedAccessRevision).length, 1);
  } finally { await f.close(); }
});

test("远端Owner写意图前版本冲突沿用原operationId和policyRevision且重复不增加终态", async () => {
  const f = await fixture();
  try {
    const stale = await f.expected(); await f.menu.approveFriend(aid, "other-contact.agentid.cn", owner, `${aid}@1`, async () => {});
    f.setApprove(false); f.port.authorizeOwnerContact = async (_binding, _peer, _action, _authorization, guard) => { await guard(); };
    const authorization: ContactOwnerAuthorization = { operationId: "owner-stale-access-operation", policyRevision: 7, expectedContactGeneration: 0,
      restrictions: [{ restriction_source: "manual" }], restrictionSource: "manual" };
    for (let index = 0; index < 2; index++) await assert.rejects(f.friends.applyOwnerContact(aid, peer, "block", stale, authorization), { code: "CONTACT_CONFLICT" });
    const rows = (await f.view()).contactOperations?.filter(row => row.operationId === authorization.operationId) ?? [];
    assert.equal(rows.length, 1); assert.equal(rows[0].phase, "invalidated"); assert.equal(rows[0].retryable, true);
    assert.equal(rows[0].policyRevision, 7); assert.equal(rows[0].expectedAccessRevision, stale.expectedAccessRevision); assert.equal(rows[0].result, undefined);
    assert.equal(f.menu.contactGeneration(aid, owner, peer), 0); assert.deepEqual((await f.view()).deniedAids, []);
    await f.restart(); assert.equal((await f.view()).contactOperations?.find(row => row.operationId === authorization.operationId)?.policyRevision, 7);
  } finally { await f.close(); }
});

test("写意图前原Owner或关联不匹配及无审批权限时不生成当前范围终态", async () => {
  const f = await fixture();
  try {
    const stale = await f.expected(); await f.menu.approveFriend(aid, "other-contact.agentid.cn", owner, `${aid}@1`, async () => {});
    await assert.rejects(f.friends.changeContact(aid, peer, "remove", { ...stale, ownerAid: "former-owner.agentid.cn" }), { code: "CONTACT_CONFLICT" });
    await assert.rejects(f.friends.changeContact(aid, peer, "remove", { ...stale, association: "former-binding@1" }), { code: "CONTACT_CONFLICT" });
    f.setApprove(false); await assert.rejects(f.friends.changeContact(aid, peer, "remove", stale), { code: "CONTACT_OWNER_SYNC_REQUIRED" });
    assert.deepEqual((await f.view()).contactOperations, []);
  } finally { await f.close(); }
});

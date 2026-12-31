import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ContactOwnerPolicies, type ContactOwnerPolicyPort, type ContactRestriction, type ContactTargetSnapshot } from "../src-ts/plugins/aun/contact-owner-policies";
import { AunFriends, type AutoRejectContext, type FriendBinding, type FriendPort } from "../src-ts/plugins/aun/friends";
import { AunMenu } from "../src-ts/plugins/aun/menu";

const targetAid = "target.agentid.cn", ownerAid = "owner.agentid.cn", peerAid = "friend.agentid.cn";
const guard = async () => {};
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aun-owner-policies-")), targetRoot = join(root, "target"), ownerRoot = join(root, "owner");
  let connection = "connection-1", relationVersion = 2, association = "qwen@1", failResult = false, failAfterApply = false, applyCount = 0;
  let ownedSources: ContactRestriction[] = [];
  const binding = (localOwner: boolean): FriendBinding => ({ aid: targetAid, pluginId: "qwen", ownerAid, relationVersion, association, canApprove: localOwner });
  let snapshot: ContactTargetSnapshot = { aid: targetAid, peerAid, ownerAid, relationVersion, association, accessRevision: "access-0", contactGeneration: 0, blocked: false };
  const sent: Array<{ from: string; to: string; payload: Record<string, any>; params: Record<string, unknown> }> = [];
  let owner: ContactOwnerPolicies, target: ContactOwnerPolicies;
  const send: ContactOwnerPolicyPort["send"] = async (from, to, payload, params, before) => {
    await before();
    if (failResult && payload.type === "friend.invite.result.v1") throw new Error("申请人暂时离线");
    sent.push({ from, to, payload: structuredClone(payload), params });
    if (payload.type !== "friend.invite.result.v1") await (to === ownerAid ? owner : target).capture(to, { from, to, payload, encrypted: true, message_id: String(params.message_id ?? `message-${sent.length}`) });
    return { status: "accepted", storage: "persistent" };
  };
  const targetPort: ContactOwnerPolicyPort = { binding: async () => binding(false), connection: () => connection, send,
    queryTarget: async () => structuredClone(snapshot),
    applyTarget: async (_binding, intent) => {
      applyCount++;
      snapshot = { ...snapshot, accessRevision: `access-${applyCount}`, contactGeneration: snapshot.contactGeneration + (intent.action === "contact_unblock" ? 0 : 1),
        blocked: !!intent.restrictions.length, operationId: intent.operation_id, policyRevision: intent.policy_revision };
      if (failAfterApply) { failAfterApply = false; throw new Error("写入后连接中断"); }
      return structuredClone(snapshot);
    } };
  const ownerPort: ContactOwnerPolicyPort = { binding: async () => binding(true), connection: () => connection, send,
    ownerSources: async () => structuredClone(ownedSources), queryTarget: async () => structuredClone(snapshot),
    applyTarget: async (_binding, intent) => {
      await target.applyOwnerIntent(binding(false), ownerAid, intent, guard); return structuredClone(snapshot);
    } };
  owner = new ContactOwnerPolicies(ownerRoot, ownerPort); target = new ContactOwnerPolicies(targetRoot, targetPort);
  await owner.load(); await target.load();
  const context = (name = "invite-1", created = Date.now()): AutoRejectContext => ({ requestId: `event-${name}`, from: peerAid, sourceMessageId: `message-${name}`,
    contactGeneration: 0, policyGeneration: snapshot.contactGeneration, policySource: "manual", invite: { type: "friend.invite.v1", schema_version: 1, invite_id: name,
      applicant_aid: peerAid, target_aid: targetAid, created_at_ms: created, expires_at_ms: created + 3 * 86400000, introduction: "申请建立联系人关系" } });
  return { root, ownerRoot, targetRoot, sent, context, binding, ownerPort, targetPort, get owner() { return owner; }, get target() { return target; },
    get snapshot() { return snapshot; }, get applyCount() { return applyCount; },
    async capabilities() { await target.discover(binding(false), guard); await owner.discover(binding(true), guard, "target"); },
    reconnect() { connection = "connection-2"; }, changeAssociation() { association = "qwen@2"; },
    setSources(value: ContactRestriction[]) { ownedSources = value; }, offline(value: boolean) { failResult = value; }, failApplied() { failAfterApply = true; },
    async restartOwner() { await owner.close(); owner = new ContactOwnerPolicies(ownerRoot, ownerPort); await owner.load(); },
    async close() { await owner.close(); await target.close(); await rm(root, { recursive: true, force: true }); } };
}

test("能力只接受本连接的双端挑战，重连与重新关联后失效", async () => {
  const f = await fixture();
  try {
    assert.equal(f.target.supported(f.binding(false)), false);
    await f.capabilities(); assert.equal(f.target.supported(f.binding(false)), true); assert.equal(f.owner.supported(f.binding(true), "target"), true);
    assert.ok(f.sent.every(row => row.params.encrypt === true && row.params.message_class === "control" && row.params.ttl === 0));
    f.reconnect(); assert.equal(f.target.supported(f.binding(false)), false); assert.equal(f.owner.supported(f.binding(true), "target"), false);
    await f.capabilities(); assert.equal(f.target.supported(f.binding(false)), true);
    f.changeAssociation(); assert.equal(f.target.supported(f.binding(false)), false);
  } finally { await f.close(); }
});

test("Owner 先存 prepared 再同步，回执丢失按原操作回读且不二次递增", async () => {
  const f = await fixture();
  try {
    await f.capabilities();
    const prepared = await f.owner.prepare(f.binding(true), peerAid, "contact_block", "manual", guard);
    assert.equal(prepared.phase, "prepared"); assert.equal(f.applyCount, 0);
    f.failApplied(); await assert.rejects(f.owner.synchronize(f.binding(true), peerAid, guard), /写入后连接中断/);
    assert.equal(f.owner.currentPolicy(f.binding(true), peerAid)?.phase, "prepared"); assert.equal(f.applyCount, 1);
    await f.restartOwner(); await f.owner.discover(f.binding(true), guard, "target");
    const applied = await f.owner.synchronize(f.binding(true), peerAid, guard);
    assert.equal(applied.operationId, prepared.operationId); assert.equal(applied.phase, "applied"); assert.equal(applied.contactGeneration, 1); assert.equal(f.applyCount, 1);
    await f.target.recover();
    assert.equal(f.target.currentPolicy(f.binding(false), peerAid)?.authority, "mirror"); assert.equal(f.target.currentPolicy(f.binding(false), peerAid)?.phase, "applied");
  } finally { await f.close(); }
});

test("同一对象只保留一个 prepared 意图，另一来源必须等待原操作确认", async () => {
  const f = await fixture();
  try {
    await f.capabilities();
    const outcomes = await Promise.allSettled([
      f.owner.prepare(f.binding(true), peerAid, "contact_block", "manual", guard),
      f.owner.prepare(f.binding(true), peerAid, "contact_block", "owner_directory", guard, "directory-1"),
    ]);
    assert.equal(outcomes.filter(value => value.status === "fulfilled").length, 1);
    const rejected = outcomes.find(value => value.status === "rejected") as PromiseRejectedResult;
    assert.equal(rejected.reason.code, "CONTACT_POLICY_PENDING"); assert.equal(f.applyCount, 0);
    assert.equal(f.owner.currentPolicy(f.binding(true), peerAid)?.intent?.restriction_source, "manual");
  } finally { await f.close(); }
});

test("目标明确未应用的远端冲突终结原意图，保留原屏蔽并允许新版本同步", async () => {
  const f = await fixture();
  let friends: AunFriends | undefined;
  try {
    const binding = f.binding(false), menu = new AunMenu(f.targetRoot, { target: () => binding.association, baseagent: () => "qwen", owner: async () => ownerAid,
      directory: async () => ({ entries: [], blocked_aids: [], personal_assistant: null }), allowFrom: () => "", send: async () => ({}), log() {} });
    await menu.load();
    const port: FriendPort = { agents: () => [{ aid: targetAid, pluginId: "qwen" }], binding: async () => binding, menu,
      peerOwner: async () => "remote-owner.agentid.cn", verifyResult: async () => true, send: f.targetPort.send, log() {},
      authorizeOwnerContact: async (_binding, _peer, _action, authorization, before) => {
        await before(); const record = f.target.currentPolicy(binding, peerAid);
        assert.equal(record?.phase, "prepared"); assert.equal(record.operationId, authorization.operationId); assert.equal(record.policyRevision, authorization.policyRevision);
      } };
    friends = new AunFriends(f.targetRoot, port); await friends.load();
    f.targetPort.queryTarget = f.ownerPort.queryTarget = async (_binding, peer, operationId) => {
      const snapshot = menu.friendSnapshot(targetAid, ownerAid, binding.association);
      const operation = (await friends!.list(targetAid)).agents[0].contactOperations?.find(value => value.operationId === operationId);
      const terminal = operation?.phase === "completed" || operation?.phase === "invalidated" && operation.retryable === true && !operation.result;
      return { aid: targetAid, peerAid: peer, ownerAid, relationVersion: binding.relationVersion, association: binding.association,
        accessRevision: snapshot.accessRevision, contactGeneration: snapshot.contactGeneration[peer] ?? 0, blocked: (await menu.bindingAccess(targetAid, peer)).blocked,
        ...(terminal ? { operationId: operation.operationId, policyRevision: operation.policyRevision, ...(operation.phase === "invalidated" ? { invalidated: true as const } : {}) } : {}) };
    };
    f.targetPort.applyTarget = async (_binding, intent) => {
      await friends!.applyOwnerContact(targetAid, peerAid, intent.action === "contact_unblock" ? "unblock" : "block",
        { ownerAid, relationVersion: binding.relationVersion, association: binding.association, expectedAccessRevision: intent.expectedAccessRevision },
        { operationId: intent.operation_id, policyRevision: intent.policy_revision, expectedContactGeneration: intent.expectedContactGeneration,
          restrictions: intent.restrictions, restrictionSource: intent.restriction_source });
      return f.targetPort.queryTarget!(binding, peerAid, intent.operation_id, guard);
    };
    await f.capabilities(); const applied = await f.owner.sync(f.binding(true), peerAid, "contact_block", "manual", guard);
    const prepared = await f.owner.prepare(f.binding(true), peerAid, "contact_unblock", "manual", guard);
    const change = menu.changeContact.bind(menu); let conflict = true;
    menu.changeContact = async (...args) => {
      if (conflict) { conflict = false; await change(targetAid, "second.agentid.cn", ownerAid, binding.association, "remove",
        menu.friendSnapshot(targetAid, ownerAid, binding.association).accessRevision, guard); }
      return change(...args);
    };
    await assert.rejects(f.owner.synchronize(f.binding(true), peerAid, guard), { code: "CONFLICT" });
    const failed = (await friends.list(targetAid)).agents[0].contactOperations!.find(value => value.operationId === prepared.operationId)!;
    assert.equal(failed.phase, "invalidated"); assert.equal(failed.retryable, true); assert.equal(failed.result, undefined);
    await f.restartOwner(); await f.owner.discover(f.binding(true), guard, "target");
    await assert.rejects(f.owner.recover(), AggregateError); await assert.rejects(f.target.recover(), AggregateError);
    const invalidated = f.owner.currentPolicy(f.binding(true), peerAid)!;
    assert.equal(invalidated.phase, "invalidated"); assert.equal(invalidated.operationId, prepared.operationId); assert.equal(invalidated.policyRevision, prepared.policyRevision);
    assert.deepEqual(invalidated.restrictions, applied.restrictions); assert.equal(invalidated.contactGeneration, applied.contactGeneration);
    assert.equal((await menu.bindingAccess(targetAid, peerAid)).blocked, true);
    await f.restartOwner(); await f.owner.discover(f.binding(true), guard, "target");
    const replacement = await f.owner.prepare(f.binding(true), peerAid, "contact_unblock", "manual", guard);
    assert.notEqual(replacement.operationId, prepared.operationId); assert.equal(replacement.policyRevision, prepared.policyRevision + 1);
    const completed = await f.owner.synchronize(f.binding(true), peerAid, guard);
    assert.equal(completed.phase, "applied"); assert.equal((await menu.bindingAccess(targetAid, peerAid)).blocked, false);
    assert.equal((await friends.list(targetAid)).agents[0].contactOperations!.find(value => value.operationId === replacement.operationId)?.phase, "completed");
  } finally { await friends?.close(); await f.close(); }
});

test("结果未知或终态不匹配原操作时仍保留 prepared，不能新建冲突意图", async () => {
  for (const invalidated of [undefined, true] as const) {
    const f = await fixture();
    try {
      await f.capabilities(); const prepared = await f.owner.prepare(f.binding(true), peerAid, "contact_block", "manual", guard);
      f.ownerPort.queryTarget = async () => ({ ...f.snapshot, accessRevision: "changed-while-pending", operationId: "another-operation",
        policyRevision: prepared.policyRevision, ...(invalidated ? { invalidated } : {}) });
      await assert.rejects(f.owner.synchronize(f.binding(true), peerAid, guard), { code: "CONTACT_POLICY_CONFLICT" });
      assert.equal(f.owner.currentPolicy(f.binding(true), peerAid)?.phase, "prepared"); assert.equal(f.applyCount, 0);
      await assert.rejects(f.owner.prepare(f.binding(true), peerAid, "contact_unblock", "manual", guard), { code: "CONTACT_POLICY_PENDING" });
    } finally { await f.close(); }
  }
});

test("旧 prepared 缺少操作前来源时保留待核验，不根据目标终态补造原授权", async () => {
  const f = await fixture();
  try {
    await f.capabilities(); const prepared = await f.owner.prepare(f.binding(true), peerAid, "contact_block", "manual", guard);
    const path = join(f.ownerRoot, "friend-contact-policies.json"), previous = JSON.parse(await readFile(path, "utf8"));
    delete previous.policies[0].priorRestrictions; await writeFile(path, JSON.stringify(previous));
    await f.restartOwner(); await f.owner.discover(f.binding(true), guard, "target");
    f.ownerPort.queryTarget = async () => ({ ...f.snapshot, operationId: prepared.operationId, policyRevision: prepared.policyRevision, invalidated: true });
    await assert.rejects(f.owner.synchronize(f.binding(true), peerAid, guard), { code: "CONTACT_POLICY_BASE_UNAVAILABLE" });
    assert.equal(f.owner.currentPolicy(f.binding(true), peerAid)?.phase, "prepared"); assert.equal(f.applyCount, 0);
    previous.policies[0].phase = "invalidated"; await writeFile(path, JSON.stringify(previous));
    const reloaded = new ContactOwnerPolicies(f.ownerRoot, f.ownerPort);
    await assert.rejects(reloaded.load(), { code: "CONTACT_POLICY_STORE_INVALID" });
  } finally { await f.close(); }
});

test("多来源取并集，解除手工来源不解除 Owner 名录屏蔽", async () => {
  const f = await fixture();
  try {
    await f.capabilities();
    await f.owner.sync(f.binding(true), peerAid, "contact_block", "manual", guard);
    f.setSources([{ restriction_source: "owner_directory", source_revision: "directory-1" }]);
    await f.owner.sync(f.binding(true), peerAid, "contact_block", "owner_directory", guard, "directory-1");
    const row = await f.owner.sync(f.binding(true), peerAid, "contact_unblock", "manual", guard);
    assert.equal(row.restrictions.length, 1); assert.equal(row.restrictions[0].restriction_source, "owner_directory"); assert.equal(f.snapshot.blocked, true);
    const before = f.sent.length;
    await f.target.remoteAutoReject(f.binding(false), f.context(), guard); await f.owner.flush();
    const result = f.sent.slice(before).find(item => item.payload.type === "friend.invite.result.v1");
    assert.equal(result?.from, ownerAid); assert.equal(result?.to, peerAid);
    f.setSources([]); await f.owner.refreshOwnerSources(f.binding(true), peerAid, guard);
    assert.equal(f.owner.currentPolicy(f.binding(true), peerAid)?.restrictions.length, 0); assert.equal(f.snapshot.blocked, false);
    assert.equal(await f.target.remoteAutoReject(f.binding(false), f.context("after-directory-change"), guard), undefined);
  } finally { await f.close(); }
});

test("无 Owner 授权不请求、不签发；远端请求只由真实 Owner 投递一次结果", async () => {
  const f = await fixture();
  try {
    await f.capabilities();
    assert.equal(await f.target.remoteAutoReject(f.binding(false), f.context(), guard), undefined);
    assert.equal(f.sent.some(row => row.payload.type === "friend.auto_reject.request.v1"), false);
    await f.owner.sync(f.binding(true), peerAid, "contact_block", "manual", guard);
    const context = f.context();
    assert.equal(await f.target.remoteAutoReject(f.binding(false), context, guard), undefined);
    await f.owner.flush();
    const delivered = await f.target.remoteAutoReject(f.binding(false), context, guard);
    assert.equal(delivered?.decision.status, "rejected"); assert.equal(delivered?.delivered, true);
    assert.equal(delivered?.decision.decided_at_ms, f.sent.find(row => row.payload.type === "friend.invite.result.v1")?.payload.decided_at_ms);
    await f.owner.flush();
    assert.equal(f.sent.filter(row => row.payload.type === "friend.invite.result.v1").length, 1);
    assert.ok(f.sent.filter(row => row.payload.type === "friend.invite.result.v1").every(row => row.from === ownerAid));
  } finally { await f.close(); }
});

test("离线保留原决定，queued 不算送达，恢复后沿用决定与决定时间", async () => {
  const f = await fixture();
  try {
    await f.capabilities(); await f.owner.sync(f.binding(true), peerAid, "contact_block", "manual", guard);
    const context = f.context(); await f.target.remoteAutoReject(f.binding(false), context, guard);
    f.offline(true); await assert.rejects(f.owner.flush(), AggregateError);
    const queued = f.target.remoteAutoRejectStatus(f.binding(false), context.requestId);
    assert.equal(queued?.state, "queued");
    const pending = await f.target.remoteAutoReject(f.binding(false), context, guard);
    assert.equal(pending?.delivered, false); assert.deepEqual(pending?.decision, queued?.result);
    await f.restartOwner(); await f.owner.discover(f.binding(true), guard, "target"); f.offline(false); await f.owner.flush();
    const completed = await f.target.remoteAutoReject(f.binding(false), context, guard);
    assert.equal(completed?.delivered, true); assert.equal(completed?.decision.decision_id, queued?.decision_id);
    assert.equal(completed?.decision.decided_at_ms, queued?.result?.decided_at_ms);
  } finally { await f.close(); }
});

test("解除意图保存后立即使旧静默请求失效，过期邀请只生成过期结果", async () => {
  const f = await fixture();
  try {
    await f.capabilities(); await f.owner.sync(f.binding(true), peerAid, "contact_block", "manual", guard);
    const context = f.context(); await f.target.remoteAutoReject(f.binding(false), context, guard);
    await f.owner.prepare(f.binding(true), peerAid, "contact_unblock", "manual", guard); await f.owner.flush();
    assert.equal(f.target.remoteAutoRejectStatus(f.binding(false), context.requestId)?.state, "invalidated");
    assert.equal(f.sent.some(row => row.payload.type === "friend.invite.result.v1"), false);
    await f.owner.synchronize(f.binding(true), peerAid, guard); await f.owner.sync(f.binding(true), peerAid, "contact_block", "manual", guard);
    const expired = f.context("expired", Date.now() - 4 * 86400000); await f.target.remoteAutoReject(f.binding(false), expired, guard); await f.owner.flush();
    const result = await f.target.remoteAutoReject(f.binding(false), expired, guard);
    assert.equal(result?.decision.status, "expired"); assert.ok(result!.decision.decided_at_ms >= expired.invite.expires_at_ms);
  } finally { await f.close(); }
});

test("本机 Owner 登记与决定幂等，目录来源变更前不签发", async () => {
  const f = await fixture();
  try {
    const initial = await f.owner.recordApplied(f.binding(true), peerAid, true, 1, ["legacy_local"], guard);
    assert.equal((await f.owner.recordApplied(f.binding(true), peerAid, true, 1, ["legacy_local"], guard)).policyRevision, initial.policyRevision);
    const context = { ...f.context("local-approved"), policyGeneration: 1 };
    const first = await f.owner.remoteAutoReject(f.binding(true), context, guard), second = await f.owner.remoteAutoReject(f.binding(true), context, guard);
    assert.equal(first?.delivered, true); assert.deepEqual(second, first); assert.equal(f.sent.filter(row => row.payload.type === "friend.invite.result.v1").length, 1);
    await f.owner.recordApplied(f.binding(true), peerAid, true, 2, [{ restriction_source: "owner_directory", source_revision: "directory-1" }], guard);
    assert.equal(await f.owner.remoteAutoReject(f.binding(true), { ...f.context("directory"), policyGeneration: 2 }, guard), undefined);
  } finally { await f.close(); }
});

test("删除其他联系人改变访问版本后，离线拒绝仍恢复原对象策略与原决定", async () => {
  const f = await fixture();
  try {
    const binding = f.binding(true), secondPeer = "second.agentid.cn";
    const menu = new AunMenu(f.root, { target: () => binding.association, baseagent: () => "qwen", owner: async () => ownerAid,
      directory: async () => ({ entries: [], blocked_aids: [], personal_assistant: null }), allowFrom: () => "", send: async () => ({}), log() {} });
    await menu.load();
    await menu.approveFriend(targetAid, secondPeer, ownerAid, binding.association, guard);
    const before = menu.friendSnapshot(targetAid, ownerAid, binding.association);
    const blocked = await menu.changeContact(targetAid, peerAid, ownerAid, binding.association, "block", before.accessRevision, guard);
    const initial = await f.owner.recordAppliedWithinContact(binding, peerAid, true, blocked.contactGeneration[peerAid], ["manual"], guard,
      { accessRevision: blocked.accessRevision });
    const context = { ...f.context("offline-before-remove"), policyGeneration: blocked.contactGeneration[peerAid] };
    f.offline(true); await assert.rejects(f.owner.remoteAutoReject(binding, context, guard), AggregateError);
    const path = join(f.ownerRoot, "friend-owner-auto-rejections", `${createHash("sha256").update(JSON.stringify(targetAid)).digest("hex")}.json`);
    const decision = JSON.parse(await readFile(path, "utf8")).tasks[0].result;
    const removed = await menu.changeContact(targetAid, secondPeer, ownerAid, binding.association, "remove", blocked.accessRevision, guard);
    assert.notEqual(removed.accessRevision, blocked.accessRevision); assert.equal(removed.contactGeneration[peerAid], blocked.contactGeneration[peerAid]);
    const refreshed = await f.owner.recordAppliedWithinContact(binding, peerAid, true, removed.contactGeneration[peerAid], ["manual"], guard,
      { accessRevision: removed.accessRevision });
    assert.equal(refreshed.policyRevision, initial.policyRevision); assert.equal(refreshed.operationId, initial.operationId);
    assert.equal(refreshed.accessRevision, removed.accessRevision);
    await f.restartOwner(); f.offline(false);
    const recovered = await f.owner.remoteAutoReject(binding, context, guard);
    assert.equal(recovered?.delivered, true); assert.equal(recovered?.decision.decision_id, decision.decision_id);
    assert.equal(recovered?.decision.decided_at_ms, decision.decided_at_ms);
    await f.owner.remoteAutoReject(binding, context, guard);
    assert.equal(f.sent.filter(row => row.payload.type === "friend.invite.result.v1").length, 1);
  } finally { await f.close(); }
});

test("本机 Owner 的 260 条旧申请使用迁移快照，不占新收件额度", async () => {
  const f = await fixture();
  try {
    await f.owner.recordApplied(f.binding(true), peerAid, true, 1, ["manual"], guard);
    const createdAt = Date.now();
    for (let index = 0; index < 260; index++) {
      const context = { ...f.context(`backlog-${index}`, createdAt), policyGeneration: 1, backlog: true };
      assert.equal((await f.owner.remoteAutoReject(f.binding(true), context, guard))?.delivered, true);
    }
    assert.equal((await f.owner.remoteAutoReject(f.binding(true), { ...f.context("new-receipt"), policyGeneration: 1 }, guard))?.delivered, true);
    const name = `${createHash("sha256").update(JSON.stringify(targetAid)).digest("hex")}.json`;
    const backlog = JSON.parse(await readFile(join(f.ownerRoot, "friend-owner-auto-rejection-backlogs", name), "utf8"));
    const regular = JSON.parse(await readFile(join(f.ownerRoot, "friend-owner-auto-rejections", name), "utf8"));
    assert.equal(backlog.tasks.length, 260); assert.equal(regular.tasks.length, 1);
    await f.restartOwner();
    assert.equal((await f.owner.remoteAutoReject(f.binding(true), { ...f.context("backlog-0", createdAt), policyGeneration: 1, backlog: true }, guard))?.delivered, true);
    assert.equal(f.sent.filter(row => row.payload.type === "friend.invite.result.v1").length, 261);
  } finally { await f.close(); }
});

test("加载严格校验原邀请与决定关联，查询不写盘且身份隔离", async () => {
  const f = await fixture();
  try {
    await f.owner.recordApplied(f.binding(true), peerAid, true, 1, ["manual"], guard);
    assert.equal(f.owner.currentPolicy({ ...f.binding(true), aid: "second.agentid.cn" }, peerAid), undefined);
    const source = await readFile(join(f.ownerRoot, "friend-contact-policies.json"), "utf8"); f.owner.currentPolicy(f.binding(true), peerAid);
    assert.equal(await readFile(join(f.ownerRoot, "friend-contact-policies.json"), "utf8"), source);
    const context = { ...f.context("store-validation"), policyGeneration: 1 }; await f.owner.remoteAutoReject(f.binding(true), context, guard); await f.owner.close();
    const path = join(f.ownerRoot, "friend-owner-auto-rejections", `${createHash("sha256").update(JSON.stringify(targetAid)).digest("hex")}.json`);
    const file = JSON.parse(await readFile(path, "utf8")); file.tasks[0].result.invite_id = "different-invite"; await writeFile(path, JSON.stringify(file));
    const reloaded = new ContactOwnerPolicies(f.ownerRoot, f.ownerPort); await assert.rejects(reloaded.load(), { code: "CONTACT_POLICY_STORE_INVALID" });
  } finally { await f.close(); }
});

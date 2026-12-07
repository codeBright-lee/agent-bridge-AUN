import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AbilityOperationStore } from "../src-ts/plugins/aun/ability-operation-store";

const now = Date.parse("2026-11-02T12:00:00.000Z");

function input(overrides: Record<string, unknown> = {}) {
  return {
    providerAid: "local.agentid.cn",
    authenticatedCaller: "peer.agentid.cn",
    operationId: "operation-1",
    callId: "call-1",
    path: "agent/status/readiness",
    definitionId: "definition-1",
    params: { nested: { b: 2, a: 1 } },
    effects: ["state.read"],
    executionTarget: { pluginId: "workbuddy", aid: "local.agentid.cn" },
    dedupeRetentionSeconds: 3600,
    expiresAt: now + 60_000,
    ...overrides,
  };
}

async function temporary(run: (file: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mab-ability-operation-"));
  try { await run(join(root, "operations.json")); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("持续授权绑定Peer、Provider、契约及执行目标，到期与撤销不可复活", () => temporary(async file => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const target = { pluginId: "workbuddy", pluginVersion: "1.0.0", ownerAid: "owner.agentid.cn" };
  const request = input({ executionTarget: target });
  const { entry } = await store.draft(request);
  const approval = await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: 43_200_000 });
  assert.ok(approval.grant);
  const grant = approval.grant;
  assert.equal(grant.expiresAt, now + 43_200_000);
  assert.equal((await store.activeGrant(request))?.id, grant.id);
  for (const changed of [
    { authenticatedCaller: "other.agentid.cn" }, { providerAid: "other.agentid.cn" }, { path: "agent/task/run" }, { definitionId: "new-definition" },
    { executionTarget: { ...target, ownerAid: "other.agentid.cn" } }, { executionTarget: { ...target, pluginVersion: "2.0.0" } },
  ]) assert.equal(await store.activeGrant({ ...request, ...changed }), undefined);
  await store.finish(entry.key, "succeeded", { ok: true });
  clock++;
  await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: 43_200_000 });
  assert.equal((await store.listGrants()).length, 1, "重复批准不新增或延长授权");
  const restarted = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal((await restarted.activeGrant(request))?.expiresAt, grant.expiresAt);
  clock = grant.expiresAt;
  assert.equal(await restarted.activeGrant(request), undefined);
  clock = now + 2;
  await restarted.revokeGrant(request.providerAid, grant.id);
  const revoked = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal(await revoked.activeGrant(request), undefined);
  assert.ok((await revoked.listGrants())[0].revokedAt);
}));

test("永久授权多年后及重载后仍有效，撤销和Provider失效均持久生效", () => temporary(async file => {
  let clock = now;
  const request = input({ executionTarget: { pluginId: "workbuddy", pluginVersion: "1", ownerAid: "owner.agentid.cn" } });
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const { entry } = await store.draft(request);
  const { grant } = await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: null });
  assert.ok(grant);
  assert.equal(grant.expiresAt, null);
  await store.finish(entry.key, "succeeded", { ok: true });
  clock += 20 * 365 * 86400_000;
  const restarted = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal((await restarted.activeGrant(request))?.id, grant.id);
  await restarted.revokeGrant(request.providerAid, grant.id);
  const revoked = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal(await revoked.activeGrant(request), undefined);
  const next = await revoked.draft({ ...request, operationId: "永久授权二", expiresAt: clock + 60000 });
  await revoked.approve(next.entry.key, next.entry.confirmationFingerprint, { grantDurationMs: null });
  await revoked.invalidateProvider(request.providerAid);
  assert.equal(await (await AbilityOperationStore.open(file, { now: () => clock })).activeGrant(request), undefined);
}));

test("晚到持续授权只授权未来，不执行过期调用；撤销发布持久撤销授权", () => temporary(async file => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const request = input({ executionTarget: { pluginId: "workbuddy", pluginVersion: "1", ownerAid: "owner.agentid.cn" } });
  const { entry } = await store.draft(request);
  clock += 120000;
  const result = await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: 43_200_000 });
  assert.equal(result.started, false);
  assert.equal((result.entry.result?.error as any).code, "message_expired");
  assert.equal((await store.activeGrant(request))?.createdAt, clock);
  await store.invalidateProvider(request.providerAid);
  assert.equal(await store.activeGrant(request), undefined);
  const restarted = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal(await restarted.activeGrant(request), undefined);
}));

test("持续授权与操作原子落盘，写失败不准入；损坏授权账本停止执行", () => temporary(async file => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const request = input({ executionTarget: { pluginId: "workbuddy", pluginVersion: "1", ownerAid: "owner.agentid.cn" } });
  const { entry } = await store.draft(request);
  await rename(file, file + ".saved"); await mkdir(file);
  await assert.rejects(store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: 43_200_000 }));
  assert.equal((await store.get(entry.key))?.state, "pending_confirmation");
  assert.equal(await store.activeGrant(request), undefined);
  await rm(file, { recursive: true }); await rename(file + ".saved", file);
  await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: 43_200_000 });
  const snapshot = JSON.parse(await readFile(file, "utf8")); snapshot.grants[0].expiresAt = "错误时间";
  await writeFile(file, JSON.stringify(snapshot));
  await assert.rejects(AbilityOperationStore.open(file), /operation_store_corrupt/);
}));

test("并发相同 operation 只创建一个待确认记录并只批准一次执行", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const drafts = await Promise.all([store.draft(input()), store.draft(input({ callId: "call-2" }))]);
  assert.equal(drafts.filter(item => item.created).length, 1);
  assert.deepEqual(drafts.map(item => item.entry.state), ["pending_confirmation", "pending_confirmation"]);
  const approvals = await Promise.all(drafts.map(item => store.approve(item.entry.key, item.entry.confirmationFingerprint)));
  assert.equal(approvals.filter(item => item.started).length, 1);
  assert.deepEqual(approvals.map(item => item.entry.state), ["executing", "executing"]);
}));

test("同一幂等键的完整指纹变化时返回 idempotency_conflict", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  await store.draft(input());
  await assert.rejects(store.draft(input({ path: "agent/other/readiness" })), /idempotency_conflict/);
  await assert.rejects(store.draft(input({ executionTarget: { pluginId: "qwenwork", aid: "local.agentid.cn" } })), /idempotency_conflict/);
}));

test("重启把 executing 记为 unknown，成功结果可用新的 call_id 回显", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const { entry } = await store.draft(input());
  await store.approve(entry.key, entry.confirmationFingerprint);
  const restarted = await AbilityOperationStore.open(file, { now: () => now + 1 });
  const unknown = await restarted.draft(input({ callId: "call-retry" }));
  assert.equal(unknown.entry.state, "unknown");
  const approval = await restarted.approve(unknown.entry.key, unknown.entry.confirmationFingerprint);
  assert.equal(approval.started, false);

  const completed = await AbilityOperationStore.open(join(file, "..", "results.json"), { now: () => now });
  const resultDraft = await completed.draft(input({ operationId: "operation-2" }));
  await completed.approve(resultDraft.entry.key, resultDraft.entry.confirmationFingerprint);
  await completed.finish(resultDraft.entry.key, "succeeded", { type: "ability", role: "result", call_id: "call-1", ok: true, execution_state: "completed", result: { status: "ready" } });
  const resultRestarted = await AbilityOperationStore.open(join(file, "..", "results.json"), { now: () => now + 1 });
  const result = await resultRestarted.replay(resultDraft.entry.key, "call-new");
  assert.equal(result?.callId, "call-new");
  assert.equal((result?.result as Record<string, unknown>).call_id, "call-new");
  assert.equal(result?.state, "succeeded");
}));

test("落盘失败时 draft 拒绝且调用方不能启动执行", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  await mkdir(file);
  let executions = 0;
  let created = false;
  await assert.rejects(async () => {
    const draft = await store.draft(input());
    created = draft.created;
    if (draft.created) executions++;
  });
  assert.equal(created, false);
  assert.equal(executions, 0);
}));

test("canonical params 忽略对象键顺序，数组顺序仍参与指纹", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const first = await store.draft(input({ params: { a: 1, nested: { x: true, y: "v" } } }));
  const same = await store.draft(input({ params: { nested: { y: "v", x: true }, a: 1 }, callId: "call-2" }));
  assert.equal(first.created, true);
  assert.equal(same.created, false);
  assert.equal(same.entry.fingerprint, first.entry.fingerprint);
  await assert.rejects(store.draft(input({ params: { list: [1, 2] } })), /idempotency_conflict/);
}));

test("批准前检查完整指纹与过期时间，终态结果在保留期内去重", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const { entry } = await store.draft(input());
  await assert.rejects(store.approve(entry.key, "wrong-fingerprint"), /confirmation_mismatch/);
  clock = now + 12 * 60 * 60 * 1000 + 1;
  const expired = await store.approve(entry.key, entry.confirmationFingerprint);
  assert.equal(expired.started, false);
  assert.equal(expired.entry.state, "failed");
  await assert.rejects(store.draft(input({ path: "agent/other/readiness" })), /idempotency_conflict/);
  clock = now + 13 * 60 * 60 * 1000 + 1;
  const afterRetention = await store.draft(input({ path: "agent/other/readiness" }));
  assert.equal(afterRetention.created, true);
}));

test("审批记录保留 12 小时，但消息 TTL 到期后不得再启动执行", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const accepted = await store.draft(input());
  const confirmationExpiresAt = accepted.entry.confirmationExpiresAt;
  assert.equal(confirmationExpiresAt, now + 12 * 60 * 60 * 1000);
  clock = accepted.entry.expiresAt + 1;
  assert.equal((await store.pending()).some(entry => entry.key === accepted.entry.key), true);
  const tooLate = await store.approve(accepted.entry.key, accepted.entry.confirmationFingerprint);
  assert.equal(tooLate.started, false);
  assert.equal((tooLate.entry.result?.error as Record<string, unknown>).code, "message_expired");
  assert.equal(tooLate.entry.result?.execution_state, "not_executed");

  const rejectable = await store.draft(input({ operationId: "reject-after-ttl" }));
  const denied = await store.reject(rejectable.entry.key, rejectable.entry.confirmationFingerprint);
  assert.equal((denied.entry.result?.error as Record<string, unknown>).code, "user_denied");

  const expired = await store.draft(input({ operationId: "confirmation-expired" }));
  clock = expired.entry.confirmationExpiresAt;
  assert.equal((await store.pending()).some(entry => entry.key === expired.entry.key), false);
  const rejected = await store.approve(expired.entry.key, expired.entry.confirmationFingerprint);
  assert.equal(rejected.started, false);
  assert.equal(rejected.entry.state, "failed");
  assert.equal((rejected.entry.result?.error as Record<string, unknown>).code, "confirmation_expired");
}));

test("批准记录落盘失败时不返回执行许可，修复后仍可批准一次", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const { entry } = await store.draft(input());
  await rename(file, `${file}.backup`);
  await mkdir(file);
  let executions = 0;
  await assert.rejects(async () => {
    if ((await store.approve(entry.key, entry.confirmationFingerprint)).started) executions++;
  });
  assert.equal(executions, 0);
  assert.equal((await store.replay(entry.key, "retry"))?.state, "pending_confirmation");
  await rm(file, { recursive: true });
  await rename(`${file}.backup`, file);
  assert.equal((await store.approve(entry.key, entry.confirmationFingerprint)).started, true);
}));

test("拒绝结果重启后持久回显且重复确认不能启动执行", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const { entry } = await store.draft(input());
  const rejected = await store.reject(entry.key, entry.confirmationFingerprint);
  assert.equal(rejected.started, false);
  assert.equal(rejected.entry.state, "failed");
  const restarted = await AbilityOperationStore.open(file, { now: () => now + 1 });
  const replayed = await restarted.replay(entry.key, "call-rejected-retry");
  assert.equal(replayed?.result?.call_id, "call-rejected-retry");
  assert.deepEqual(replayed?.result?.error, { code: "user_denied", message: "Owner 已拒绝本次调用" });
  assert.equal((await restarted.approve(entry.key, entry.confirmationFingerprint)).started, false);
}));

test("失败执行结果重启后只回投，过期待确认项保存失败且 unknown 不重建", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const failed = await store.draft(input());
  await store.approve(failed.entry.key, failed.entry.confirmationFingerprint);
  await store.finish(failed.entry.key, "failed", { ok: false, execution_state: "failed", error: { code: "internal_error", message: "就绪检查失败" } });
  const pending = await store.draft(input({ operationId: "pending" }));
  const interrupted = await store.draft(input({ operationId: "interrupted" }));
  await store.approve(interrupted.entry.key, interrupted.entry.confirmationFingerprint);
  const restarted = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal((await restarted.replay(failed.entry.key, "retry-failed"))?.result?.call_id, "retry-failed");
  assert.equal((await restarted.draft(input())).created, false);
  clock += 12 * 60 * 60 * 1000;
  assert.equal((await restarted.draft(input({ operationId: "pending" }))).created, false);
  assert.equal((await restarted.draft(input({ operationId: "interrupted" }))).created, false);
  assert.deepEqual(await restarted.pending(), []);
  assert.equal((await restarted.get(pending.entry.key))?.state, "failed");
}));

test("账本损坏时失败关闭并保留原文件", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  await store.draft(input());
  const original = await readFile(file, "utf8");
  await writeFile(file, `${original}无效内容`);
  await assert.rejects(AbilityOperationStore.open(file), /operation_store_corrupt/);
  assert.equal(await readFile(file, "utf8"), `${original}无效内容`);
}));

test("重传时间不改变幂等指纹，新草稿的旧确认不能批准", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const first = await store.draft(input());
  const duplicate = await store.draft(input({ callId: "retry", expiresAt: now + 120_000 }));
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.entry.expiresAt, first.entry.expiresAt);
  assert.equal(duplicate.entry.confirmationExpiresAt, first.entry.confirmationExpiresAt);
  await store.reject(first.entry.key, first.entry.confirmationFingerprint);
  clock += 3601_000;
  const recreated = await store.draft(input({ expiresAt: clock + 60_000 }));
  assert.equal(recreated.created, true);
  assert.equal(recreated.entry.fingerprint, first.entry.fingerprint);
  assert.notEqual(recreated.entry.confirmationFingerprint, first.entry.confirmationFingerprint);
  await assert.rejects(store.approve(recreated.entry.key, first.entry.confirmationFingerprint), /confirmation_mismatch/);
}));

test("get 返回记录深拷贝，调用方不能改写持久指纹或参数", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const { entry } = await store.draft(input());
  const copy = await store.get(entry.key);
  assert.ok(copy);
  copy.fingerprint = "已被外部修改";
  (copy.params.nested as Record<string, unknown>).a = "已被外部修改";
  assert.deepEqual(await store.get(entry.key), entry);
  assert.equal(await store.get("missing"), undefined);
}));

test("停用时只把执行中操作持久化为 unknown，保留待确认与终态", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const executing = await store.draft(input());
  const pending = await store.draft(input({ operationId: "pending" }));
  const completed = await store.draft(input({ operationId: "completed" }));
  await store.approve(executing.entry.key, executing.entry.confirmationFingerprint);
  await store.approve(completed.entry.key, completed.entry.confirmationFingerprint);
  await store.finish(completed.entry.key, "succeeded", { ok: true, execution_state: "completed", result: { status: "ready" } });
  await store.interruptExecuting();
  assert.equal((await store.get(executing.entry.key))?.state, "unknown");
  assert.equal((await store.get(pending.entry.key))?.state, "pending_confirmation");
  assert.equal((await store.get(completed.entry.key))?.state, "succeeded");
  const restarted = await AbilityOperationStore.open(file, { now: () => now + 1 });
  assert.equal((await restarted.get(executing.entry.key))?.state, "unknown");
  assert.equal((await restarted.approve(executing.entry.key, executing.entry.confirmationFingerprint)).started, false);
}));

test("get 读取过期待确认操作时原子保存 confirmation_expired，重启后不再 pending", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const { entry } = await store.draft(input());
  clock = entry.confirmationExpiresAt;
  const expired = await store.get(entry.key);
  assert.equal(expired?.state, "failed");
  assert.equal((expired?.result?.error as Record<string, unknown>).code, "confirmation_expired");
  const restarted = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal((await restarted.pending()).length, 0);
  const replay = await restarted.replay(entry.key, "retry");
  assert.equal((replay?.result?.error as Record<string, unknown>).code, "confirmation_expired");
}));

test("replay、重复 draft 与 pending 访问均持久化过期结果", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const replayEntry = (await store.draft(input({ operationId: "replay" }))).entry;
  const duplicateEntry = (await store.draft(input({ operationId: "duplicate" }))).entry;
  const pendingEntry = (await store.draft(input({ operationId: "pending" }))).entry;
  clock = now + 12 * 60 * 60 * 1000;
  assert.equal((await store.replay(replayEntry.key, "retry"))?.state, "failed");
  assert.equal((await store.draft(input({ operationId: "duplicate", callId: "retry" }))).entry.state, "failed");
  assert.deepEqual((await store.pending()).map(item => item.key), []);
  const restarted = await AbilityOperationStore.open(file, { now: () => clock });
  for (const entry of [replayEntry, duplicateEntry, pendingEntry]) {
    assert.equal((await restarted.get(entry.key))?.state, "failed");
    assert.equal(((await restarted.get(entry.key))?.result?.error as Record<string, unknown>).code, "confirmation_expired");
  }
}));

test("Provider 失效持久拒绝其待确认项，执行中保持 executing", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const pending = await store.draft(input({ operationId: "pending" }));
  const otherProvider = await store.draft(input({ providerAid: "other.agentid.cn", operationId: "other" }));
  const executing = await store.draft(input({ operationId: "executing" }));
  await store.approve(executing.entry.key, executing.entry.confirmationFingerprint);
  const invalidated = await store.invalidateProvider("local.agentid.cn");
  assert.equal(invalidated, 1);
  assert.equal((await store.get(pending.entry.key))?.state, "failed");
  assert.equal(((await store.get(pending.entry.key))?.result?.error as Record<string, unknown>).code, "provider_invalidated");
  assert.equal((await store.get(otherProvider.entry.key))?.state, "pending_confirmation");
  assert.equal((await store.get(executing.entry.key))?.state, "executing");
  const restarted = await AbilityOperationStore.open(file, { now: () => now + 1 });
  assert.equal((await restarted.draft(input({ operationId: "pending", callId: "resend" }))).entry.state, "failed");
  assert.equal((await restarted.approve(pending.entry.key, pending.entry.confirmationFingerprint)).started, false);
}));

test("读取过期结果落盘失败时拒绝返回，修复后仍可持久化原终态", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const { entry } = await store.draft(input());
  await rename(file, `${file}.backup`);
  await mkdir(file);
  clock = entry.confirmationExpiresAt;
  await assert.rejects(store.get(entry.key));
  await rm(file, { recursive: true });
  await rename(`${file}.backup`, file);
  assert.equal((await store.get(entry.key))?.state, "failed");
  const restarted = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal((await restarted.get(entry.key))?.state, "failed");
}));

test("Provider 失效写入失败不伪称成功且自定义拒绝码持久保存", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const { entry } = await store.draft(input());
  await rename(file, `${file}.backup`);
  await mkdir(file);
  await assert.rejects(store.invalidateProvider("local.agentid.cn", "permission_denied", "Owner 已改变"));
  assert.equal((await store.get(entry.key))?.state, "pending_confirmation");
  await rm(file, { recursive: true });
  await rename(`${file}.backup`, file);
  assert.equal(await store.invalidateProvider("local.agentid.cn", "permission_denied", "Owner 已改变"), 1);
  const restarted = await AbilityOperationStore.open(file, { now: () => now });
  assert.deepEqual((await restarted.get(entry.key))?.result?.error, { code: "permission_denied", message: "Owner 已改变" });
}));

test("旧账本 expired 失败码在读取时兼容迁移为 message_expired", () => temporary(async (file) => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const { entry } = await store.draft(input());
  await store.reject(entry.key, entry.confirmationFingerprint);
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  snapshot.entries[0].result.error = { code: "expired", message: "调用确认已过期" };
  await writeFile(file, JSON.stringify(snapshot));
  const restarted = await AbilityOperationStore.open(file, { now: () => now });
  assert.equal(((await restarted.get(entry.key))?.result?.error as Record<string, unknown>).code, "message_expired");
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.equal(persisted.entries[0].result.error.code, "message_expired");
}));

test("旧账本迁移保留原确认截止时间，不延长历史待确认请求", () => temporary(async (file) => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const { entry } = await store.draft(input());
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  delete snapshot.entries[0].confirmationExpiresAt;
  snapshot.entries[0].confirmationFingerprint = createHash("sha256").update(JSON.stringify({
    expiresAt: entry.expiresAt,
    fingerprint: entry.fingerprint,
    key: entry.key,
  })).digest("hex");
  await writeFile(file, JSON.stringify(snapshot));
  clock = entry.expiresAt;
  const migrated = await AbilityOperationStore.open(file, { now: () => clock });
  assert.equal((await migrated.pending()).length, 0);
  assert.equal((await migrated.get(entry.key))?.confirmationExpiresAt, entry.expiresAt);
  assert.equal(((await migrated.get(entry.key))?.result?.error as Record<string, unknown>).code, "confirmation_expired");
}));

test("已单次批准完成的操作可补存永久授权且不会重跑，重载后沿用", () => temporary(async file => {
  let clock = now;
  const request = input({ executionTarget: { pluginId: "workbuddy", pluginVersion: "1", ownerAid: "owner.agentid.cn" } });
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const { entry } = await store.draft(request);
  assert.equal((await store.approve(entry.key, entry.confirmationFingerprint)).started, true);
  await store.finish(entry.key, "succeeded", { ok: true });
  clock += 60_000;
  const saved = await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: null });
  assert.equal(saved.started, false);
  assert.equal(saved.entry.state, "succeeded");
  assert.equal(saved.grant?.expiresAt, null);
  assert.equal((await (await AbilityOperationStore.open(file, { now: () => clock })).activeGrant(request))?.id, saved.grant?.id);
  await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: null });
  assert.equal((await store.listGrants()).length, 1);
  await store.revokeGrant(request.providerAid, saved.grant!.id);
  await assert.rejects(store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: null }), /grant_unavailable/);
  assert.equal(await store.activeGrant(request), undefined);
}));

test("已完成操作超过审批窗口不能补存授权且不能伪报成功", () => temporary(async file => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const { entry } = await store.draft(input({ executionTarget: { pluginId: "workbuddy", pluginVersion: "1", ownerAid: "owner.agentid.cn" } }));
  await store.approve(entry.key, entry.confirmationFingerprint);
  await store.finish(entry.key, "succeeded", { ok: true });
  clock = entry.confirmationExpiresAt;
  await assert.rejects(store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: null }), /confirmation_expired/);
  assert.equal((await store.listGrants()).length, 0);
}));


test("已完成操作的12小时授权过期后不能用旧批准续期，失败操作不补授权", () => temporary(async file => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const request = input({ executionTarget: { pluginId: "workbuddy", pluginVersion: "1", ownerAid: "owner.agentid.cn" } });
  const { entry } = await store.draft(request);
  await store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: 43_200_000 });
  await store.finish(entry.key, "succeeded", { ok: true });
  clock = entry.confirmationExpiresAt;
  await assert.rejects(store.approve(entry.key, entry.confirmationFingerprint, { grantDurationMs: null }), /confirmation_expired/);
  assert.equal(await store.activeGrant(request), undefined);
  assert.equal((await store.listGrants()).length, 1);
  const denied = await store.draft({ ...request, operationId: "已拒绝", expiresAt: clock + 60_000 });
  await store.reject(denied.entry.key, denied.entry.confirmationFingerprint);
  await assert.rejects(store.approve(denied.entry.key, denied.entry.confirmationFingerprint, { grantDurationMs: null }), /grant_unavailable/);
  assert.equal((await store.listGrants()).length, 1);
}));


test("撤销旧授权后新申请可单次批准再补授权，不能复活旧申请", () => temporary(async file => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const request = input({ executionTarget: { pluginId: "workbuddy", pluginVersion: "1", ownerAid: "owner.agentid.cn" } });
  const old = (await store.draft(request)).entry;
  const approved = await store.approve(old.key, old.confirmationFingerprint, { grantDurationMs: null });
  await store.finish(old.key, "succeeded", { ok: true });
  await store.revokeGrant(request.providerAid, approved.grant!.id);
  await assert.rejects(store.approve(old.key, old.confirmationFingerprint, { grantDurationMs: null }), /grant_unavailable/);
  const latest = (await store.draft({ ...request, operationId: "撤销后的新申请" })).entry;
  await store.approve(latest.key, latest.confirmationFingerprint);
  await store.finish(latest.key, "succeeded", { ok: true });
  const saved = await store.approve(latest.key, latest.confirmationFingerprint, { grantDurationMs: null });
  assert.equal(saved.started, false);
  assert.equal(saved.grant?.operationKey, latest.key);
  assert.equal((await store.listGrants()).length, 2);
  await store.revokeGrant(request.providerAid, saved.grant!.id);
  const reloaded = await AbilityOperationStore.open(file, { now: () => now });
  await assert.rejects(reloaded.approve(latest.key, latest.confirmationFingerprint, { grantDurationMs: null }), /grant_unavailable/);
}));


test("协作链参与操作指纹、保存重载和过期历史读取，旧记录保持原始指纹", () => temporary(async file => {
  let clock = now;
  const store = await AbilityOperationStore.open(file, { now: () => clock });
  const legacy = await store.draft(input());
  assert.equal(Object.hasOwn(legacy.entry, "collaboration"), false);
  const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value);
  const oldHash = createHash("sha256").update(canonical({ providerAid: legacy.entry.providerAid, authenticatedCaller: legacy.entry.authenticatedCaller, operationId: legacy.entry.operationId,
    path: legacy.entry.path, definitionId: legacy.entry.definitionId, params: legacy.entry.params, effects: legacy.entry.effects, executionTarget: legacy.entry.executionTarget, async: false })).digest("hex");
  assert.equal(legacy.entry.fingerprint, oldHash);
  const collaboration = { version: 1, rootRequestId: "root-1", parentRequestId: "parent-1", ancestors: ["peer.agentid.cn"], deadlineAt: now + 1000, maxDepth: 3 };
  const request = input({ operationId: "chain-1", collaboration });
  const { entry } = await store.draft(request);
  await assert.rejects(store.draft(input({ ...request, collaboration: { ...collaboration, parentRequestId: "other-parent" } })), /idempotency_conflict/);
  await store.approve(entry.key, entry.confirmationFingerprint);
  await store.finish(entry.key, "succeeded", { ok: true });
  clock += 2000;
  const reopened = await AbilityOperationStore.open(file, { now: () => clock });
  assert.deepEqual((await reopened.get(entry.key) as any).collaboration, collaboration);
  assert.equal((await reopened.get(legacy.entry.key))?.fingerprint, oldHash);
  await assert.rejects(reopened.draft(input({ operationId: "invalid-chain", collaboration: { ...collaboration, ancestors: ["other.agentid.cn"] } })), { code: "COLLABORATION_CHAIN_INVALID" });
}));


test("新协作操作的最晚启动不超过整链期限，已过期新操作不能申请", () => temporary(async file => {
  const store = await AbilityOperationStore.open(file, { now: () => now });
  const collaboration = { version: 1, rootRequestId: "root", parentRequestId: "parent", ancestors: ["peer.agentid.cn"], deadlineAt: now + 1000, maxDepth: 3 };
  const { entry } = await store.draft(input({ collaboration }));
  assert.equal(entry.expiresAt, collaboration.deadlineAt);
  await assert.rejects(store.draft(input({ operationId: "expired-new", collaboration: { ...collaboration, deadlineAt: now - 1 } })), { code: "COLLABORATION_EXPIRED" });
}));

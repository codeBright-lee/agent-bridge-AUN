import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FriendManagementGrants, type FriendManagementSnapshot } from "../src-ts/plugins/aun/friend-management-grants";
import type { FriendBinding } from "../src-ts/plugins/aun/friends";

const binding: FriendBinding = { aid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", pluginId: "manager",
  relationVersion: 2, association: '["manager","2026-12-31"]', canApprove: true };
const peer = "peer.agentid.cn", other = "other.agentid.cn", guard = async () => {};

async function fixture(peers: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "aun-management-grants-")), path = join(root, "friend-management-grants.json");
  let revision = 0, generation = 0, beforePatch: (() => Promise<void>) | undefined, afterPatch: (() => Promise<void>) | undefined;
  const snapshot: FriendManagementSnapshot = { ownerAid: binding.ownerAid, association: binding.association,
    revision: "0", allowedPeers: [...peers], allowedAgents: ["codex"], ready: true };
  const writes: string[][] = [];
  const port = {
    snapshot: async () => structuredClone(snapshot),
    generation: () => generation,
    patch: async (_binding: FriendBinding, expectedRevision: string, values: string[], check: () => Promise<void>) => {
      await check();
      if (beforePatch) await beforePatch();
      assert.equal(expectedRevision, snapshot.revision);
      writes.push([...values]); snapshot.allowedPeers = [...values]; snapshot.revision = String(++revision);
      if (afterPatch) await afterPatch();
      return structuredClone(snapshot);
    },
  };
  const store = new FriendManagementGrants(root, port); await store.load();
  return { root, path, store, port, snapshot, writes,
    setGeneration(value: number) { generation = value; },
    beforePatch(value?: () => Promise<void>) { beforePatch = value; },
    afterPatch(value?: () => Promise<void>) { afterPatch = value; },
    read: async () => JSON.parse(await readFile(path, "utf8")),
    reopen: async () => { const next = new FriendManagementGrants(root, port); await next.load(); return next; },
    close: () => rm(root, { recursive: true, force: true }),
  };
}

test("AUN 管理来源：先保存好友意图再写配置，删除只撤当前好友来源且重启不恢复", async () => {
  const f = await fixture([other]);
  try {
    f.beforePatch(async () => {
      const record = (await f.read()).records.find((value: any) => value.peer === peer);
      assert.equal(record.grants[0].source, "friend"); assert.equal(record.grants[0].phase, "intent");
    });
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    assert.equal(await f.store.allows(binding, peer), true);
    assert.equal((await stat(f.path)).mode & 0o777, 0o600);
    f.beforePatch(); f.setGeneration(1);
    assert.deepEqual(await f.store.revoke(binding, peer, 0, guard), { managementState: "revoked" });
    assert.deepEqual(f.snapshot.allowedPeers, [other]);
    const reopened = await f.reopen(); await reopened.recover(binding, guard);
    assert.equal(await reopened.allows(binding, peer), false);
    await assert.rejects(reopened.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
    assert.deepEqual(f.snapshot.allowedPeers, [other]);
  } finally { await f.close(); }
});

test("AUN 管理来源：正式绑定和手工来源独立保留，精确失效后才清除管理名单", async () => {
  const f = await fixture();
  try {
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    await f.store.recordSource(binding, peer, "binding", "binding-1", guard);
    await f.store.recordSource(binding, peer, "manual", "config-1", guard);
    f.setGeneration(1);
    assert.equal((await f.store.revoke(binding, peer, 0, guard)).managementState, "retained");
    assert.deepEqual(f.snapshot.allowedPeers, [peer]); assert.equal(await f.store.allows(binding, peer), true);
    assert.equal((await f.store.invalidate(binding, peer, "binding", "binding-1", guard)).managementState, "retained");
    assert.equal((await f.store.invalidate(binding, peer, "manual", "config-1", guard)).managementState, "revoked");
    assert.deepEqual(f.snapshot.allowedPeers, []);
  } finally { await f.close(); }
});

test("AUN 管理来源：已有白名单只能接管为历史未知来源，不猜好友历史且不假完成撤权", async () => {
  const f = await fixture([peer]);
  try {
    await assert.rejects(f.store.revoke(binding, peer, 0, guard), { code: "CONTACT_MANAGEMENT_SOURCE_UNKNOWN" });
    assert.deepEqual(f.snapshot.allowedPeers, [peer]); assert.deepEqual(f.writes, []);
    const record = (await f.read()).records.find((value: any) => value.peer === peer);
    assert.equal(record.grants[0].source, "legacy"); assert.equal(record.grants[0].sourceId, "existing");
    await f.store.recordSource(binding, peer, "manual", "confirmed-manual", guard);
    assert.equal((await f.store.revoke(binding, peer, 0, guard)).managementState, "retained");
  } finally { await f.close(); }
});

test("AUN 管理来源：配置提交后回执丢失保留好友来源，重启恢复不会误记为历史未知", async () => {
  const f = await fixture();
  try {
    f.afterPatch(async () => { throw new Error("回执丢失"); });
    await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), /回执丢失/);
    assert.deepEqual(f.snapshot.allowedPeers, [peer]); assert.equal(await f.store.allows(binding, peer), false);
    f.afterPatch(); const reopened = await f.reopen(); await reopened.recover(binding, guard);
    assert.equal(await reopened.allows(binding, peer), true);
    f.setGeneration(1); assert.equal((await reopened.revoke(binding, peer, 0, guard)).managementState, "revoked");
    assert.deepEqual(f.snapshot.allowedPeers, []);
  } finally { await f.close(); }
});

test("AUN 管理来源：撤权回执丢失按原意图恢复，残留名单不放行且不重复添加", async () => {
  const f = await fixture();
  try {
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    f.setGeneration(1); f.beforePatch(async () => { throw new Error("连接暂不可用"); });
    await assert.rejects(f.store.revoke(binding, peer, 0, guard), /连接暂不可用/);
    assert.equal(await f.store.allows(binding, peer), false);
    f.beforePatch(); const reopened = await f.reopen(); await reopened.recover(binding, guard);
    assert.deepEqual(f.snapshot.allowedPeers, []);
    assert.equal((await reopened.revoke(binding, peer, 0, guard)).managementState, "revoked");
  } finally { await f.close(); }
});

test("AUN 管理来源：写后代次失配回滚独占授权，旧任务不能在新代次重新授权", async () => {
  const f = await fixture([other]);
  try {
    f.afterPatch(async () => { f.setGeneration(1); });
    await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
    assert.deepEqual(f.snapshot.allowedPeers, [other]);
    f.afterPatch(); const reopened = await f.reopen(); await reopened.recover(binding, guard);
    assert.deepEqual(f.snapshot.allowedPeers, [other]);
    await reopened.grant(binding, peer, guard, { sourceId: "invite-2", contactGeneration: 1 });
    assert.equal((await reopened.revoke(binding, peer, 0, guard)).managementState, "retained");
    assert.equal(await reopened.allows(binding, peer), true);
  } finally { await f.close(); }
});

test("AUN 管理来源：写后代次失配回滚时保留后来独立授权与其他联系人", async () => {
  const f = await fixture([other]);
  try {
    f.afterPatch(async () => {
      f.afterPatch();
      await f.store.recordSource(binding, peer, "manual", "config-later", guard);
      f.setGeneration(1);
    });
    await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
    assert.deepEqual(f.snapshot.allowedPeers, [other, peer]);
    assert.equal(await f.store.allows(binding, peer), true);
    assert.equal((await f.store.revoke(binding, peer, 0, guard)).managementState, "retained");
  } finally { await f.close(); }
});

test("AUN 管理来源：写后桌面范围变化立即终止独占好友来源并回滚名单", async () => {
  const f = await fixture([other]);
  try {
    f.afterPatch(async () => { f.afterPatch(); f.snapshot.allowedAgents = ["claudecode"]; });
    await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
    assert.deepEqual(f.snapshot.allowedPeers, [other]);
    const reopened = await f.reopen(); await reopened.recover(binding, guard);
    assert.equal(await reopened.allows(binding, peer), false);
  } finally { await f.close(); }
});

test("AUN 管理来源：manager 未就绪、回读名单失配与 guard 失败均不确认完成", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.store.grant(binding, peer, async () => { throw new Error("权限已失效"); },
      { sourceId: "invite-1", contactGeneration: 0 }), /权限已失效/);
    assert.deepEqual(f.writes, []);
    f.afterPatch(async () => { f.snapshot.ready = false; });
    await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), { code: "CONTACT_MANAGEMENT_UNCONFIRMED" });
    assert.equal(await f.store.allows(binding, peer), false);
    f.afterPatch(); f.snapshot.ready = true; await f.store.recover(binding, guard);
    assert.equal(await f.store.allows(binding, peer), true);
    f.setGeneration(1); f.afterPatch(async () => { f.snapshot.allowedPeers.push(peer); });
    await assert.rejects(f.store.revoke(binding, peer, 0, guard), { code: "CONTACT_MANAGEMENT_UNCONFIRMED" });
    assert.equal(await f.store.allows(binding, peer), false);
  } finally { await f.close(); }
});

test("AUN 管理来源：非 manager 不写账本，Owner 和关联变化拒绝旧范围", async () => {
  const f = await fixture();
  try {
    const desktop = { ...binding, pluginId: "codex" };
    await f.store.grant(desktop, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    assert.deepEqual(await f.store.revoke(desktop, peer, 0, guard), { managementState: "not_applicable" });
    await assert.rejects(readFile(f.path), { code: "ENOENT" });
    for (const field of ["ownerAid", "association"] as const) {
      const original = f.snapshot[field]; f.snapshot[field] = field === "ownerAid" ? other : "changed";
      await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
      f.snapshot[field] = original;
    }
    assert.deepEqual(f.writes, []);
  } finally { await f.close(); }
});

test("AUN 管理来源：账本严格校验字段、阶段、重复来源与损坏 JSON", async () => {
  const f = await fixture();
  try {
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    const original = await f.read();
    const invalid = [
      { ...original, unexpected: true },
      { ...original, records: [...original.records, original.records[0]] },
      { ...original, records: [{ ...original.records[0], peer: "非法身份" }] },
      { ...original, records: [{ ...original.records[0], grants: [{ ...original.records[0].grants[0], contactGeneration: -1 }] }] },
      { ...original, records: [{ ...original.records[0], grants: [{ ...original.records[0].grants[0], phase: "unknown" }] }] },
      { ...original, records: [{ ...original.records[0], grants: [original.records[0].grants[0], original.records[0].grants[0]] }] },
    ];
    for (const value of invalid) {
      await writeFile(f.path, JSON.stringify(value));
      await assert.rejects(f.reopen(), { code: "CONTACT_MANAGEMENT_STORE_INVALID" });
    }
    await writeFile(f.path, "{"); await assert.rejects(f.reopen(), { code: "CONTACT_MANAGEMENT_STORE_INVALID" });
  } finally { await f.close(); }
});

test("AUN 管理来源：手工整批设置先持久来源，唯一调用真实保存并透传原结果", async () => {
  const f = await fixture([other]);
  try {
    const saved = { action: "hot", restartRequired: false }, revision = f.snapshot.revision;
    let calls = 0;
    const result = await f.store.updateManual(binding, revision, [other, peer], guard, async () => {
      calls++;
      const state = await f.read();
      assert.equal(state.manualOperations[0].phase, "intent");
      for (const who of [other, peer]) assert.equal(state.records.find((value: any) => value.peer === who)
        .grants.find((value: any) => value.source === "manual").phase, "intent");
      await f.port.patch(binding, revision, [other, peer], guard);
      return saved;
    });
    assert.equal(result, saved); assert.equal(calls, 1); assert.equal(f.writes.length, 1);
    assert.equal(await f.store.allows(binding, peer), true);
    f.setGeneration(1); assert.equal((await f.store.revoke(binding, peer, 0, guard)).managementState, "retained");
  } finally { await f.close(); }
});

test("AUN 管理来源：手工移除明确撤掉好友和历史来源，正式绑定则整批冲突且不保存", async () => {
  const f = await fixture([other]);
  try {
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    await f.store.recordSource(binding, peer, "binding", "bound-1", guard);
    let calls = 0;
    await assert.rejects(f.store.updateManual(binding, f.snapshot.revision, [], guard, async () => { calls++; }), { code: "CONTACT_MANAGEMENT_BOUND_SOURCE" });
    assert.equal(calls, 0); assert.deepEqual(f.snapshot.allowedPeers, [other, peer]);
    await f.store.invalidate(binding, peer, "binding", "bound-1", guard);
    const revision = f.snapshot.revision;
    await f.store.updateManual(binding, revision, [], guard, () => f.port.patch(binding, revision, [], guard));
    assert.deepEqual(f.snapshot.allowedPeers, []); assert.equal(await f.store.allows(binding, peer), false);
    await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
    const reopened = await f.reopen(); await reopened.recover(binding, guard);
    assert.deepEqual(f.snapshot.allowedPeers, []);
  } finally { await f.close(); }
});

test("AUN 管理来源：手工真实保存后丢回执可恢复，写前失败不由恢复代替整次配置", async () => {
  const f = await fixture();
  try {
    const revision = f.snapshot.revision;
    await assert.rejects(f.store.updateManual(binding, revision, [peer], guard, async () => {
      await f.port.patch(binding, revision, [peer], guard); throw new Error("结果未返回");
    }), /结果未返回/);
    const reopened = await f.reopen(); await reopened.recover(binding, guard);
    assert.equal(await reopened.allows(binding, peer), true); assert.equal(f.writes.length, 1);
    const nextRevision = f.snapshot.revision;
    await assert.rejects(reopened.updateManual(binding, nextRevision, [peer, other], guard, async () => { throw new Error("其它配置字段无效"); }), /其它配置字段无效/);
    const again = await f.reopen(); await again.recover(binding, guard);
    assert.deepEqual(f.snapshot.allowedPeers, [peer]); assert.equal(f.writes.length, 1);
    assert.equal(await again.allows(binding, peer), true); assert.equal(await again.allows(binding, other), false);
  } finally { await f.close(); }
});

test("AUN 管理来源：手工保存版本冲突或外部名单变化不覆盖也不宣称完成", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    await assert.rejects(f.store.updateManual(binding, "stale", [peer], guard, async () => { calls++; }), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
    assert.equal(calls, 0);
    await assert.rejects(f.store.updateManual(binding, f.snapshot.revision, [peer], guard, async () => {
      f.snapshot.revision = "outside"; f.snapshot.allowedPeers = [other]; throw new Error("外部配置已变化");
    }), /外部配置已变化/);
    const reopened = await f.reopen();
    await assert.rejects(reopened.recover(binding, guard), { code: "CONTACT_MANAGEMENT_INVALIDATED" });
    assert.deepEqual(f.snapshot.allowedPeers, [other]); assert.deepEqual(f.writes, []);
    assert.equal(await reopened.allows(binding, peer), false);
    await reopened.updateManual(binding, "outside", [other], guard, () => f.port.patch(binding, "outside", [other], guard));
    const final = await f.reopen(); await final.recover(binding, guard);
    assert.deepEqual(f.snapshot.allowedPeers, [other]); assert.equal(await final.allows(binding, peer), false);
    assert.equal(await final.allows(binding, other), true);
  } finally { await f.close(); }
});

test("AUN 管理来源：首次意图写入失败不留内存假意图，重试 PATCH 前必须已有磁盘来源", async () => {
  const f = await fixture();
  try {
    await mkdir(f.path);
    await assert.rejects(f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 }));
    assert.deepEqual(f.writes, []);
    await rm(f.path, { recursive: true });
    f.beforePatch(async () => {
      const record = (await f.read()).records.find((value: any) => value.peer === peer);
      assert.equal(record.grants[0].phase, "intent"); assert.equal(record.grants[0].sourceId, "invite-1");
    });
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    assert.equal(f.writes.length, 1); assert.equal(await f.store.allows(binding, peer), true);
  } finally { await f.close(); }
});

test("AUN 管理来源：撤权意图写失败恢复内存，重试先可靠保存 fence 再清名单", async () => {
  const f = await fixture();
  try {
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    const previous = await f.read(); await rename(f.path, `${f.path}.saved`); await mkdir(f.path);
    f.setGeneration(1);
    await assert.rejects(f.store.revoke(binding, peer, 0, guard));
    assert.deepEqual(f.snapshot.allowedPeers, [peer]); assert.equal(f.writes.length, 1);
    await rm(f.path, { recursive: true }); await rename(`${f.path}.saved`, f.path);
    await f.store.recover(binding, guard);
    assert.deepEqual(await f.read(), previous);
    f.beforePatch(async () => {
      const record = (await f.read()).records.find((value: any) => value.peer === peer);
      assert.equal(record.revokedThrough, 0); assert.equal(record.operation.phase, "intent"); assert.equal(record.grants[0].phase, "revoking");
    });
    assert.equal((await f.store.revoke(binding, peer, 0, guard)).managementState, "revoked");
    assert.deepEqual(f.snapshot.allowedPeers, []);
  } finally { await f.close(); }
});

test("AUN 管理来源：同名单手工配置写前失败不能在恢复时补记独立授权", async () => {
  const f = await fixture();
  try {
    await f.store.grant(binding, peer, guard, { sourceId: "invite-1", contactGeneration: 0 });
    await assert.rejects(f.store.updateManual(binding, f.snapshot.revision, [peer], guard, async () => { throw new Error("其它字段无效"); }), /其它字段无效/);
    const reopened = await f.reopen(); await reopened.recover(binding, guard);
    const record = (await f.read()).records.find((value: any) => value.peer === peer);
    assert.equal(record.grants.some((value: any) => value.source === "manual"), false);
    f.setGeneration(1); assert.equal((await reopened.revoke(binding, peer, 0, guard)).managementState, "revoked");
  } finally { await f.close(); }
});

test("AUN 管理来源：手工事务拒绝悬空来源引用，整批意图写失败不执行真实保存", async () => {
  const f = await fixture();
  try {
    let calls = 0; await mkdir(f.path);
    await assert.rejects(f.store.updateManual(binding, f.snapshot.revision, [peer], guard, async () => { calls++; }));
    assert.equal(calls, 0); await rm(f.path, { recursive: true });
    await assert.rejects(f.store.updateManual(binding, f.snapshot.revision, [peer], guard, async () => { throw new Error("暂缓保存"); }), /暂缓保存/);
    const saved = await f.read(); saved.records = [];
    await writeFile(f.path, JSON.stringify(saved));
    await assert.rejects(f.reopen(), { code: "CONTACT_MANAGEMENT_STORE_INVALID" });
  } finally { await f.close(); }
});

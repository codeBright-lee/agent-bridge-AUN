import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BridgeBindingStore, bridgeSkillName, BRIDGE_SKILL_TEMPLATE_VERSION } from "../src-ts/plugins/aun/bridge-binding";

const start = Date.parse("2026-11-16T08:00:00Z");
const callerAid = "steward.agentid.cn";
const identity = { bridgeAid: "bridge.agentid.cn", ownerAid: "owner.agentid.cn", association: "2026-11-16", bridgeAlias: "工作桥", allowedAgents: [] as string[], expectedCallerAid: callerAid };
const approval = { ...identity, addedPeer: true, addedContact: true };

async function temporary(run: (file: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "aun-bridge-binding-"));
  try { await run(join(directory, "bridge-bindings.json")); } finally { await rm(directory, { recursive: true, force: true }); }
}

async function requested(store: BridgeBindingStore, input = identity) {
  const created = await store.create(input);
  const request = { bridgeAid: input.bridgeAid, callerAid, invitationId: created.invitation.invitationId, token: created.invitation.token };
  return { ...created, request, pending: await store.request(request) };
}

test("邀请只持久保存摘要，返回副本且每座桥只允许一个未完成邀请", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const first = await store.create(identity);
  const raw = await readFile(file, "utf8");
  const saved = JSON.parse(raw).records[0];
  assert.match(first.invitation.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(saved.tokenHash, createHash("sha256").update(first.invitation.token).digest("hex"));
  assert.equal(raw.includes(first.invitation.token), false);
  assert.equal("tokenHash" in first.record, false);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  first.record.bridgeAlias = "被调用者修改";
  assert.equal((await store.list())[0].bridgeAlias, "工作桥");
  await assert.rejects(store.create(identity), { code: "BINDING_PENDING_EXISTS" });
  await store.create({ ...identity, bridgeAid: "second.agentid.cn" });
  await store.reject(first.invitation.invitationId);
  assert.equal((await store.create(identity)).record.state, "created");
}));

test("首次有效申请锁定来源，重复申请沿用业务编号，不同来源统一拒绝", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  assert.equal(created.pending.state, "pending");
  assert.ok(created.pending.bindingRequestId);
  assert.deepEqual(await store.request(created.request), created.pending);
  await assert.rejects(store.request({ ...created.request, callerAid: "other.agentid.cn" }), { code: "BINDING_DENIED" });
  await assert.rejects(store.request({ ...created.request, token: "普通无效凭据" }), { code: "BINDING_DENIED" });
  assert.equal((await store.list())[0].callerAid, callerAid);
}));

test("邀请限定目标管家，其他普通来源不消耗邀请且重启保留预期身份", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await store.create(identity);
  const request = { bridgeAid: identity.bridgeAid, invitationId: created.invitation.invitationId, token: created.invitation.token };
  assert.equal(created.record.expectedCallerAid, callerAid);
  assert.equal(created.record.callerAid, undefined);
  assert.equal(created.invitation.expectedCallerAid, callerAid);
  assert.equal(created.command, `/bridge bind ${request.invitationId} ${request.token} ${callerAid}`);
  assert.ok(created.temporarySkill.includes(`预期上级管家 AID：${callerAid}`));
  assert.ok(created.temporarySkill.includes(created.command));
  assert.ok(created.temporarySkill.includes("不一致时停止"));
  await assert.rejects(store.request({ ...request, callerAid: "other.agentid.cn" }), { code: "BINDING_DENIED" });
  assert.deepEqual(await store.get(created.invitation.invitationId), created.record);
  const reopened = await BridgeBindingStore.open(file, { now: () => start });
  assert.equal((await reopened.get(request.invitationId))?.expectedCallerAid, callerAid);
  const pending = await reopened.request({ ...request, callerAid });
  assert.equal(pending.state, "pending");
  assert.equal(pending.callerAid, callerAid);
  assert.equal(pending.expectedCallerAid, callerAid);
}));

test("新建邀请必须给出合法管家 AID，无效输入不写账本", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  for (const expectedCallerAid of [undefined, "", "不是身份", "Upper.agentid.cn", "a..agentid.cn"]) {
    await assert.rejects(store.create({ ...identity, expectedCallerAid } as any), { code: "BINDING_INVALID" });
  }
  assert.deepEqual(await store.list(), []);
  await assert.rejects(readFile(file), { code: "ENOENT" });
}));

test("绑定引导可直接作为文本执行，原生技能登记区分合法命令与权限绕过", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  const bound = await store.approve(created.pending.invitationId, approval, async () => {});
  const skill = await store.skill(bound.bindingId!);
  for (const material of [created.temporarySkill, skill.files["SKILL.md"]]) {
    for (const phrase of ["原生持久技能接口", "仅当前 Agent", "读回", "不重新绑定"]) assert.ok(material.includes(phrase), phrase);
    assert.doesNotMatch(material, /EvolCore|\bec skill\b|personal\/skills|daemonowner/);
    assert.doesNotMatch(material, /不通过 shell 或平台 CLI 安装/);
  }
  assert.match(created.temporarySkill, /普通文本/);
  assert.match(created.temporarySkill, /无需.*安装.*引导/);
  assert.ok(created.temporarySkill.includes(created.command));
}));

test("预授权只保存显式可信标记，旧邀请不补标记，临时引导不要求第二次批准", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const legacy = await store.create(identity);
  assert.equal(legacy.record.preauthorized, undefined);
  await store.reject(legacy.invitation.invitationId);
  const created = await store.create({ ...identity, preauthorized: true });
  assert.equal(created.record.preauthorized, true);
  const reopened = await BridgeBindingStore.open(file, { now: () => start });
  assert.equal((await reopened.get(created.invitation.invitationId))?.preauthorized, true);
  assert.equal((await reopened.get(legacy.invitation.invitationId))?.preauthorized, undefined);
  for (const phrase of ["无需人工允许", "confirm", "定时轮询", "本地登记未完成"]) assert.ok(created.temporarySkill.includes(phrase), phrase);
  assert.equal(created.temporarySkill.includes("等待本机用户确认"), false);
}));

test("新预授权邀请有效24小时而旧邀请仍按原期限过期", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const legacy = await store.create(identity);
  const automatic = await store.create({ ...identity, bridgeAid: "second.agentid.cn", preauthorized: true });
  assert.equal(legacy.invitation.expiresAt, clock + 600_000);
  assert.equal(automatic.invitation.expiresAt, clock + 24 * 60 * 60_000);
  clock += 11 * 60_000;
  assert.equal((await store.get(automatic.invitation.invitationId))?.state, "created");
  assert.equal((await store.get(legacy.invitation.invitationId))?.state, "expired");
  await assert.rejects(store.request({ bridgeAid: identity.bridgeAid, callerAid, invitationId: legacy.invitation.invitationId, token: legacy.invitation.token }), { code: "BINDING_DENIED" });
  const requested = await store.request({ bridgeAid: automatic.invitation.bridgeAid, callerAid, invitationId: automatic.invitation.invitationId, token: automatic.invitation.token });
  assert.equal(requested.confirmationExpiresAt, clock + 24 * 60 * 60_000);
}));

test("旧邀请与已绑定账本缺少预期身份仍可读取，不改写别名或重做授权", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await store.create(identity);
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  delete snapshot.records[0].expectedCallerAid;
  const legacy = JSON.stringify(snapshot);
  await writeFile(file, legacy);
  const reopened = await BridgeBindingStore.open(file, { now: () => start });
  assert.equal(await readFile(file, "utf8"), legacy);
  const request = { bridgeAid: identity.bridgeAid, callerAid: "legacy.agentid.cn", invitationId: created.invitation.invitationId, token: created.invitation.token };
  const pending = await reopened.request(request);
  assert.equal(pending.expectedCallerAid, undefined);
  assert.equal(pending.bridgeAlias, "工作桥");
  const bound = await reopened.approve(pending.invitationId, approval, async () => {});
  const saved = await readFile(file, "utf8");
  const boundStore = await BridgeBindingStore.open(file, { now: () => start });
  assert.deepEqual(await boundStore.get(bound.bindingId!), bound);
  assert.equal(await readFile(file, "utf8"), saved);
  assert.deepEqual(await boundStore.gate({ ...identity, callerAid: request.callerAid, peerAllowed: true, contactAllowed: true }), { allowed: true, managed: true });
}));

test("申请和本机确认分别拥有十分钟期限，重启不续期", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const created = await store.create(identity);
  clock += 9 * 60_000;
  const pending = await store.request({ bridgeAid: identity.bridgeAid, callerAid, invitationId: created.invitation.invitationId, token: created.invitation.token });
  assert.equal(pending.confirmationExpiresAt, clock + 600_000);
  clock += 120_000;
  const reopened = await BridgeBindingStore.open(file, { now: () => clock });
  assert.equal((await reopened.list())[0].state, "pending");
  assert.equal((await reopened.list())[0].confirmationExpiresAt, pending.confirmationExpiresAt);
  clock = pending.confirmationExpiresAt!;
  await assert.rejects(reopened.approve(created.invitation.invitationId, approval, async () => {}), { code: "BINDING_STATE_INVALID" });
  assert.equal((await reopened.list())[0].state, "expired");
  const next = await reopened.create(identity);
  clock = next.invitation.expiresAt;
  await assert.rejects(reopened.request({ bridgeAid: identity.bridgeAid, callerAid, invitationId: next.invitation.invitationId, token: next.invitation.token }), { code: "BINDING_DENIED" });
}));

test("批准先保存 applying 和授权来源，回读成功后才 bound，重复批准不重复写外部策略", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const created = await requested(store);
  let writes = 0;
  const apply = async () => {
    writes++;
    const entry = JSON.parse(await readFile(file, "utf8")).records[0];
    assert.equal(entry.state, "applying");
    assert.equal(entry.addedPeer, true);
    assert.equal(entry.addedContact, true);
    clock += 1_200_000;
  };
  const [first, repeated] = await Promise.all([
    store.approve(created.pending.invitationId, approval, apply), store.approve(created.pending.invitationId, approval, apply),
  ]);
  assert.equal(writes, 1);
  assert.equal(first.state, "bound");
  assert.equal(first.callerSetupStatus, "not_reported");
  assert.equal(repeated.bindingId, first.bindingId);
  assert.equal((await store.request(created.request)).bindingId, first.bindingId);
}));

test("批准失败只允许本机重试，重试保留第一次新增项，重启中断显示未完成", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  let interrupted = "";
  await assert.rejects(store.approve(created.pending.invitationId, approval, async () => {
    interrupted = await readFile(file, "utf8");
    throw new Error("保存未完成");
  }), { code: "BINDING_APPLY_FAILED" });
  assert.equal((await store.request(created.request)).state, "failed");
  assert.equal((await store.list())[0].addedPeer, true);
  await writeFile(file, interrupted);
  const restarted = await BridgeBindingStore.open(file, { now: () => start + 1 });
  assert.equal((await restarted.list())[0].state, "failed");
  const bound = await restarted.approve(created.pending.invitationId, { ...approval, addedPeer: false, addedContact: false }, async record => {
    assert.equal(record.addedPeer, true);
    assert.equal(record.addedContact, true);
  });
  assert.equal(bound.state, "bound");
}));

test("撤销先保存终态，清理失败可再清理且不能恢复授权", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  const bound = await store.approve(created.pending.invitationId, approval, async () => {});
  await assert.rejects(store.revoke(bound.bindingId!, async () => {
    assert.equal(JSON.parse(await readFile(file, "utf8")).records[0].state, "revoked");
    throw new Error("清理未完成");
  }), { code: "BINDING_CLEANUP_FAILED" });
  const status = await store.status({ bridgeAid: identity.bridgeAid, callerAid, id: bound.invitationId });
  assert.equal(status.bindingState, "revoked");
  assert.equal(status.bindingRequestId, created.pending.bindingRequestId);
  let cleanups = 0;
  await store.revoke(bound.bindingId!, async record => { cleanups++; assert.equal(record.addedPeer, true); });
  assert.equal(cleanups, 1);
  await assert.rejects(store.approve(bound.invitationId, approval, async () => {}), { code: "BINDING_STATE_INVALID" });
  await assert.rejects(store.skill(bound.bindingId!), { code: "BINDING_STATE_INVALID" });
}));

test("流程新增 Peer 在不同 Bridge 不能绕过，手工移除和身份变化永久失效", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  await store.approve(created.pending.invitationId, approval, async () => {});
  const gate = { ...identity, callerAid, peerAllowed: true, contactAllowed: true };
  assert.equal(await store.isManagedPeer(callerAid), true);
  assert.equal((await store.managedRecords(callerAid)).length, 1);
  assert.deepEqual(await store.gate(gate), { allowed: true, managed: true });
  assert.equal((await store.gate({ ...gate, bridgeAid: "other.agentid.cn" })).allowed, false);
  assert.equal((await store.gate({ ...gate, peerAllowed: false })).allowed, false);
  assert.equal((await store.list())[0].state, "invalidated");
  assert.equal((await store.gate(gate)).allowed, false);
  await store.invalidate(created.pending.invitationId, "Owner 已变更");
  assert.equal((await store.list())[0].state, "invalidated");
}));

test("多个 Bridge 的已绑定记录匹配当前接收身份，Owner 或关联变化只使对应记录失效", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  for (const bridgeAid of [identity.bridgeAid, "second.agentid.cn"]) {
    const created = await requested(store, { ...identity, bridgeAid });
    await store.approve(created.pending.invitationId, { ...approval, bridgeAid }, async () => {});
  }
  const gate = { ...identity, callerAid, peerAllowed: true, contactAllowed: true };
  assert.equal((await store.gate({ ...gate, ownerAid: "changed.agentid.cn" })).allowed, false);
  assert.equal((await store.gate({ ...gate, bridgeAid: "second.agentid.cn" })).allowed, true);
  assert.equal((await store.gate({ ...gate, bridgeAid: "second.agentid.cn", association: "另一关联" })).allowed, false);
}));

test("已有手工 Peer 保留独立来源，不被流程终态追加限制", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  const bound = await store.approve(created.pending.invitationId, { ...approval, addedPeer: false }, async () => {});
  assert.equal(bound.independentPeer, true);
  await store.revoke(bound.bindingId!, async () => {});
  assert.equal(await store.isManagedPeer(callerAid), false);
  assert.deepEqual(await store.gate({ ...identity, callerAid, peerAllowed: true, contactAllowed: true }), { allowed: true, managed: false });
}));

test("来源及全局无效申请独立限流，到期清理计数", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const invalid = { bridgeAid: identity.bridgeAid, callerAid, invitationId: "未知邀请", token: "普通无效凭据" };
  for (let n = 0; n < 5; n++) await assert.rejects(store.request(invalid), { code: "BINDING_DENIED" });
  await assert.rejects(store.request(invalid), { code: "BINDING_RATE_LIMITED" });
  for (let n = 0; n < 95; n++) await assert.rejects(store.request({ ...invalid, callerAid: `peer-${n}.agentid.cn` }), { code: "BINDING_DENIED" });
  await assert.rejects(store.request({ ...invalid, callerAid: "last.agentid.cn" }), { code: "BINDING_RATE_LIMITED" });
  clock += 600_000;
  await assert.rejects(store.request(invalid), { code: "BINDING_DENIED" });
}));

test("状态查询每个来源和绑定每分钟五次，未知或他人记录统一拒绝", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const created = await requested(store);
  const query = { bridgeAid: identity.bridgeAid, callerAid, id: created.pending.invitationId };
  for (let n = 0; n < 5; n++) assert.equal((await store.status(query)).state, "pending");
  await assert.rejects(store.status(query), { code: "BINDING_RATE_LIMITED" });
  for (let n = 0; n < 5; n++) await assert.rejects(store.status({ ...query, callerAid: "other.agentid.cn", id: `未知-${n}` }), { code: "BINDING_DENIED" });
  await assert.rejects(store.status({ ...query, callerAid: "other.agentid.cn" }), { code: "BINDING_RATE_LIMITED" });
  clock += 60_000;
  assert.equal((await store.status(query)).state, "pending");
}));

test("固定三文件技能按双身份稳定命名，无凭据且目录仅为空安装模板", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  const bound = await store.approve(created.pending.invitationId, approval, async () => {});
  const skill = await store.skill(bound.bindingId!);
  assert.equal(skill.name, bridgeSkillName(callerAid, identity.bridgeAid));
  assert.notEqual(skill.name, bridgeSkillName("other.agentid.cn", identity.bridgeAid));
  assert.ok(skill.name.length < 64);
  assert.equal(skill.templateVersion, BRIDGE_SKILL_TEMPLATE_VERSION);
  assert.deepEqual(Object.keys(skill.files).sort(), ["SKILL.md", "references/catalog.json", "references/connection.json"]);
  assert.equal(JSON.stringify(skill).includes(created.invitation.token), false);
  const connection = JSON.parse(skill.files["references/connection.json"]);
  assert.equal(connection.bridgeAlias, "工作桥");
  assert.equal(connection.transport, "aun.message");
  assert.equal(connection.messageTemplates.help, "/abhelp --json");
  assert.equal(connection.callerAid, callerAid);
  assert.deepEqual(JSON.parse(skill.files["references/catalog.json"]), { schemaVersion: 1, bridgeAid: identity.bridgeAid, observedAt: null, agents: [] });
  for (const phrase of ["/ablist --json", "安装时", "不自动写回", "完整会话历史", "状态不明", "定时轮询", "一次性委托", "--check-every none", "不创建跨话题复查 Trigger", "仅当前 Agent", "持久技能", "多座桥", "不重发", "未知能力", "revoked", "invalidated", "替换旧材料"]) assert.ok(skill.files["SKILL.md"].includes(phrase), phrase);
  assert.ok(created.temporarySkill.includes(created.invitation.token));
  assert.ok(created.temporarySkill.includes("不要放入长期技能库"));
}));

test("ready 仅记录匹配身份、技能名和版本的自报状态且保持幂等", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const created = await requested(store);
  const bound = await store.approve(created.pending.invitationId, approval, async () => {});
  const report = { bridgeAid: identity.bridgeAid, callerAid, id: bound.bindingId!, skillName: bridgeSkillName(callerAid, identity.bridgeAid), templateVersion: BRIDGE_SKILL_TEMPLATE_VERSION };
  await assert.rejects(store.ready({ ...report, callerAid: "other.agentid.cn" }), { code: "BINDING_DENIED" });
  await assert.rejects(store.ready({ ...report, skillName: "另一个技能" }), { code: "BINDING_DENIED" });
  const ready = await store.ready(report);
  clock++;
  assert.equal(ready.callerSetupStatus, "reported_ready");
  assert.equal((await store.ready(report)).callerReadyAt, ready.callerReadyAt);
  await store.revoke(bound.bindingId!, async () => {});
  await assert.rejects(store.ready(report), { code: "BINDING_STATE_INVALID" });
}));

test("损坏 JSON、schema、安全字段或重复编号均失败关闭且不覆盖原文件", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  await store.approve(created.pending.invitationId, approval, async () => {});
  const valid = JSON.parse(await readFile(file, "utf8"));
  const snapshots = ["不是 JSON", JSON.stringify({ ...valid, schemaVersion: 2 })];
  for (const patch of [{ tokenHash: "摘要无效" }, { expectedCallerAid: "不是身份" }, { expectedCallerAid: "other.agentid.cn" }, { preauthorized: false }, { preauthorized: "true" }, { addedPeer: "是" }, { ownerAid: "不是身份" }, { association: null }, { state: "bound", bindingId: undefined }, { confirmationExpiresAt: 1 }, { callerSetupStatus: "reported_ready" }]) {
    snapshots.push(JSON.stringify({ ...valid, records: [{ ...valid.records[0], ...patch }] }));
  }
  snapshots.push(JSON.stringify({ ...valid, records: [valid.records[0], valid.records[0]] }));
  for (const content of snapshots) {
    await writeFile(file, content);
    await assert.rejects(BridgeBindingStore.open(file), { code: "BINDING_STORE_CORRUPT" });
    assert.equal(await readFile(file, "utf8"), content);
  }
}));

test("保存失败不会调用授权回调，多实例并发只保存一个邀请", () => temporary(async file => {
  const first = await BridgeBindingStore.open(file, { now: () => start });
  const second = await BridgeBindingStore.open(file, { now: () => start });
  const results = await Promise.allSettled([first.create(identity), second.create(identity)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const winner = results.find(result => result.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof first.create>>>;
  await first.request({ bridgeAid: identity.bridgeAid, callerAid, invitationId: winner.value.invitation.invitationId, token: winner.value.invitation.token });
  await rename(file, `${file}.saved`);
  await mkdir(file);
  let applied = false;
  await assert.rejects(first.approve(winner.value.invitation.invitationId, approval, async () => { applied = true; }));
  assert.equal(applied, false);
  await rm(file, { recursive: true });
  await rename(`${file}.saved`, file);
  assert.equal((await first.list())[0].state, "pending");
}));

test("真实时钟跨毫秒与旧关联空标识保持有效", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock++ });
  const created = await store.create({ ...identity, association: "" });
  assert.equal(created.invitation.expiresAt - created.record.createdAt, 600_000);
  assert.equal((await store.list())[0].association, "");
}));

test("已由流程添加的 Peer 再绑定不能伪装成独立手工授权", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const first = await requested(store);
  await store.approve(first.pending.invitationId, approval, async () => {});
  const second = await requested(store);
  const rebound = await store.approve(second.pending.invitationId, { ...approval, addedPeer: false, addedContact: false }, async () => {});
  assert.equal(rebound.addedPeer, true);
  assert.equal(rebound.addedContact, true);
  assert.equal(rebound.independentPeer, false);
  await store.revoke(first.pending.invitationId, async () => {});
  await store.revoke(second.pending.invitationId, async () => {});
  assert.deepEqual(await store.gate({ ...identity, callerAid, peerAllowed: true, contactAllowed: true }), { allowed: false, managed: true });
}));

test("旧独立来源记录不能覆盖后来新增且已撤销的绑定，即使记录顺序改变", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const manual = await requested(store);
  await store.approve(manual.pending.invitationId, { ...approval, addedPeer: false, addedContact: false }, async () => {});
  const added = await requested(store);
  const bound = await store.approve(added.pending.invitationId, approval, async () => {});
  await store.revoke(bound.bindingId!, async () => {});
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.records.reverse();
  await writeFile(file, JSON.stringify(saved));
  const reopened = await BridgeBindingStore.open(file, { now: () => start });
  assert.deepEqual(await reopened.gate({ ...identity, callerAid, peerAllowed: true, contactAllowed: true }), { allowed: false, managed: true });
}));

test("技能 frontmatter 连续可识别，未知账本字段不能借公开记录返回", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  await store.approve(created.pending.invitationId, approval, async () => {});
  const skill = await store.skill(created.pending.invitationId);
  assert.match(skill.files["SKILL.md"], /^---\nname: bridge-desktop-[a-f0-9]{32}\ndescription: .+\n---\n/);
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  snapshot.records[0].unrecognized = "普通额外字段";
  await writeFile(file, JSON.stringify(snapshot));
  await assert.rejects(BridgeBindingStore.open(file), { code: "BINDING_STORE_CORRUPT" });
}));

test("最终账本保存失败不产生可用授权，恢复写入后只由本机重试完成", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  await assert.rejects(store.approve(created.pending.invitationId, approval, async () => {
    await rename(file, `${file}.saved`);
    await mkdir(file);
  }));
  await rm(file, { recursive: true });
  await rename(`${file}.saved`, file);
  assert.equal((await store.request(created.request)).state, "applying");
  assert.equal((await store.gate({ ...identity, callerAid, peerAllowed: true, contactAllowed: true })).allowed, false);
  assert.equal((await store.approve(created.pending.invitationId, { ...approval, addedPeer: false }, async () => {})).state, "bound");
}));

test("批准可撤回本次预测来源，明确未写入后失败或撤销不删除手工项", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  await assert.rejects(store.approve(created.pending.invitationId, approval, async (_record, updateSources) => {
    await updateSources({ addedContact: false });
    assert.equal(JSON.parse(await readFile(file, "utf8")).records[0].addedContact, false);
    await updateSources({ addedPeer: false });
    throw new Error("配置条件更新未写入");
  }), { code: "BINDING_APPLY_FAILED" });
  const failed = await store.get(created.pending.invitationId);
  assert.equal(failed?.addedPeer, false);
  assert.equal(failed?.addedContact, false);
  assert.equal(failed?.independentPeer, true);
  await store.revoke(created.pending.invitationId, record => {
    assert.equal(record.addedPeer, false);
    assert.equal(record.addedContact, false);
  });
}));

test("重试不能撤回历史已持久来源，来源更新接口在批准回调外失效", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  await assert.rejects(store.approve(created.pending.invitationId, approval, async () => { throw new Error("外部保存状态不明"); }), { code: "BINDING_APPLY_FAILED" });
  let retained: ((sources: { addedPeer?: boolean; addedContact?: boolean }) => Promise<void>) | undefined;
  const bound = await store.approve(created.pending.invitationId, { ...approval, addedPeer: false, addedContact: false }, async (_record, updateSources) => {
    retained = updateSources;
    await updateSources({ addedPeer: false, addedContact: false });
  });
  assert.equal(bound.addedPeer, true);
  assert.equal(bound.addedContact, true);
  assert.equal(bound.independentPeer, false);
  await assert.rejects(retained!({ addedPeer: false }), { code: "BINDING_STATE_INVALID" });
}));

test("排队期间失效的管理会话不能批准、拒绝或撤销，回调后失效不保存 bound", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  const denied = () => { throw Object.assign(new Error("管理会话已失效"), { code: "SESSION_EXPIRED" }); };
  let applied = false;
  await assert.rejects(store.approve(created.pending.invitationId, approval, () => { applied = true; }, denied), { code: "SESSION_EXPIRED" });
  await assert.rejects(store.reject(created.pending.invitationId, denied), { code: "SESSION_EXPIRED" });
  await assert.rejects(store.revoke(created.pending.invitationId, () => {}, denied), { code: "SESSION_EXPIRED" });
  assert.equal(applied, false);
  assert.equal((await store.get(created.pending.invitationId))?.state, "pending");
  let valid = true;
  await assert.rejects(store.approve(created.pending.invitationId, approval, () => { valid = false; }, () => { if (!valid) denied(); }), { code: "BINDING_APPLY_FAILED" });
  assert.equal((await store.get(created.pending.invitationId))?.state, "failed");
}));

test("运行中账本删除后已撤销 Peer 仍失败关闭且不把缺失文件当空账本", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  const bound = await store.approve(created.pending.invitationId, approval, async () => {});
  await store.revoke(bound.bindingId!, async () => {});
  const loaded = await BridgeBindingStore.open(file, { now: () => start });
  await rm(file);
  await assert.rejects(store.isManagedPeer(callerAid), { code: "BINDING_STORE_CORRUPT" });
  await assert.rejects(loaded.gate({ ...identity, callerAid, peerAllowed: true, contactAllowed: true }), { code: "BINDING_STORE_CORRUPT" });
  await assert.rejects(store.list(), { code: "BINDING_STORE_CORRUPT" });
  await assert.rejects(store.create(identity), { code: "BINDING_STORE_CORRUPT" });
  await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
}));

test("不可逆终态时间与绑定状态矛盾时失败关闭且保留原文件", () => temporary(async file => {
  const store = await BridgeBindingStore.open(file, { now: () => start });
  const created = await requested(store);
  await store.approve(created.pending.invitationId, approval, async () => {});
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  for (const patch of [{ revokedAt: start }, { invalidatedAt: start }, { state: "invalidated", invalidatedAt: start, revokedAt: start }]) {
    const content = JSON.stringify({ ...snapshot, records: [{ ...snapshot.records[0], ...patch }] });
    await writeFile(file, content);
    await assert.rejects(BridgeBindingStore.open(file), { code: "BINDING_STORE_CORRUPT" });
    assert.equal(await readFile(file, "utf8"), content);
  }
}));

test("不可逆终态时间不能早于已发生的申请、保存或绑定阶段", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const created = await requested(store);
  clock += 1000;
  const bound = await store.approve(created.pending.invitationId, approval, async () => { clock += 1000; });
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  for (const [state, field] of [["revoked", "revokedAt"], ["invalidated", "invalidatedAt"]] as const) {
    for (const previousAt of [bound.requestedAt!, bound.applyingAt!, bound.boundAt!]) {
      const content = JSON.stringify({ ...snapshot, records: [{ ...snapshot.records[0], state, [field]: previousAt - 1 }] });
      await writeFile(file, content);
      await assert.rejects(BridgeBindingStore.open(file), { code: "BINDING_STORE_CORRUPT" });
      assert.equal(await readFile(file, "utf8"), content);
    }
  }
}));

test("批准重试保留失败时间，失效后撤销保留两个合法终态时间", () => temporary(async file => {
  let clock = start;
  const store = await BridgeBindingStore.open(file, { now: () => clock });
  const created = await requested(store);
  await assert.rejects(store.approve(created.pending.invitationId, approval, async () => { clock++; throw new Error("首次保存未完成"); }), { code: "BINDING_APPLY_FAILED" });
  const failed = await store.get(created.pending.invitationId);
  clock++;
  const bound = await store.approve(created.pending.invitationId, approval, async () => {});
  assert.equal(bound.failedAt, failed?.failedAt);
  const reopenedAfterRetry = await BridgeBindingStore.open(file, { now: () => clock });
  assert.equal((await reopenedAfterRetry.get(bound.bindingId!))?.state, "bound");
  clock++;
  const invalidated = await store.invalidate(bound.bindingId!);
  clock++;
  const revoked = await store.revoke(bound.bindingId!);
  const reopened = await BridgeBindingStore.open(file, { now: () => clock });
  assert.equal((await reopened.get(bound.bindingId!))?.failedAt, failed?.failedAt);
  assert.equal(revoked.invalidatedAt, invalidated.invalidatedAt);
  assert.ok(revoked.revokedAt! > revoked.invalidatedAt!);
  assert.deepEqual(await reopened.gate({ ...identity, callerAid, peerAllowed: true, contactAllowed: true }), { allowed: false, managed: true });
}));

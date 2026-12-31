import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunMenu, type AccessPolicy, type ContactRestriction } from "../src-ts/plugins/aun/menu";

const self = "bridge.agentid.cn", owner = "owner.agentid.cn", peer = "peer.agentid.cn";
const other = "other.agentid.cn", assistant = "assistant.agentid.cn", internal = "internal.agentid.cn", target = "manager:contacts";
const guard = async () => {};

async function fixture(overrides: Partial<AccessPolicy> = {}, relationship: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-contact-policy-")), path = join(root, "access-policy.json");
  const policy: AccessPolicy = { requestLimit: { maxTimes: 12, coolDown: 60 }, allowInternalContacts: false,
    allowExternalContacts: false, allowAllContacts: false, allowedAids: [peer, other], deniedAids: [], ...overrides };
  await writeFile(path, JSON.stringify({ schemaVersion: 1, records: {
    [self]: { ownerAid: owner, accessRevision: "initial", policy, ...relationship },
    [other]: { ownerAid: owner, accessRevision: "unrelated", policy },
  }, requests: [] }));
  let currentOwner = owner, currentTarget = target, available = true, rules = "";
  const directory: Record<string, any> = { blocked_aids: [], personal_assistant: { aid: assistant, name: "个人助理" },
    entries: [{ aid: peer, name: "联系人", owner_aid: owner }] };
  const sent: Array<Record<string, any>> = [];
  const port = { target: () => currentTarget, baseagent: () => "manager", owner: async () => currentOwner,
    directory: async () => { if (!available) throw new Error("名录不可读"); return directory; },
    internalPeers: () => [internal], internalPeerOwner: async (_aid: string, who: string) => who === internal ? owner : "outsider.agentid.cn",
    allowFrom: () => rules, send: async (_aid: string, params: Record<string, unknown>) => { sent.push(params); return { status: "delivered" }; }, log() {},
    contactChange: undefined as undefined | ((...args: Parameters<AunMenu["changeContact"]>) => ReturnType<AunMenu["changeContact"]>),
    contactAction: undefined as undefined | ((aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean) => Promise<unknown>),
    contactQuery: undefined as undefined | ((aid: string, ownerAid: string, request: Record<string, any>, authorized: () => boolean) => Promise<unknown>) };
  const menu = new AunMenu(root, port);
  await menu.load();
  const snapshot = () => menu.friendSnapshot(self, owner, target);
  return { root, path, menu, port, directory, snapshot,
    setOwner(value: string) { currentOwner = value; }, setTarget(value: string) { currentTarget = value; },
    setAvailable(value: boolean) { available = value; }, setRules(value: string) { rules = value; },
    change: (action: "remove" | "block" | "unblock", who = peer, check = guard) => menu.changeContact(self, who, owner, target, action, snapshot().accessRevision, check),
    read: async () => JSON.parse(await readFile(path, "utf8")),
    request: async (payload: Record<string, unknown>) => {
      const id = typeof payload.id === "string" ? payload.id : randomUUID();
      await menu.accept(self, { from: owner, to: self, encrypted: true, payload: { ...payload, id } });
      return sent.filter(item => item.payload?.id === id).at(-1)?.payload;
    },
    close: () => rm(root, { recursive: true, force: true }) };
}

for (const source of ["explicit", "internal", "assistant", "directory", "all"] as const) test(`AUN 联系人策略：删除 ${source} 来源后所有自动准入均不能恢复`, async () => {
  const f = await fixture({ allowedAids: source === "explicit" ? [peer, other] : [other],
    allowInternalContacts: source === "internal", allowExternalContacts: source === "directory", allowAllContacts: source === "all" });
  try {
    f.directory.entries[0].owner_aid = "outsider.agentid.cn";
    if (source === "all") f.directory.entries = [];
    const who = source === "internal" ? internal : source === "assistant" ? assistant : peer;
    const original = await f.read();
    assert.equal(await f.menu.allowsChat(self, who), true);
    const next = await f.change("remove", who);
    assert.equal(await f.menu.allowsChat(self, who), false);
    assert.ok(next.removedAids.includes(who)); assert.equal(f.menu.contactGeneration(self, owner, who), 1);
    assert.equal(await f.menu.allowsChat(self, other), true);
    assert.deepEqual((await f.read()).records[other], original.records[other]);
    await f.menu.load(); assert.equal(await f.menu.allowsChat(self, who), false);
    f.setAvailable(false); assert.equal(await f.menu.allowsChat(self, who), false);
  } finally { await f.close(); }
});

test("AUN 联系人策略：旧黑名单只读归一化，解除保留删除及代次", async () => {
  const f = await fixture({ deniedAids: [peer], allowAllContacts: true });
  try {
    const original = await readFile(f.path, "utf8"), next = f.snapshot();
    assert.deepEqual(next.allowedAids, [other]); assert.deepEqual(next.removedAids, [peer]);
    assert.equal(next.contactGeneration[peer], 1);
    assert.equal(await readFile(f.path, "utf8"), original);
    const capture = f.menu.contactCapturePolicy(self, peer)!;
    assert.equal(capture.blocked, true); assert.equal(capture.ready, false); assert.equal(capture.contactGeneration, 1);
    await f.change("unblock");
    assert.equal(await f.menu.allowsChat(self, peer), false);
    assert.deepEqual(f.snapshot().deniedAids, []); assert.ok(f.snapshot().removedAids.includes(peer));
    assert.equal(f.menu.contactGeneration(self, owner, peer), 1);
    await f.menu.load(); assert.equal(await f.menu.allowsChat(self, peer), false);
  } finally { await f.close(); }
});

for (const removedSource of ["manual", "owner_directory"] as const) test(`AUN 联系人策略：解除 ${removedSource} 仅移除该来源，剩余屏蔽与自动拒绝代次保持一致`, async () => {
  const f = await fixture();
  try {
    const manual: ContactRestriction = { restriction_source: "manual" }, inherited: ContactRestriction = { restriction_source: "owner_directory", source_revision: "directory-1" };
    await f.change("block");
    await f.menu.changeContact(self, peer, owner, target, "block", f.snapshot().accessRevision, guard,
      { restrictionSource: "owner_directory", restrictions: [manual, inherited] });
    assert.equal(f.menu.contactGeneration(self, owner, peer), 2);
    const remaining = removedSource === "manual" ? [inherited] : [manual];
    await f.menu.changeContact(self, peer, owner, target, "unblock", f.snapshot().accessRevision, guard,
      { restrictionSource: removedSource, restrictions: remaining });
    assert.deepEqual(f.menu.contactRestrictions(self, owner, peer), remaining);
    assert.equal(f.snapshot().deniedAids.includes(peer), removedSource !== "manual");
    assert.equal((await f.menu.bindingAccess(self, peer)).blocked, true);
    assert.equal(await f.menu.allowsChat(self, peer), false);
    const capture = f.menu.contactCapturePolicy(self, peer)!;
    assert.equal(capture.blocked, true); assert.equal(capture.contactGeneration, 2);
    assert.equal(capture.source, removedSource === "manual" ? "owner_directory" : "manual");
    await f.menu.load(); assert.deepEqual(f.menu.contactRestrictions(self, owner, peer), remaining);
    await f.menu.changeContact(self, peer, owner, target, "unblock", f.snapshot().accessRevision, guard,
      { restrictionSource: remaining[0].restriction_source, restrictions: [] });
    assert.equal((await f.menu.bindingAccess(self, peer)).blocked, false);
    assert.equal(f.menu.contactCapturePolicy(self, peer)?.contactGeneration, 2);
    assert.equal(await f.menu.allowsChat(self, peer), false);
  } finally { await f.close(); }
});

test("AUN 联系人策略：Owner同步不能清除其他来源，上级镜像不写入手工黑名单", async () => {
  const f = await fixture();
  try {
    const inherited: ContactRestriction = { restriction_source: "owner_directory", source_revision: "directory-1" };
    await f.menu.changeContact(self, peer, owner, target, "block", f.snapshot().accessRevision, guard,
      { restrictionSource: "owner_directory", restrictions: [inherited] });
    assert.deepEqual(f.snapshot().deniedAids, []);
    assert.equal((await f.menu.bindingAccess(self, peer)).blocked, true);
    f.setRules(owner); assert.equal(f.menu.contactCapturePolicy(self, peer)?.source, "owner_directory"); f.setRules("");
    const original = await readFile(f.path, "utf8");
    await assert.rejects(f.menu.changeContact(self, peer, owner, target, "unblock", f.snapshot().accessRevision, guard,
      { restrictionSource: "manual", restrictions: [] }), /指定的屏蔽来源/);
    await assert.rejects(f.menu.changeContact(self, peer, owner, target, "remove", f.snapshot().accessRevision, guard,
      { restrictionSource: "owner_directory", restrictions: [] }), /指定的屏蔽来源/);
    await assert.rejects(f.change("unblock"), /不在本机黑名单/);
    assert.equal(await readFile(f.path, "utf8"), original);
    const read = f.menu.contactRestrictions(self, owner, peer); read[0].source_revision = "changed";
    assert.equal(f.menu.contactRestrictions(self, owner, peer)[0].source_revision, "directory-1");
  } finally { await f.close(); }
});

test("AUN 联系人策略：同步收件不读取名录，异步核验返回实际命中的屏蔽来源", async () => {
  const f = await fixture();
  try {
    let reads = 0;
    const directory = f.port.directory;
    f.port.directory = async () => { reads++; return directory(); };
    assert.equal(f.menu.contactCapturePolicy(self, peer)?.blocked, false);
    assert.equal(f.menu.contactCapturePolicy(self, peer)?.source, "manual"); assert.equal(reads, 0);
    assert.equal((await f.menu.bindingAccess(self, peer)).blockSource, undefined);
    f.directory.blocked_aids.push({ target_type: "aid", target_id: peer });
    const capture = f.menu.contactCapturePolicy(self, peer);
    assert.equal(capture?.blocked, false);
    const blocked = await f.menu.bindingAccess(self, peer);
    assert.equal(blocked.blocked, true); assert.equal(blocked.blockSource, "owner_directory");
    assert.equal(f.menu.contactCapturePolicy(self, peer)?.ready, false);
    assert.deepEqual(f.menu.contactRestrictions(self, owner, peer), []);
    f.directory.blocked_aids = [];
    f.setRules(owner);
    assert.equal((await f.menu.bindingAccess(self, peer)).blockSource, "channel_rule");
    assert.equal(f.menu.contactCapturePolicy(self, peer)?.blocked, true);
    await writeFile(f.path, JSON.stringify({ schemaVersion: 1, records: {}, requests: [] })); await f.menu.load();
    assert.equal(f.menu.contactCapturePolicy(self, peer), undefined);
    assert.equal((await f.menu.bindingAccess(self, peer)).blockSource, "channel_rule");
  } finally { await f.close(); }
});

test("AUN 联系人策略：缺少新增字段保持旧好友，非法删除状态和代次拒绝加载", async () => {
  const f = await fixture();
  try {
    const original = await readFile(f.path, "utf8");
    assert.equal(await f.menu.allowsChat(self, peer), true);
    assert.deepEqual(f.snapshot().removedAids, []); assert.equal(f.menu.contactGeneration(self, owner, peer), 0);
    assert.equal(await readFile(f.path, "utf8"), original);
    for (const extra of [{ removedAids: ["非法身份"] }, { contactGeneration: { [peer]: -1 } }, { contactGeneration: { [peer]: 1.5 } },
      { contactRestrictions: { [peer]: [{ restriction_source: "invalid" }] } },
      { contactRestrictions: { [peer]: [{ restriction_source: "manual" }, { restriction_source: "manual" }] } }]) {
      const file = JSON.parse(original); Object.assign(file.records[self], extra);
      await writeFile(f.path, JSON.stringify(file));
      await assert.rejects(f.menu.load(), /访问策略文件无效/);
    }
  } finally { await f.close(); }
});

test("AUN 联系人策略：旧开放身份删除一人后保留其他对象原准入", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, JSON.stringify({ schemaVersion: 1, records: {}, requests: [] })); await f.menu.load();
    f.setAvailable(false);
    assert.equal(await f.menu.allowsChat(self, peer), true);
    await f.change("remove");
    assert.equal(await f.menu.allowsChat(self, peer), false);
    assert.equal(await f.menu.allowsChat(self, other), true);
  } finally { await f.close(); }
});

test("AUN 联系人策略：当前代次明确同意才能恢复，旧任务不能在再次删除后复活", async () => {
  const f = await fixture();
  try {
    await f.change("remove");
    await assert.rejects(f.menu.approveFriend(self, peer, owner, target, guard), /代次|删除/);
    await assert.rejects(f.menu.approveFriend(self, peer, owner, target, guard, { generation: 0, restore: true }), /代次/);
    await assert.rejects(f.menu.approveFriend(self, peer, owner, target, guard, { generation: 1 }), /删除/);
    await assert.rejects(f.menu.grantBindingAccess(self, peer, owner, target, guard), /删除/);
    await f.menu.approveFriend(self, peer, owner, target, guard, { generation: 1, restore: true });
    assert.equal(await f.menu.allowsChat(self, peer), true); assert.ok(!f.snapshot().removedAids.includes(peer));
    assert.equal(f.menu.contactGeneration(self, owner, peer), 1);
    await f.menu.approveFriend(self, peer, owner, target, guard);
    await f.change("block"); await f.change("unblock");
    await assert.rejects(f.menu.approveFriend(self, peer, owner, target, guard, { generation: 1, restore: true }), /代次/);
    assert.equal(f.menu.contactGeneration(self, owner, peer), 2); assert.equal(await f.menu.allowsChat(self, peer), false);
  } finally { await f.close(); }
});

test("AUN 联系人策略：单 writer 只接受一个相同版本，Owner、关联或最终授权变化均不落盘", async () => {
  const f = await fixture();
  try {
    const results = await Promise.allSettled([
      f.menu.changeContact(self, peer, owner, target, "remove", "initial", guard),
      f.menu.changeContact(self, other, owner, target, "block", "initial", guard),
    ]);
    assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
    assert.deepEqual(f.snapshot().deniedAids, []);
    const original = await readFile(f.path, "utf8");
    for (const action of ["remove", "block"] as const) await assert.rejects(f.change(action, owner), /Owner/);
    f.setOwner("changed.agentid.cn"); await assert.rejects(f.change("block"), /Owner/); f.setOwner(owner);
    f.setTarget("changed"); await assert.rejects(f.change("block"), /关联/); f.setTarget(target);
    await assert.rejects(f.change("block", peer, async () => {
      if ((await readdir(f.root)).some(name => name.endsWith(".tmp"))) throw new Error("授权已撤销");
    }), /授权已撤销/);
    assert.equal(await readFile(f.path, "utf8"), original);
    assert.deepEqual(await readdir(f.root), ["access-policy.json"]);
  } finally { await f.close(); }
});

test("AUN 联系人策略：候选按AID合并真实来源，名录失败保留已知联系人及明确错误", async () => {
  const f = await fixture({ allowAllContacts: true });
  try {
    f.directory.blocked_aids.push({ target_type: "aid", target_id: "blocked.agentid.cn" });
    const rows = await f.menu.contactCandidates(self, owner);
    assert.deepEqual(rows.find(item => item.aid === peer)?.sources, ["explicit", "directory"]);
    assert.equal(rows.find(item => item.aid === peer)?.label, "联系人");
    assert.ok(rows.some(item => item.aid === owner && item.sources.includes("owner")));
    assert.ok(rows.some(item => item.aid === assistant && item.sources.includes("personal_assistant")));
    assert.ok(rows.some(item => item.aid === internal && item.sources.includes("internal")));
    assert.ok(rows.some(item => item.aid === "blocked.agentid.cn" && item.sources.includes("directory")));
    assert.ok(!rows.some(item => item.aid === "unknown.agentid.cn"));
    f.setAvailable(false);
    await assert.rejects(f.menu.contactCandidates(self, owner), (error: any) => {
      assert.equal(error.code, "CONTACT_DIRECTORY_UNAVAILABLE");
      assert.ok(error.candidates.some((item: any) => item.aid === peer && item.sources.includes("explicit")));
      return true;
    });
  } finally { await f.close(); }
});

test("AUN 联系人策略：Owner同步动作和回读只转发已认证请求，重复动作复用结果", async () => {
  const f = await fixture();
  try {
    const token = (await f.request({ type: "menu.token.request" })).data.menu_token;
    const action = { type: "menu.action", name: "connect", menu_token: token,
      args: { self, action: "contact_block", peerAid: peer, operation_id: "operation-1" } };
    assert.equal((await f.request(action)).error.code, "CONTACT_OWNER_SYNC_REQUIRED");
    let actions = 0, queries = 0;
    f.port.contactAction = async (aid, confirmedOwner, request, authorized) => {
      assert.equal(aid, self); assert.equal(confirmedOwner, owner); assert.equal(authorized(), true);
      assert.equal(request.args.operation_id, "operation-1"); actions++; return { operationId: "operation-1" };
    };
    f.port.contactQuery = async (_aid, _ownerAid, request, authorized) => {
      assert.equal(request.args.view, "contact"); assert.equal(authorized(), true); queries++; return { peerAid: peer };
    };
    const id = randomUUID(), first = await f.request({ ...action, id });
    assert.equal(first.data.operationId, "operation-1");
    assert.deepEqual((await f.request({ ...action, id })).data, first.data); assert.equal(actions, 1);
    assert.equal((await f.request({ type: "menu.query", name: "connect", menu_token: token, args: { self, view: "contact", peerAid: peer } })).data.peerAid, peer);
    assert.equal(queries, 1);
    assert.equal((await f.request({ ...action, menu_token: "invalid" })).error.code, "MENU_TOKEN_REQUIRED");
    assert.equal((await f.request({ ...action, args: { ...action.args, self: other } })).error.code, "NOT_ALLOWED");
    assert.equal(actions, 1);
    f.port.contactQuery = async () => { throw Object.assign(new Error("需要真实 Owner 策略同步"), { code: "CONTACT_OWNER_SYNC_REQUIRED" }); };
    const query = { type: "menu.query", name: "connect", menu_token: token, args: { self, view: "contact", peerAid: peer } };
    assert.deepEqual((await f.request(query)).error, { code: "CONTACT_OWNER_SYNC_REQUIRED", message: "需要真实 Owner 策略同步" });
    f.port.contactQuery = async () => { throw Object.assign(new Error("内部细节不可公开"), { code: "EACCES" }); };
    assert.deepEqual((await f.request(query)).error, { code: "INTERNAL_ERROR", message: "菜单处理失败，请稍后重试" });
  } finally { await f.close(); }
});

test("AUN 联系人策略：旧菜单单对象复用转换，多对象及直接恢复均拒绝", async () => {
  const f = await fixture();
  try {
    const token = (await f.request({ type: "menu.token.request" })).data.menu_token;
    const update = (resource: string, value: unknown) => f.request({ type: "menu.update", name: "connect", menu_token: token,
      value: JSON.stringify(value), args: { self, resource, expectedAccessRevision: f.snapshot().accessRevision } });
    const original = await readFile(f.path, "utf8");
    assert.equal((await update("allowedAids", [])).error.code, "NOT_SUPPORTED");
    assert.equal((await update("deniedAids", [peer])).error.code, "CONTACT_OWNER_SYNC_REQUIRED");
    assert.equal(await readFile(f.path, "utf8"), original);
    f.port.contactChange = (...args) => f.menu.changeContact(...args);
    assert.equal((await update("allowedAids", [other])).data.changed, true);
    assert.equal(await f.menu.allowsChat(self, peer), false);
    assert.equal((await update("allowedAids", [other, peer])).error.code, "CONFLICT");
    assert.equal((await update("deniedAids", [other])).data.changed, true);
    assert.equal((await update("deniedAids", [])).data.changed, true);
    assert.equal(await f.menu.allowsChat(self, other), false);
    assert.equal((await update("removedAids", [])).error.code, "NOT_SUPPORTED");
    assert.equal((await update("contactGeneration", {})).error.code, "NOT_SUPPORTED");
    assert.equal((await update("contactRestrictions", {})).error.code, "NOT_SUPPORTED");
  } finally { await f.close(); }
});

test("AUN 联系人策略：旧申请在删除后失效，新代次聊天申请可由Owner明确批准", async () => {
  const f = await fixture({ allowedAids: [] });
  try {
    const raw = { from: peer, to: self, encrypted: true, message_id: randomUUID(), payload: { type: "text", text: "申请聊天" } };
    await f.menu.requestChatAccess(self, raw);
    const old = (await f.read()).requests[0]; assert.ok(old);
    await f.change("remove");
    await assert.rejects(f.menu.decideAccessRequest(self, old.id, owner, target, true, guard), /不同决定|代次/);
    await f.menu.requestChatAccess(self, { ...raw, message_id: randomUUID() });
    const fresh = (await f.read()).requests.find((item: any) => item.id !== old.id); assert.equal(fresh.contactGeneration, 1);
    await f.menu.decideAccessRequest(self, fresh.id, owner, target, true, guard);
    assert.equal(await f.menu.allowsChat(self, peer), true);
    assert.equal(f.menu.contactGeneration(self, owner, peer), 1);
  } finally { await f.close(); }
});

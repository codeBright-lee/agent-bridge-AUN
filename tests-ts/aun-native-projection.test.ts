import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";
import { AunThreadService, type ThreadPort } from "../src-ts/plugins/aun/thread-service";
import { threadMenu } from "../src-ts/plugins/aun/thread-menu";
import { isTopicId, mainTopicId, type ThreadBinding, type ThreadRecord } from "../src-ts/plugins/aun/thread-types";

const self = "local.agentid.cn";
const peer = "owner.agentid.cn";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aun-native-projection-"));
  const pages = new Map<string, any>();
  let association = "binding-1";
  let agentPlugin = "workbuddy";
  let recentCalls = 0;
  pages.set(peer, {
    agentPlugin,
    association,
    sessions: [
      { id: "native-a", title: "原生甲", updatedAt: "2026-11-18T10:00:00.000Z" },
      { id: "native-b", title: "原生乙", updatedAt: "2026-11-18T09:00:00.000Z" },
    ],
    complete: true,
    missingReasons: [],
    readAt: "2026-11-18T10:01:00.000Z",
  });
  const port = {
    plugin: () => agentPlugin,
    send: async () => {},
    association: () => association,
    nativeRecent: async (context: { peer?: string }) => { recentCalls++; return context.peer ? pages.get(context.peer) : undefined; },
  };
  const service = new AunThreadService(new AunThreadStore(join(root, "threads.json")), port as any);
  return { service, pages, setAssociation(value: string) { association = value; }, setAgentPlugin(value: string) { agentPlugin = value; }, get recentCalls() { return recentCalls; },
    path: join(root, "threads.json"), close: () => rm(root, { recursive: true, force: true }) };
}

const appThread = "thread-1794473502578-6332-0e1d";
const claudeSession = "6f616b8f-d31d-4d63-b67e-4bbcb90bc2a1";
const claudeAssociatedAt = "2026-11-23T06:00:00.000Z";
const claudeBoundAt = "2026-11-23T06:01:00.000Z";
function claudeBinding(overrides: Partial<ThreadBinding> = {}): ThreadBinding {
  return { source: JSON.stringify(["aun", self, "", peer, appThread]), agentPlugin: "cc-tunnel", sessionId: claudeSession, updatedAt: claudeBoundAt, ...overrides };
}
async function claudeFixture() {
  const root = await mkdtemp(join(tmpdir(), "aun-claude-binding-"));
  const path = join(root, "threads.json");
  let association = claudeAssociatedAt, agentPlugin = "cc-tunnel", nativeOwner: string | undefined = peer;
  let bindings: ThreadBinding[] = [];
  let beforeBindings: (() => void) | undefined;
  const sessions: Array<{ id: string; title: string; updatedAt: string }> = [];
  const retired: ThreadRecord[] = [];
  const port: ThreadPort = { plugin: () => agentPlugin, association: () => association, nativeOwner: async () => nativeOwner, send: async () => {}, retired: record => { retired.push(record); },
    bindings: async () => { beforeBindings?.(); return bindings; },
    nativeRecent: async context => context.peer === nativeOwner ? ({ agentPlugin, association, sessions, complete: true, missingReasons: [], readAt: claudeBoundAt }) : undefined };
  const make = () => new AunThreadService(new AunThreadStore(path), port);
  return { service: make(), make, sessions, retired, setBindings(value: ThreadBinding[]) { bindings = value; },
    setAssociation(value: string) { association = value; }, setAgentPlugin(value: string) { agentPlugin = value; },
    setNativeOwner(value: string | undefined) { nativeOwner = value; },
    beforeBindings(value: () => void) { beforeBindings = value; }, close: () => rm(root, { recursive: true, force: true }) };
}

test("AUN 原生最近会话投影为稳定话题并返回真实会话 ID", async () => {
  const f = await fixture();
  try {
    const context = { self, peer };
    const first: any[] = await f.service.options(context, { metadataOnly: true });
    assert.equal(first.length, 2);
    assert.equal(first[0].agentSessionId, "native-a");
    assert.equal(first[1].agentSessionId, "native-b");
    assert.ok(isTopicId(first[0].value));
    const second: any[] = await f.service.options(context, {});
    assert.equal(second[0].value, first[0].value);
    assert.equal((await f.service.query(context, first[0].value)).agentSessionId, "native-a");
  } finally {
    await f.close();
  }
});

test("AUN 原生投影隔离对端、保留普通话题与本地改名", async () => {
  const f = await fixture();
  try {
    const otherPeer = "other.agentid.cn";
    f.pages.set(otherPeer, { ...f.pages.get(peer), sessions: [{ id: "other-native", title: "另一对端", updatedAt: "2026-11-18T08:00:00.000Z" }] });
    const ordinary = await f.service.register({ self, peer, threadId: "thread-1794473502578-6332-0e1d" }, { name: "普通话题" });
    const ownerEntries: any[] = await f.service.options({ self, peer }, {});
    assert.equal(ownerEntries.length, 3);
    assert.equal(ownerEntries.find(item => item.value === ordinary.threadId).agentSessionId, null);
    const otherEntries: any[] = await f.service.options({ self, peer: otherPeer }, {});
    assert.equal(otherEntries.length, 1);
    assert.equal(otherEntries[0].agentSessionId, "other-native");
    const nativeId = ownerEntries.find(item => item.agentSessionId === "native-a").value;
    await f.service.rename({ self, peer }, nativeId, "本地改名");
    f.pages.set(peer, { ...f.pages.get(peer), sessions: [{ id: "native-a", title: "桌面旧标题", updatedAt: "2026-11-18T11:00:00.000Z" }] });
    await f.service.options({ self, peer }, {});
    assert.equal((await f.service.query({ self, peer }, nativeId)).name, "本地改名");
    assert.equal((await f.service.query({ self, peer }, ordinary.threadId)).agentSessionId, null);
  } finally {
    await f.close();
  }
});

test("AUN 原生投影的归档标签、重启和不完整/空目录刷新保留映射", async () => {
  const f = await fixture();
  try {
    const context = { self, peer };
    const initial: any[] = await f.service.options(context, {});
    const nativeThread = initial[0].value;
    await f.service.setField(context, nativeThread, "label", "项目");
    await f.service.setField(context, nativeThread, "topicStatus", "archived");
    assert.equal((await f.service.options(context, {})).some((item: any) => item.value === nativeThread), false);
    assert.equal((await f.service.options(context, { archived: true, label: "项目" })).some((item: any) => item.value === nativeThread), true);
    f.pages.set(peer, { ...f.pages.get(peer), sessions: [], complete: false, missingReasons: ["仅当前可见目录"] });
    assert.equal((await f.service.options(context, { archived: "all" })).filter((item: any) => item.value === nativeThread).length, 1);
    f.pages.set(peer, { ...f.pages.get(peer), complete: true, missingReasons: [] });
    assert.equal((await f.service.options(context, { archived: "all" })).filter((item: any) => item.value === nativeThread).length, 1);
    const restarted = new AunThreadService(new AunThreadStore(f.path), {
      plugin: () => "workbuddy", association: () => "binding-1", send: async () => {},
      nativeRecent: async context => context.peer ? f.pages.get(context.peer) : undefined,
    });
    const restartedEntries = await restarted.options(context, { archived: "all" }) as any[];
    assert.equal(restartedEntries.find(item => item.value === nativeThread)?.agentSessionId, "native-a");
  } finally {
    await f.close();
  }
});

test("AUN 原生投影改绑、墓碑和读取失败不会暴露旧映射或抹除数据", async () => {
  const f = await fixture();
  try {
    const context = { self, peer };
    const initial: any[] = await f.service.options(context, {});
    const oldThread = initial[0].value;
    f.setAssociation("binding-2");
    f.pages.set(peer, { ...f.pages.get(peer), association: "binding-2" });
    const rebound: any[] = await f.service.options(context, {});
    assert.equal(rebound.length, 2);
    assert.equal(rebound.some(item => item.value === oldThread), false);
    await assert.rejects(f.service.query(context, oldThread), { code: "TOPIC_NOT_FOUND" });
    f.setAgentPlugin("doubao");
    assert.deepEqual(await f.service.options(context, {}), []);
    await assert.rejects(f.service.query(context, rebound[0].value), { code: "TOPIC_NOT_FOUND" });
    f.pages.set(peer, { ...f.pages.get(peer), agentPlugin: "doubao" });
    const switchedPlugin: any[] = await f.service.options(context, {});
    assert.equal(switchedPlugin.length, 2);
    const deleted = switchedPlugin[0].value;
    await f.service.remove(context, deleted, false);
    f.pages.set(peer, { ...f.pages.get(peer), sessions: [{ id: rebound[0].agentSessionId, title: "再次出现" }] });
    assert.equal((await f.service.options(context, {})).some((item: any) => item.value === deleted), false);
    await assert.rejects(f.service.register({ ...context, threadId: deleted }, { message: {
      msgId: "ordinary-after-delete", dir: "in", from: peer, to: self, time: new Date().toISOString(), timestamp: Date.now(), msgType: "text", content: "不应重建",
    } }), { code: "CONFLICT" });
    assert.equal((await f.service.store.read()).records.find(record => record.threadId === deleted)?.deleted, true);
    f.setAssociation("binding-3");
    f.pages.set(peer, { ...f.pages.get(peer), association: "binding-3" });
    const beforeFailure = await f.service.store.read();
    f.pages.set(peer, undefined);
    const portService = new AunThreadService(new AunThreadStore(f.path), {
      plugin: () => "workbuddy", association: () => "binding-3", send: async () => {},
      nativeRecent: async () => { throw new Error("桌面目录暂不可用"); },
    });
    await assert.rejects(portService.options(context, {}), /桌面目录暂不可用/);
    assert.deepEqual(await portService.store.read(), beforeFailure);
  } finally {
    await f.close();
  }
});

test("AUN 原生投影无 Peer 不读取桌面目录，guard 失败不写入，非法快照拒绝", async () => {
  const f = await fixture();
  try {
    const before = f.recentCalls;
    await f.service.options({ self }, {});
    assert.equal(f.recentCalls, before);
    await assert.rejects(f.service.options({ self, peer }, {}, { guard: () => { throw new Error("关联已变更"); } }), /关联已变更/);
    assert.deepEqual((await f.service.store.read()).records, []);
    await writeFile(f.path, JSON.stringify({ schemaVersion: 1, records: [{ self, peer, threadId: "thread-1794473502577-6332-0e1d", sessionId: "x", name: "x", nameUpdatedAt: 1, label: null, topicStatus: "pending", createdAt: 1, lastActiveAt: 1, generation: 0, deleted: false, summaries: [], messages: [], nativeProjection: true }], receipts: [] }));
    await assert.rejects(f.service.store.read(), { code: "THREAD_STORE_CORRUPT" });
  } finally {
    await f.close();
  }
});

test("话题菜单将授权 guard 传入原生投影事务", async () => {
  const f = await fixture();
  try {
    await assert.rejects(threadMenu(f.service, { type: "menu.options", name: "topic", args: {} }, { self, peer }, {
      guard: () => { throw new Error("授权关系已变化"); },
    }), /授权关系已变化/);
    assert.deepEqual((await f.service.store.read()).records, []);
  } finally {
    await f.close();
  }
});

test("Claude 成功绑定复用 App 原话题，保留题名、逻辑会话和全部本地内容", async () => {
  const f = await claudeFixture();
  try {
    const context = { self, peer, threadId: appThread };
    const original = await f.service.register(context, { name: "App 项目话题", message: {
      msgId: "app-first", dir: "in", from: peer, to: self, time: claudeBoundAt, timestamp: Date.parse(claudeBoundAt), msgType: "text", content: "开始项目",
    } });
    await f.service.execute(["summary", "set", appThread, "已建立项目", "--name", "-"], context);
    await f.service.setField(context, appThread, "label", "工程");
    await f.service.setField(context, appThread, "topicStatus", "archived");
    const before = (await f.service.store.read()).records[0];
    f.setBindings([claudeBinding()]);
    await f.service.refresh(self);
    const after = (await f.service.store.read()).records[0];
    const { nativeProjection, agentPlugin, agentSessionId, agentSessionUpdatedAt, nativeAssociation, nativeTitle, ...retained } = after;
    assert.deepEqual(retained, before);
    assert.deepEqual({ nativeProjection, agentPlugin, agentSessionId, agentSessionUpdatedAt, nativeAssociation, nativeTitle }, {
      nativeProjection: true, agentPlugin: "cc-tunnel", agentSessionId: claudeSession, agentSessionUpdatedAt: Date.parse(claudeBoundAt), nativeAssociation: claudeAssociatedAt, nativeTitle: "",
    });
    f.sessions.push({ id: claudeSession, title: "Claude 自动标题", updatedAt: claudeBoundAt });
    const entries: any[] = await f.service.options(context, { archived: "all" });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].value, appThread);
    assert.equal(entries[0].label, "App 项目话题");
    assert.equal(entries[0].agentSessionId, claudeSession);
    assert.equal((await f.make().store.read()).records[0].sessionId, original.sessionId);
    assert.equal((await f.make().options(context, { archived: "all" })).length, 1);
  } finally { await f.close(); }
});

test("Claude 多个 App 话题绑定不同原生会话，缺失目录记录也沿用原 threadId", async () => {
  const f = await claudeFixture();
  try {
    const otherThread = "thread-1794473502579-6332-0e1d";
    const otherSession = "6f616b8f-d31d-4d63-b67e-4bbcb90bc2a2";
    f.setBindings([claudeBinding({ name: "恢复的甲话题" }), claudeBinding({ source: JSON.stringify(["aun", self, "", peer, otherThread]), sessionId: otherSession, name: "恢复的乙话题" })]);
    f.sessions.push({ id: claudeSession, title: "Claude 甲", updatedAt: claudeBoundAt }, { id: otherSession, title: "Claude 乙", updatedAt: claudeBoundAt });
    const entries: any[] = await f.service.options({ self, peer }, {});
    assert.deepEqual(entries.map(item => [item.value, item.agentSessionId, item.label]).sort(), [
      [appThread, claudeSession, "恢复的甲话题"], [otherThread, otherSession, "恢复的乙话题"],
    ].sort());
    assert.deepEqual(await f.make().options({ self, peer }, {}), entries);
  } finally { await f.close(); }
});

test("Claude 删除重建仅接纳当前运行来源，忽略旧 wire 和未知运行来源", async () => {
  const f = await claudeFixture();
  try {
    const context = { self, peer, threadId: appThread };
    await f.service.register(context, { name: "旧话题" });
    await f.service.remove(context, appThread, false);
    const fresh = await f.service.register(context, { name: "重建话题" });
    assert.match(fresh.runtimeThreadId!, /^aun-runtime-/);
    f.setBindings([claudeBinding()]);
    await f.service.refresh(self);
    assert.equal((await f.service.store.read()).records[0].nativeProjection, undefined);
    const source = (id: string) => JSON.stringify(["aun", self, "", peer, id]);
    f.setBindings([claudeBinding({ source: source("aun-runtime-11111111-1111-4111-8111-111111111111") })]);
    await f.service.refresh(self);
    assert.equal((await f.service.store.read()).records.length, 1);
    f.setBindings([claudeBinding({ source: source(fresh.runtimeThreadId!) })]);
    await f.service.refresh(self);
    const after = (await f.service.store.read()).records;
    assert.equal(after.length, 1);
    assert.equal(after[0].threadId, appThread);
    assert.equal(after[0].sessionId, fresh.sessionId);
    assert.equal(after[0].agentSessionId, claudeSession);
    assert.equal(after[0].name, "重建话题");
  } finally { await f.close(); }
});

test("Claude 当前及退役原生任务不被宿主绑定重新提升，改绑后仍排除旧任务", async () => {
  const f = await claudeFixture();
  try {
    const context = { self, peer, threadId: appThread };
    const original = await f.service.register(context, { name: "原生任务" });
    await f.service.bindNativeTask(original, { agentPlugin: "cc-tunnel", association: claudeAssociatedAt,
      state: "ready", sessionId: claudeSession }, () => {});
    f.setBindings([claudeBinding()]);
    await f.service.refresh(self);
    assert.equal((await f.service.store.read()).records[0].nativeProjection, undefined);
    f.setBindings([]);
    await f.service.remove(context, appThread, false);
    const fresh = await f.service.register(context, { name: "重建后的任务" });
    assert.equal(fresh.nativeTask, undefined);
    assert.equal(fresh.retired?.[0].nativeTask?.sessionId, claudeSession);
    const binding = claudeBinding({ source: JSON.stringify(["aun", self, "", peer, fresh.runtimeThreadId]) });
    for (const association of [claudeAssociatedAt, "2026-11-23T06:00:01.000Z"]) {
      f.setAssociation(association);
      f.setBindings([binding]);
      await f.service.refresh(self);
      assert.equal((await f.service.store.read()).records[0].nativeProjection, undefined);
    }
    const newSession = "6f616b8f-d31d-4d63-b67e-4bbcb90bc2a9";
    f.setBindings([{ ...binding, sessionId: newSession }]);
    await f.service.refresh(self);
    assert.equal((await f.service.store.read()).records[0].agentSessionId, newSession);
  } finally { await f.close(); }
});

test("Claude 首条回复前目录已投影时，只退役空投影并回到 App 原话题", async () => {
  const f = await claudeFixture();
  try {
    f.sessions.push({ id: claudeSession, title: "创建中的 Claude 会话", updatedAt: claudeBoundAt });
    const early: any[] = await f.service.options({ self, peer }, {});
    const projected = (await f.service.store.read()).records.find(record => record.threadId === early[0].value)!;
    await f.service.register({ self, peer, threadId: appThread }, { name: "App 已建话题" });
    f.setBindings([claudeBinding()]);
    const merged: any[] = await f.service.options({ self, peer }, {});
    assert.deepEqual(merged.map(item => [item.value, item.agentSessionId, item.label]), [[appThread, claudeSession, "App 已建话题"]]);
    const tombstone = (await f.service.store.read()).records.find(record => record.threadId === projected.threadId)!;
    assert.equal(tombstone.deleted, true);
    assert.equal(tombstone.generation, projected.generation + 1);
    assert.equal(tombstone.retired?.[0].sessionId, projected.sessionId);
    assert.equal(f.retired[0].threadId, projected.threadId);
    assert.throws(() => f.service.runtime.begin(projected), { code: "INVALID_STATE" });
    await assert.rejects(f.service.query({ self, peer }, projected.threadId), { code: "TOPIC_NOT_FOUND" });
    assert.equal((await f.make().options({ self, peer }, {})).length, 1);
    assert.equal(f.retired.length, 1);
  } finally { await f.close(); }
});

test("Claude 同会话已有历史、用户修改、执行中或墓碑时拒绝自动合并", async () => {
  const cases: Array<[string, (service: AunThreadService, record: ThreadRecord) => Promise<void> | void]> = [
    ["历史消息", (service, record) => service.append(record, { msgId: "used", dir: "in", from: peer, to: self, time: claudeBoundAt, timestamp: Date.parse(claudeBoundAt), msgType: "text", content: "保留历史" })],
    ["摘要", async (service, record) => { await service.execute(["summary", "set", record.threadId, "保留摘要", "--name", "-"], { self, peer }); }],
    ["本地改名", async (service, record) => { await service.rename({ self, peer }, record.threadId, "我的标题"); }],
    ["分类", async (service, record) => { await service.setField({ self, peer }, record.threadId, "label", "我的分类"); }],
    ["状态", async (service, record) => { await service.setField({ self, peer }, record.threadId, "topicStatus", "closed"); }],
    ["执行中", (service, record) => { service.runtime.begin(record); }],
    ["已删除", async (service, record) => { await service.remove({ self, peer }, record.threadId, false); }],
  ];
  for (const [name, change] of cases) {
    const f = await claudeFixture();
    try {
      f.sessions.push({ id: claudeSession, title: "已有原生话题", updatedAt: claudeBoundAt });
      await f.service.options({ self, peer }, {});
      const projected = (await f.service.store.read()).records[0];
      await change(f.service, projected);
      await f.service.register({ self, peer, threadId: appThread }, { name: "App 新话题" });
      const before = await f.service.store.read();
      f.setBindings([claudeBinding()]);
      await assert.rejects(f.service.refresh(self), { code: "CONFLICT" }, name);
      assert.deepEqual(await f.service.store.read(), before, name);
    } finally { f.service.runtime.close(); await f.close(); }
  }
});

test("Claude 占位绑定、非法会话、旧代次和不可验证时间保持普通话题", async () => {
  const cases: Array<[string, Partial<ThreadBinding>, string?]> = [
    ["预建占位", { newSession: true }], ["非原生 UUID", { sessionId: "logical-session" }],
    ["旧代次", { updatedAt: "2026-11-23T05:59:59.000Z" }], ["非法绑定时间", { updatedAt: "invalid" }],
    ["非 ISO 绑定时间", { updatedAt: "2026-11-23" }], ["非法日历时间", { updatedAt: "2026-02-30T06:01:00.000Z" }],
    ["空代次", {}, ""], ["非 ISO 代次", {}, "binding-1"], ["非完整代次", {}, "2026-11-23"],
  ];
  for (const [name, overrides, association] of cases) {
    const f = await claudeFixture();
    try {
      if (association !== undefined) f.setAssociation(association);
      await f.service.register({ self, peer, threadId: appThread }, { name: "待连接话题" });
      f.setBindings([claudeBinding(overrides)]);
      await f.service.refresh(self);
      assert.equal((await f.service.store.read()).records[0].nativeProjection, undefined, name);
    } finally { await f.close(); }
  }
});

test("Claude 绑定来源限定同 AID 的私聊独立话题，仅提升已验证 Owner，其他 Peer 保持普通续聊", async () => {
  const f = await claudeFixture();
  try {
    const invalidSources: unknown[] = [
      ["aun", "else.agentid.cn", "", peer, appThread], ["aun", self, "group.agentid.cn", peer, appThread],
      ["other", self, "", peer, appThread], ["aun", self, "", peer, appThread, "extra"],
      ["aun", self, "", peer, 0], ["aun", self, "", 1, appThread], ["aun", self, "", "invalid peer", appThread],
      ["aun", self, "", peer, "invalid-thread"],
    ];
    f.setBindings(invalidSources.map(source => claudeBinding({ source: JSON.stringify(source) })));
    await f.service.refresh(self);
    assert.deepEqual((await f.service.store.read()).records, []);
    const otherPeer = "devproj.agentid.cn";
    f.setBindings([claudeBinding(), claudeBinding({ source: JSON.stringify(["aun", self, "", otherPeer, appThread]) })]);
    await f.service.refresh(self);
    assert.equal((await f.service.options({ self, peer }, {})).length, 1);
    assert.equal((await f.service.options({ self, peer: otherPeer }, {})).length, 1);
    const records = (await f.service.store.read()).records;
    assert.equal(records.length, 2);
    assert.equal(records.find(record => record.peer === peer)?.agentSessionId, claudeSession);
    assert.equal(records.find(record => record.peer === otherPeer)?.nativeProjection, undefined);
    await f.service.register({ self, peer: otherPeer, threadId: appThread }, { name: "继续普通消息", message: {
      msgId: "devproj-continue", dir: "in", from: otherPeer, to: self, time: claudeBoundAt, timestamp: Date.parse(claudeBoundAt), msgType: "text", content: "继续",
    } });
    assert.equal((await f.service.query({ self, peer: otherPeer }, `${otherPeer}/${appThread}`)).agentSessionId, null);
  } finally { await f.close(); }
});

test("Claude 主话题不提升为独立目录，其他插件不从宿主绑定推断原生 ID", async () => {
  const f = await claudeFixture();
  try {
    f.setBindings([claudeBinding({ source: JSON.stringify(["aun", self, "", peer, ""]) })]);
    assert.deepEqual(await f.service.options({ self, peer }, {}), []);
    assert.equal((await f.service.store.read()).records[0].threadId, mainTopicId(self, peer));
    assert.equal((await f.service.store.read()).records[0].nativeProjection, undefined);
    f.setAgentPlugin("codex-tunnel");
    f.setBindings([claudeBinding({ agentPlugin: "codex-tunnel" })]);
    await f.service.refresh(self);
    assert.equal((await f.service.store.read()).records.find(record => record.threadId === appThread)?.nativeProjection, undefined);
  } finally { await f.close(); }
});

test("Claude 已删除或已投影的话题不被旧绑定覆盖，预览不写入", async () => {
  const f = await claudeFixture();
  try {
    await f.service.register({ self, peer, threadId: appThread }, { name: "原始话题" });
    f.setBindings([claudeBinding()]);
    const before = await f.service.store.read();
    await f.service.refresh(self, false);
    assert.deepEqual(await f.service.store.read(), before);
    await f.service.refresh(self);
    f.setBindings([claudeBinding({ sessionId: "6f616b8f-d31d-4d63-b67e-4bbcb90bc2a2" })]);
    await f.service.refresh(self);
    assert.equal((await f.service.store.read()).records[0].agentSessionId, claudeSession);
    await f.service.remove({ self, peer }, appThread, false);
    const deleted = await f.service.store.read();
    await f.service.refresh(self);
    assert.deepEqual(await f.service.store.read(), deleted);
  } finally { await f.close(); }
});

test("Claude 拉取绑定过程中改绑时拒绝提交旧 scope", async () => {
  const f = await claudeFixture();
  try {
    await f.service.register({ self, peer, threadId: appThread }, { name: "安全保留" });
    f.setBindings([claudeBinding()]);
    const before = await f.service.store.read();
    f.beforeBindings(() => { f.setAssociation("2026-11-23T06:02:00.000Z"); });
    await assert.rejects(f.service.refresh(self), { code: "NOT_ALLOWED" });
    assert.deepEqual(await f.service.store.read(), before);
  } finally { await f.close(); }
});

test("Claude Owner 未确认不提升，拉取期间归属改变不提交旧映射", async () => {
  const f = await claudeFixture();
  try {
    await f.service.register({ self, peer, threadId: appThread }, { name: "普通话题" });
    f.setBindings([claudeBinding()]);
    f.setNativeOwner(undefined);
    await f.service.refresh(self);
    const before = await f.service.store.read();
    assert.equal(before.records[0].nativeProjection, undefined);
    f.setNativeOwner(peer);
    f.beforeBindings(() => { f.setNativeOwner("another.agentid.cn"); });
    await assert.rejects(f.service.refresh(self), { code: "NOT_ALLOWED" });
    assert.deepEqual(await f.service.store.read(), before);
  } finally { await f.close(); }
});

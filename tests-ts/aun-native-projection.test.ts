import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";
import { AunThreadService } from "../src-ts/plugins/aun/thread-service";
import { threadMenu } from "../src-ts/plugins/aun/thread-menu";
import { isTopicId } from "../src-ts/plugins/aun/thread-types";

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

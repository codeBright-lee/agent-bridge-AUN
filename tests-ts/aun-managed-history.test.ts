import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunThreadService } from "../src-ts/plugins/aun/thread-service";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";

const self = "doubao.agentid.cn", peer = "manager.agentid.cn", threadId = "thread-1794473502578-6332-0e1d";
const nativeTask = { agentPlugin: "doubao", association: "binding-1", state: "ready" as const, sessionId: "native-old" };
test("本机历史导入原子创建双方话题、去重并绑定已有原生任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-history-"));
  try {
    const service = new AunThreadService(new AunThreadStore(join(root, "threads.json")), { plugin: () => "doubao", association: () => "binding-1", send: async () => { throw new Error("不得发送"); } });
    const first = await service.importNativeTask({ self, peer, threadId }, "旧会话", nativeTask, () => {});
    const second = await service.importNativeTask({ self, peer, threadId }, "旧会话", nativeTask, () => {});
    assert.equal(first.sessionId, second.sessionId);
    const records = (await service.store.read()).records;
    assert.equal(records.length, 2);
    assert.deepEqual(records.find(r => r.self === self)?.nativeTask, nativeTask);
    assert.equal(records.find(r => r.self === peer)?.nativeTask, undefined);
    await assert.rejects(service.importNativeTask({ self, peer, threadId }, "错误改绑", { ...nativeTask, sessionId: "other" }, () => {}));
    await assert.rejects(service.importNativeTask({ self, peer, threadId: "thread-1794473502578-6332-0e1e" }, "撤权", nativeTask, () => { throw new Error("撤权"); }), /撤权/);
    assert.equal((await service.store.read()).records.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

import { Readable } from "node:stream";
import { AunPlugin } from "../src-ts/plugins/aun";
import { AunNativeTopics } from "../src-ts/plugins/aun/native-topics";
import type { PluginContext } from "../src-ts/plugin";

for (const binding of ["doubao", "dsh"]) test(`${binding} 桌面历史需管理认证，导入固定原生编号并阻止改绑`, async () => {
  const self = `${binding}.agentid.cn`;
  const root = await mkdtemp(join(tmpdir(), "managed-history-api-"));
  try {
    const calls: string[] = [];
    let selected = "", allowed = false, empty = true, invalidate: (() => void) | undefined;
    const plugin = new AunPlugin() as any;
    const context = {
      managementActor: () => allowed ? { id: "local" } : undefined,
      pluginStatus: () => "ready",
      listPluginAbilities: async () => ["recent", "switch", "read", "run"].map(action => ({ path: `agent/task/${action}` })),
      callPluginAbility: async (id: string, path: string, params: any) => {
        assert.equal(id, binding);
        calls.push(path);
        if (path.endsWith("recent")) return { sessions: [{ id: "native-old", title: "昨天的讨论" }], scope: "sidebar", complete: false, missingReasons: ["仅可见目录"], readAt: new Date().toISOString() };
        if (path.endsWith("switch")) { selected = params.sessionId; return { sessionId: selected, title: "昨天的讨论" }; }
        if (path.endsWith("read")) {
          assert.equal(selected, params.sessionId);
          invalidate?.();
          return { session: { id: selected, title: "昨天的讨论" }, turns: empty ? [] : [{ role: "user", text: "昨天" }, { role: "assistant", text: "回答" }], scope: "sidebar", complete: false, missingReasons: ["已加载内容"], readAt: new Date().toISOString() };
        }
        throw new Error("不得发送任务");
      },
    } as unknown as PluginContext;
    Object.assign(plugin, { context, acceptingMessages: true, bindings: { [self]: binding, [peer]: "manager" }, bindingTimes: { [self]: "d1", [peer]: "m1" },
      nativeTopics: new AunNativeTopics(context), threads: new AunThreadService(new AunThreadStore(join(root, "threads.json")), { plugin: () => binding, association: () => "d1", send: async () => {} }) });
    plugin.clients.set(self, { client: {} }); plugin.clients.set(peer, { client: {} });
    const argv = ["desktop-history", "list", peer, self];
    const request = Object.assign(Readable.from([JSON.stringify({ protocolVersion: 1, argv })]), { socket: { remoteAddress: "127.0.0.1" } });
    let body: any;
    const response = { statusCode: 0, setHeader() {}, end(text: string) { body = JSON.parse(text); } };
    await plugin.runCommand(request, response);
    assert.equal(response.statusCode, 403);
    assert.equal(body.data.code, "MANAGEMENT_AUTH_REQUIRED");
    assert.deepEqual(calls, []);
    allowed = true;
    const listed = (await plugin.executeCommand(argv)).data;
    const repeated = (await plugin.executeCommand(argv)).data;
    assert.equal(listed.sessions[0].threadId, repeated.sessions[0].threadId);
    assert.deepEqual(calls, ["agent/task/recent", "agent/task/recent"]);
    assert.equal((await plugin.threads.store.read()).records.length, 0);
    const id = listed.sessions[0].threadId;
    await assert.rejects(plugin.executeCommand(["desktop-history", "read", peer, self, id]), /没有可读取的对话正文/);
    assert.equal((await plugin.threads.store.read()).records.length, 0);
    empty = false;
    const history = (await plugin.executeCommand(["desktop-history", "read", peer, self, id])).data;
    assert.equal(history.sessionId, "native-old");
    assert.deepEqual(history.turns.map((turn: any) => turn.role), ["user", "assistant"]);
    const records = (await plugin.threads.store.read()).records;
    assert.equal(records.length, 2);
    assert.equal(records.find((record: any) => record.self === self).nativeTask.sessionId, "native-old");
    invalidate = () => { plugin.bindingTimes[self] = "d2"; };
    await assert.rejects(plugin.executeCommand(["desktop-history", "read", peer, self, id]), /关联/);
    assert.equal((await plugin.threads.store.read()).records.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("原生历史导入限制正文体积并明确标注截断，不执行任务", async () => {
  const context = {
    listPluginAbilities: async () => ["switch", "read"].map(action => ({ path: `agent/task/${action}` })),
    callPluginAbility: async (_id: string, path: string, params: any) => path.endsWith("switch") ? { sessionId: params.sessionId, title: "长历史" }
      : { session: { id: params.sessionId, title: "长历史" }, turns: Array.from({ length: 100 }, () => ({ role: "assistant", text: "长".repeat(60_000) })),
        scope: "sidebar", complete: true, missingReasons: [], readAt: new Date().toISOString() },
  } as unknown as PluginContext;
  const topics = new AunNativeTopics(context);
  const result = await topics.loadHistory({ agentPlugin: "doubao", providerAid: self, callerAid: peer, association: "d1" }, "old", new AbortController().signal, () => {}, () => {});
  assert.equal(result.complete, false);
  assert.ok(result.missingReasons.some(reason => reason.includes("仅导入")));
  assert.ok(Buffer.byteLength(JSON.stringify(result.turns)) < 600 * 1024);
  assert.ok(result.turns.length > 0 && result.turns.length < 100);
});

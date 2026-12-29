import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../installer/node/common";
import { DesktopAcp } from "../installer/node/desktop-acp";

const peerAid = "doubao.agentid.cn", selfAid = "manager.agentid.cn", threadId = "thread-1794473502578-6332-0e1d";
test("ACP 单 Agent 初始化仅查询目标目录，不被其他 Agent 历史阻塞", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-history-scope-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const calls: string[] = [];
    const chat = { run: async (operation: string, input: any) => {
      calls.push(operation);
      if (operation === "chat-list") {
        assert.deepEqual(input, { peerAid }, "探测单个 Agent 不得遍历其他 Agent 的目录");
        return { bridgeAid: selfAid, agents: [{ aid: peerAid }] };
      }
      assert.equal(operation, "chat-create");
      assert.equal(input.peerAid, peerAid);
      return { bridgeAid: selfAid, thread: { selfAid, peerAid, threadId, binding: "doubao" } };
    } };
    const result = await new DesktopAcp(chat, context, peerAid).request("session/new");
    assert.match(result.sessionId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(calls, ["chat-list", "chat-create"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ACP 两次列目录稳定去重，加载回放双方历史，续聊使用原话题并拒绝改绑", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-history-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const calls: Array<{ operation: string; input: any }> = [];
    let bindingTime = "d1";
    const thread = () => ({ selfAid, peerAid, threadId, name: "昨天的会话", binding: "doubao", bindingTime, managerTime: "m1" });
    const chat = { run: async (operation: string, input: any) => {
      calls.push({ operation, input });
      if (operation === "chat-list") return { bridgeAid: selfAid, agents: [{ aid: peerAid, binding: "doubao", bindingTime, managerTime: "m1", threads: [{ threadId, name: "昨天的会话", nativeSessionId: "native-old", updatedAt: 1000 }] }] };
      if (operation === "chat-import") return { bridgeAid: selfAid, thread: thread() };
      if (operation === "chat-read") return { thread: thread(), messages: input.batchId ? [
        { id: input.batchId, role: "user", text: "继续", status: "completed" },
        { id: input.batchId + ":reply", role: "assistant", text: "接着昨天" },
      ] : [{ id: "u1", role: "user", text: "昨天的问题" }, { id: "a1", role: "assistant", text: "昨天的回答" }], pending: false };
      if (operation === "chat-send") return { outcomes: input.targets.map((target: any) => ({ ...target, status: "completed" })) };
      throw new Error("不应新建任务：" + operation);
    } };
    const acp = new DesktopAcp(chat, context, peerAid, { pollMs: 1, stderr: () => {} });
    const initialized = await acp.request("initialize", { protocolVersion: 1 });
    assert.deepEqual(initialized.agentCapabilities.sessionCapabilities, { list: {} });
    const first = await acp.request("session/list", { cwd: root });
    const second = await acp.request("session/list", { cwd: root });
    assert.equal(first.sessions.length, 1);
    assert.equal(first.sessions[0].sessionId, second.sessions[0].sessionId);
    assert.equal(first.sessions[0].title, "昨天的会话");
    assert.ok(!calls.some(call => call.operation !== "chat-list"));
    const sessionId = first.sessions[0].sessionId, updates: any[] = [];
    await acp.request("session/load", { sessionId }, update => updates.push(update));
    assert.deepEqual(updates.map(item => [item.params.update.sessionUpdate, item.params.update.content.text]), [
      ["user_message_chunk", "昨天的问题"], ["agent_message_chunk", "昨天的回答"],
    ]);
    await acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "继续" }] });
    assert.deepEqual(calls.find(call => call.operation === "chat-send")?.input.targets, [{ peerAid, threadId }]);
    bindingTime = "d2";
    await assert.rejects(acp.request("session/load", { sessionId }), /关联/);
    const other = new DesktopAcp(chat, context, "workbuddy.agentid.cn");
    await assert.rejects(other.request("session/load", { sessionId }), /关联/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ACP 目录分页不会覆盖旧批次映射，下一页目录变更需重新刷新", async () => {
  const { randomUUID } = await import("node:crypto");
  const { saveJson, readJson } = await import("../installer/node/common");
  const root = await mkdtemp(join(tmpdir(), "acp-history-pages-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const entries = Array.from({ length: 103 }, () => ({ threadId: "thread-" + randomUUID(), name: "旧会话", updatedAt: 1 }));
    const chat = { run: async (operation: string) => {
      assert.equal(operation, "chat-list");
      return { bridgeAid: selfAid, agents: [{ aid: peerAid, binding: "doubao", bindingTime: "d1", managerTime: "m1", threads: entries }] };
    } };
    const acp = new DesktopAcp(chat, context, peerAid);
    const oldId = randomUUID(), old = { schemaVersion: 1, sessionId: oldId, selfAid, peerAid, threadId: entries[0].threadId,
      binding: "doubao", bindingTime: "d1", managerTime: "m1", pending: { kept: "原批次凭证" } };
    const file = join(acp.root, oldId + ".json");
    await saveJson(file, old);
    const first = await acp.request("session/list", { cwd: root });
    const second = await acp.request("session/list", { cwd: root, cursor: first.nextCursor });
    assert.equal(first.sessions.length, 100);
    assert.equal(second.sessions.length, 3);
    assert.equal(second.nextCursor, undefined);
    assert.equal(new Set([...first.sessions, ...second.sessions].map(item => item.sessionId)).size, 103);
    assert.ok([...first.sessions, ...second.sessions].some(item => item.sessionId === oldId));
    assert.deepEqual(await readJson(file), old);
    entries[0].name = "目录已更新";
    await assert.rejects(acp.request("session/list", { cwd: root, cursor: first.nextCursor }), /已变化/);
    await assert.rejects(acp.request("session/list", { cwd: root, cursor: "invalid" }), /参数/);
    const group = new DesktopAcp(chat, context, [peerAid, "workbuddy.agentid.cn"]);
    assert.equal((await group.request("initialize", { protocolVersion: 1 })).agentCapabilities.sessionCapabilities, undefined);
    await assert.rejects(group.request("session/list", { cwd: root }), /独立 Agent/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

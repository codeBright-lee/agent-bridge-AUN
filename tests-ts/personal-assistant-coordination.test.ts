import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCoordinator } from "../src-ts/plugins/personal-assistant/coordination";
import { AunPeerMessagingStore } from "../src-ts/plugins/aun/peer-messaging";
import { executeTool } from "../src-ts/plugins/personal-assistant/tools";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "pa-coordination-"));
  const store = await AunPeerMessagingStore.open(join(dir, "requests.json"));
  const sent: unknown[] = [];
  const peerMessaging = { send: (input: Parameters<typeof store.send>[0]) => store.send(input, async params => { sent.push(params); return { status: "completed" }; }), query: store.query.bind(store) };
  return { store, peerMessaging, sent, coordinator: createCoordinator({ selfAid: "self.agentid.cn", allowedAgents: [{ id: "worker", aids: ["worker.agentid.cn"] }], ...{ peerMessaging } }), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("派活只允许白名单内匹配的 Agent 与 AID", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.coordinator.dispatch({ agentId: "other", aid: "worker.agentid.cn", task: "工作" }), /白名单/);
    await assert.rejects(f.coordinator.dispatch({ agentId: "worker", aid: "other.agentid.cn", task: "工作" }), /白名单/);
    assert.equal(f.sent.length, 0);
  } finally { await f.cleanup(); }
});

test("使用AUN端口直接派活，发送成功只表示pending且返回本地关联标识", async () => {
  const f = await fixture();
  try {
    const result = await f.coordinator.dispatch({ agentId: "worker", aid: "worker.agentid.cn", task: "检查今日工作" });
    assert.equal(result.status, "pending");
    assert.match(result.threadId, /^task-/);
    assert.deepEqual(f.sent, [{ to: "worker.agentid.cn", encrypt: true, payload: { type: "text", text: "检查今日工作", thread_id: result.threadId } }]);
    const status = await f.coordinator.getStatus({ aid: "worker.agentid.cn", threadId: result.threadId });
    assert.equal(status.status, "pending");
    assert.equal(status.historyScope, "local");
    await assert.rejects(f.coordinator.getStatus({ aid: "other.agentid.cn", threadId: result.threadId }), /不存在/);
    assert.equal(f.sent.length, 1);
  } finally { await f.cleanup(); }
});

test("普通对端回复只记录本地历史，不解析文字为完成，不重发", async () => {
  const f = await fixture();
  try {
    const task = await f.coordinator.dispatch({ agentId: "worker", aid: "worker.agentid.cn", task: "检查状态" });
    await f.store.accept("self.agentid.cn", { from: "worker.agentid.cn", to: "self.agentid.cn", encrypted: true, payload: { type: "text", text: "检查已经完成", thread_id: task.threadId } });
    const status = await f.coordinator.getStatus({ aid: task.aid, threadId: task.threadId });
    assert.equal(status.status, "pending");
    assert.equal(status.historyScope, "local");
    assert.equal(status.history.length, 1);
    assert.equal(f.sent.length, 1);
  } finally { await f.cleanup(); }
});

test("工具继续核对当前可调用状态和真实 AID 绑定", async () => {
  const f = await fixture();
  try {
    const management = { listAgents: async () => [{ id: "worker", aids: ["worker.agentid.cn"], callable: true }] } as never;
    const runtime = { selfAid: "self.agentid.cn", peerMessaging: f.peerMessaging };
    const remote = await executeTool("coordination_dispatch", { agentId: "worker", aid: "other.agentid.cn", task: "派活" }, management, [], runtime) as { status: string; next: string };
    assert.equal(remote.status, "not_dispatched");
    assert.match(remote.next, /ability_discover/);
    await assert.rejects(executeTool("coordination_dispatch", { agentId: "other", aid: "worker.agentid.cn", task: "派活" }, management, [], runtime), /不可派活/);
    const dispatched = await executeTool("coordination_dispatch", { agentId: "worker", aid: "worker.agentid.cn", task: "派活" }, management, [], runtime) as { threadId: string };
    const status = await executeTool("coordination_status", { aid: "worker.agentid.cn", threadId: dispatched.threadId }, management, [], { ...runtime }) as { historyScope: string };
    assert.equal(status.historyScope, "local");
  } finally { await f.cleanup(); }
});

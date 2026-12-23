import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Api } from "../installer/node/common";
import { paths } from "../installer/node/common";
import { DesktopChat } from "../installer/node/desktop-chat";
import { DesktopAcp } from "../installer/node/desktop-acp";

for (const mode of ["interrupt", "failure", "completed-race", "delayed-final"] as const) test(`ACP Steer ${mode}：核对原请求且不重发原正文`, async () => {
  const root = await mkdtemp("/tmp/desktop-steering-");
  const self = "bridge.agentid.cn", peer = "doubao.agentid.cn";
  const thread = { threadId: "thread-" + randomUUID(), peer, name: "Steer 验证", createdAt: Date.now() };
  const records = new Map<string, any>(), sent: any[] = [];
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let interrupted = 0, queriesAfterAck = 0;
  const api: Api = {
    request: async <T>() => ({ bindings: { [self]: "manager", [peer]: "doubao" }, bindingTimes: { [self]: "manager-one", [peer]: "doubao-one" } }) as T,
    command: async <T>(argv: string[]) => {
      const option = (name: string) => argv[argv.indexOf("--" + name) + 1];
      if (argv[0] === "thread") return { data: argv[1] === "list" ? { threads: [thread] } : { ...thread, messages: [] } } as T;
      if (argv[1] === "send") {
        const record = { selfAid: self, peerAid: peer, requestId: randomUUID(), status: sent.length ? "completed" : "pending",
          payload: { type: "text", text: option("text"), thread_id: option("thread") }, replies: [] as any[] };
        if (sent.length) record.replies.push({ payload: { type: "text", role: "reply", request_id: record.requestId, thread_id: thread.threadId, text: "已按补充继续" }, receivedAt: Date.now() });
        records.set(record.requestId, record); sent.push(record);
        return { data: { record } } as T;
      }
      if (argv[1] === "interrupt") {
        const original = records.get(argv[2]);
        assert.ok(original);
        assert.equal(option("thread"), thread.threadId);
        interrupted++;
        if (mode === "failure") throw new Error("远端中断失败");
        original.status = mode === "delayed-final" ? "pending" : "completed";
        if (mode !== "delayed-final") original.replies.push({ payload: { type: "text", role: "reply", request_id: original.requestId, thread_id: thread.threadId, text: "本轮已中断" }, receivedAt: Date.now() });
        if (mode === "completed-race") throw new Error("原任务恰好已完成");
        const acknowledgement = randomUUID();
        return { data: { record: { selfAid: self, peerAid: peer, requestId: acknowledgement, status: "completed",
          payload: { type: "text", text: "", thread_id: thread.threadId, task_interrupt: { requestId: original.requestId } },
          replies: [{ payload: { type: "text", role: "reply", thread_id: thread.threadId, request_id: acknowledgement, text: JSON.stringify({ requestId: original.requestId, sessionId: "123", interrupted: true }) } }] } } } as T;
      }
      assert.equal(argv[1], "query");
      const record = records.get(argv[2]); assert.ok(record);
      if (mode === "delayed-final" && interrupted && ++queriesAfterAck >= 2) {
        record.status = "completed";
        record.replies = [{ payload: { type: "text", role: "reply", request_id: record.requestId, thread_id: thread.threadId, text: "本轮已中断" }, receivedAt: Date.now() }];
      }
      markStarted();
      return { data: { record } } as T;
    },
  };
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "local"), TMPDIR: root });
    const service = new DesktopAcp(new DesktopChat(api, context), context, peer, { pollMs: 1, stderr: () => {} });
    const { sessionId } = await service.request("session/new");
    const first = service.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "原来的任务" }] });
    const cancelled = first.then(result => { assert.equal(result.stopReason, "end_turn"); }, error => { assert.match(String(error), /中断|取消/); });
    await started;
    await Promise.all([service.request("session/cancel", { sessionId }), service.request("session/cancel", { sessionId })]);
    await cancelled;
    assert.equal(interrupted, 1, "不能只取消本地查询，必须中断远端原请求");
    if (mode === "failure") {
      await assert.rejects(service.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "不能覆盖失败中断" }] }), /原批次未完成/);
      assert.equal(sent.length, 1);
      return;
    }
    await service.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "纠正：改为第二种方案" }] });
    assert.deepEqual(sent.map(record => [record.payload.thread_id, record.payload.text]), [
      [thread.threadId, "原来的任务"], [thread.threadId, "纠正：改为第二种方案"],
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ACP 多目标中断有成员不支持时，仍处理中断其他选中成员", async () => {
  const root = await mkdtemp("/tmp/desktop-steering-group-");
  const self = "bridge.agentid.cn", peers = ["workbuddy.agentid.cn", "doubao.agentid.cn"];
  const targets = peers.map(peerAid => ({ selfAid: self, peerAid, threadId: "thread-" + randomUUID(), binding: peerAid.split(".")[0] }));
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const interrupted: string[] = [];
  let batchId = "";
  const chat = { run: async (operation: string, input: any) => {
    if (operation === "chat-list") return { bridgeAid: self, agents: peers.map(aid => ({ aid })) };
    if (operation === "chat-create") return { bridgeAid: self, thread: targets.find(target => target.peerAid === input.peerAid) };
    if (operation === "chat-send") { batchId = input.batchId; return { results: targets.map(target => ({ ...target, status: "pending" })) }; }
    if (operation === "chat-interrupt") { interrupted.push(input.peerAid); if (input.peerAid === peers[0]) throw new Error("该成员不支持中断"); return { interrupted: true }; }
    assert.equal(operation, "chat-read");
    const thread = targets.find(target => target.peerAid === input.peerAid);
    if (batchId) started();
    return { thread, messages: batchId ? [{ id: batchId, role: "user", text: "原任务", status: "pending", streaming: true }] : [] };
  } };
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "local"), TMPDIR: root });
    const service = new DesktopAcp(chat, context, peers, { pollMs: 1, stderr: () => {} });
    const { sessionId } = await service.request("session/new");
    const running = service.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "原任务" }] });
    const cancelled = assert.rejects(running, /中断未确认/);
    await entered;
    await service.request("session/cancel", { sessionId });
    await cancelled;
    assert.deepEqual(interrupted, peers);
  } finally { await rm(root, { recursive: true, force: true }); }
});

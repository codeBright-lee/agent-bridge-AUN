import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { Api, paths, saveJson } from "../installer/node/common";
import { DesktopChat } from "../installer/node/desktop-chat";

const peer = "doubao.agentid.cn", peer2 = "dsh.agentid.cn", self = "bridge.agentid.cn";
class ChatApi implements Api {
  bindings: Record<string, string> = { [self]: "manager", [peer]: "doubao", [peer2]: "dsh" };
  bindingTimes: Record<string, string> = { [self]: "m1", [peer]: "d1", [peer2]: "d2" };
  threads = new Map<string, any>();
  records = new Map<string, any>();
  sent: any[] = [];
  mode = "completed";
  modeByPeer: Record<string, string> = {};
  polls = 0;
  chatCreates: string[] = [];
  async request<T>(path: string): Promise<T> {
    assert.equal(path, "/api/plugins/aun/identities");
    return { bindings: this.bindings, bindingTimes: this.bindingTimes } as T;
  }
  async command<T>(argv: string[]): Promise<T> {
    const option = (name: string) => argv[argv.indexOf("--" + name) + 1];
    assert.equal(option("self"), self);
    if (argv[0] === "thread") {
      if (argv[1] === "create") {
        const thread = { threadId: "thread-" + randomUUID(), peer: argv[2], name: option("name"), createdAt: Date.now() };
        this.chatCreates.push(argv[2]);
        this.threads.set(thread.threadId, thread); return { data: thread } as T;
      }
      if (argv[1] === "list") return { data: { threads: [...this.threads.values()].filter(thread => thread.peer === argv[2]) } } as T;
      const thread = this.threads.get(argv[2]); assert.ok(thread);
      return { data: { ...thread, messages: [] } } as T;
    }
    if (argv[1] === "send") {
      const target = option("to"), mode = this.modeByPeer[target] ?? this.mode;
      const record = { selfAid: self, peerAid: target, requestId: randomUUID(), status: mode === "unknown" ? "unknown" : "pending",
        payload: { type: "text", text: option("text"), thread_id: option("thread") } };
      this.sent.push(record); this.records.set(record.requestId, record);
      return { data: { record } } as T;
    }
    assert.equal(argv[1], "query"); this.polls++;
    const record = this.records.get(argv[2]); assert.ok(record);
    const mode = this.modeByPeer[record.peerAid] ?? this.mode;
    const status = mode === "streaming" ? this.polls < 3 ? "pending" : "completed" : mode === "plain" ? "pending" : mode;
    const progress = { payload: { type: "text", thread_id: record.payload.thread_id, request_id: record.requestId, text: "处理中。" }, receivedAt: Date.now() };
    return { data: { record: { ...record, status, replies: mode === "streaming" ? [progress, ...(status === "completed" ? [
      { payload: { type: "text", thread_id: record.payload.thread_id, request_id: record.requestId, text: "回复：" + record.payload.text }, receivedAt: Date.now() },
    ] : [])] : status === "completed" || mode === "plain" ? [
      { payload: { type: "text", thread_id: record.payload.thread_id, request_id: record.requestId, text: "回复：" + record.payload.text }, receivedAt: Date.now() },
    ] : [] } } } as T;
  }
}
async function fixture(work: (service: any, api: ChatApi, context: any, Type: any, stderr: string[]) => Promise<void>) {
  const { DesktopAcp } = require("../installer/node/desktop-acp");
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-acp-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const api = new ChatApi(), stderr: string[] = [];
    const service = new DesktopAcp(new DesktopChat(api, context), context, peer, { pollMs: 1, stderr: (text: string) => stderr.push(text) });
    await work(service, api, context, DesktopAcp, stderr);
  } finally { await rm(root, { recursive: true, force: true }); }
}
const call = (service: any, method: string, params: any = {}, notify: (message: any) => void = () => {}) => service.request(method, params, notify);

test("ACP 文本会话复用管理员聊天并在重启后恢复原话题", async () => fixture(async (service, api, context, Type) => {
  const initialized = await call(service, "initialize", { protocolVersion: 1 });
  assert.equal(initialized.protocolVersion, 1); assert.equal(initialized.agentCapabilities.loadSession, true);
  assert.equal(initialized.agentCapabilities.promptCapabilities.image, false);
  const created = await call(service, "session/new", { cwd: context.home, mcpServers: [] });
  assert.match(created.sessionId, /^[a-f0-9-]{36}$/);
  const notices: any[] = [];
  const result = await call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "第一轮" }] }, message => notices.push(message));
  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["回复：第一轮"]);
  assert.ok(notices.every(message => message.method === "session/update" && message.params.sessionId === created.sessionId));
  const restarted = new Type(new DesktopChat(api, context), { ...context, install: join(context.install, "v2") }, peer, { pollMs: 1 });
  await call(restarted, "session/load", { sessionId: created.sessionId, cwd: context.home, mcpServers: [] });
  const resumedNotices: any[] = [];
  await call(restarted, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "续聊" }] }, message => resumedNotices.push(message));
  assert.deepEqual(resumedNotices.map(message => message.params.update.content.text), ["回复：续聊"]);
  assert.equal(api.sent.length, 2); assert.equal(api.threads.size, 1);
  assert.equal(api.sent[0].payload.thread_id, api.sent[1].payload.thread_id);
}));

test("ACP 增量轮询携带原批次，不读取整段远端历史", async () => fixture(async (service) => {
  const created = await call(service, "session/new"), run = service.chat.run.bind(service.chat);
  let batchId: string | undefined, polls = 0;
  service.chat.run = async (operation: string, input: any) => {
    if (operation === "chat-send") batchId = input.batchId;
    if (operation === "chat-read" && batchId) { assert.equal(input.batchId, batchId); polls++; }
    return run(operation, input);
  };
  const notices: any[] = [];
  await call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "即时回复" }] }, message => notices.push(message));
  assert.ok(polls > 0);
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["回复：即时回复"]);
}));

test("ACP 不接受附件、空白或未知方法，绑定变更后不能恢复会话", async () => fixture(async (service, api, context, Type) => {
  const created = await call(service, "session/new");
  for (const prompt of [[{ type: "image", data: "x" }], [{ type: "resource", text: "x" }], [{ type: "text", text: " " }], []]) {
    await assert.rejects(call(service, "session/prompt", { sessionId: created.sessionId, prompt }), /文本|正文|附件/);
  }
  await assert.rejects(call(service, "unimplemented"), /方法|支持/);
  await assert.rejects(call(service, "session/load", { sessionId: "../outside" }), /会话/);
  api.bindingTimes[peer] = "rebound";
  const restarted = new Type(new DesktopChat(api, context), context, peer);
  await assert.rejects(call(restarted, "session/load", { sessionId: created.sessionId }), /关联|绑定/);
  assert.equal(api.sent.length, 0);
}));

test("ACP 只读取本批次结果，未知状态不会重发且阻止新一轮", async () => fixture(async (service, api, context, Type) => {
  const created = await call(service, "session/new");
  api.mode = "unknown";
  await assert.rejects(call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "状态不明" }] }), /未知|未确认/);
  const restarted = new Type(new DesktopChat(api, context), context, peer, { pollMs: 1 });
  await assert.rejects(call(restarted, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "不要重发" }] }), /未知|未确认/);
  assert.equal(api.sent.length, 1);
}));

test("ACP 同会话并发拒绝，取消仅停止等待并保留后台运行提示", async () => fixture(async (service, api, _context, _Type, stderr) => {
  const created = await call(service, "session/new"), notices: any[] = [];
  api.mode = "pending";
  const running = call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "慢任务" }] }, message => notices.push(message));
  while (api.polls < 1) await new Promise(resolve => setTimeout(resolve, 1));
  await assert.rejects(call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "并发" }] }), /正在|并发/);
  await call(service, "session/cancel", { sessionId: created.sessionId });
  await assert.rejects(running, /后台.*仍可能运行|仅.*等待/);
  assert.ok(stderr.some(line => /后台.*仍可能运行/.test(line)));
  assert.equal(notices.length, 0); assert.equal(api.sent.length, 1);
  await assert.rejects(call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "下一轮" }] }), /未完成|仍在|等待/);
  assert.equal(api.sent.length, 1);
}));

test("ACP stdio 逐行响应并拒绝超限输入，stdout 只有 JSONRPC", async () => fixture(async (service) => {
  const { runDesktopAcp } = require("../installer/node/desktop-acp");
  const input = new PassThrough(), output = new PassThrough(); let stdout = "";
  output.on("data", data => stdout += data);
  const running = runDesktopAcp(service, input, output);
  input.write("{错误 JSON}\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write("x".repeat(1024 * 1024 + 1) + "\n");
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "unknown", params: {} }) + "\n");
  await running;
  const frames = stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.ok(frames.every(frame => frame.jsonrpc === "2.0"));
  assert.equal(frames.find(frame => frame.id === 1)?.result.protocolVersion, 1);
  assert.equal(frames.find(frame => frame.id === 2)?.error.code, -32601);
  assert.ok(frames.some(frame => frame.error?.code === -32700));
  assert.ok(frames.some(frame => /1 MiB/.test(frame.error?.message ?? "")));
  assert.equal(frames.filter(frame => frame.id === undefined).length, 0);
}));


test("ACP 分次查询只追加本批次新增回复，载入已完成未知批次不重发", async () => fixture(async (service, api, context, Type) => {
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  api.mode = "streaming";
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "分次回复" }] }, message => notices.push(message));
  assert.equal(api.polls, 3);
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["处理中。", "回复：分次回复"]);
  api.mode = "unknown";
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "核对原批次" }] }), /未知/);
  api.mode = "completed";
  const restarted = new Type(new DesktopChat(api, context), context, peer, { pollMs: 1 });
  const recovered: any[] = [];
  await call(restarted, "session/load", { sessionId }, message => recovered.push(message));
  assert.deepEqual(recovered.map(message => message.params.update.content.text), ["回复：核对原批次"]);
  assert.equal(api.sent.length, 2, "重新载入只查询，不重复发送未知批次");
  await call(restarted, "session/prompt", { sessionId, prompt: [{ type: "text", text: "核对后新消息" }] });
  assert.equal(api.sent.length, 3);
}));

test("ACP 映射按状态目录及目标身份隔离，管理员变化拒绝恢复", async () => fixture(async (service, api, context, Type) => {
  const { sessionId } = await call(service, "session/new");
  const elsewhere = new Type(new DesktopChat(api, context), { ...context, state: join(context.state, "other") }, peer);
  assert.notEqual(elsewhere.root, service.root);
  await assert.rejects(call(elsewhere, "session/load", { sessionId }), /映射/);
  const anotherPeer = new Type(new DesktopChat(api, context), context, "dsh.agentid.cn");
  await assert.rejects(call(anotherPeer, "session/load", { sessionId }), /关联/);
  api.bindingTimes[self] = "manager-rebound";
  await assert.rejects(call(service, "session/load", { sessionId }), /关联|身份/);
  assert.equal(api.sent.length, 0);
}));

test("ACP stdio 可在待处理 prompt 期间接收取消通知", async () => fixture(async (service, api) => {
  const { runDesktopAcp } = require("../installer/node/desktop-acp");
  const { sessionId } = await call(service, "session/new");
  api.mode = "pending";
  const input = new PassThrough(), output = new PassThrough(), frames: any[] = [];
  output.on("data", data => frames.push(...String(data).trim().split("\n").map(line => JSON.parse(line))));
  const running = runDesktopAcp(service, input, output);
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "等待取消" }] } }) + "\n");
  while (api.polls < 1) await new Promise(resolve => setTimeout(resolve, 1));
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }) + "\n");
  while (!frames.some(frame => frame.id === 5)) await new Promise(resolve => setTimeout(resolve, 1));
  input.end(); await running;
  const response = frames.find(frame => frame.id === 5);
  assert.equal(response.error.code, -32001);
  assert.match(response.error.message, /后台.*仍可能运行/);
  assert.equal(response.result, undefined); assert.equal(api.sent.length, 1);
}));

test("ACP stdio 拒绝非对象参数，启动仅接受本机有效端口", async () => fixture(async (service, _api, context) => {
  const { runDesktopAcp, desktopAcpMain } = require("../installer/node/desktop-acp");
  const input = new PassThrough(), output = new PassThrough(); let stdout = "";
  output.on("data", data => stdout += data);
  const running = runDesktopAcp(service, input, output);
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/new", params: null }) + "\n");
  await running;
  assert.equal(JSON.parse(stdout).error.code, -32602);
  await saveJson(join(context.state, "daemon-address.json"), { host: "other.example.cn", port: 1234 });
  await assert.rejects(desktopAcpMain(context, ["--peer", peer]), /本机/);
  await saveJson(join(context.state, "daemon-address.json"), { host: "127.0.0.1", port: 0 });
  await assert.rejects(desktopAcpMain(context, ["--peer", peer]), /端口/);
}));

test("ACP 多目标保持独立 thread，聚合回复带 AID 且消息不串发", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1 });
  const created = await call(service, "session/new"), notices: any[] = [];
  await call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "分别回复" }] }, message => notices.push(message));
  assert.deepEqual(api.chatCreates.sort(), [peer, peer2].sort());
  assert.equal(api.threads.size, 2);
  assert.equal(api.sent.length, 2);
  assert.notEqual(api.sent[0].payload.thread_id, api.sent[1].payload.thread_id);
  assert.ok(api.sent.every(record => record.payload.text === "分别回复"));
  const replies = notices.map(message => message.params.update.content.text);
  assert.ok(replies.some(text => text.startsWith(`[${peer}] 回复：分别回复`)));
  assert.ok(replies.some(text => text.startsWith(`[${peer2}] 回复：分别回复`)));
}));

test("ACP 多目标部分未知不会阻塞其它回复、不会重发并可恢复原批次", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1 });
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  api.modeByPeer[peer] = "unknown";
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "部分结果" }] }, message => notices.push(message));
  assert.equal(api.sent.length, 2);
  assert.ok(notices.some(message => message.params.update.content.text.startsWith(`[${peer}]`)));
  assert.ok(notices.some(message => message.params.update.content.text.startsWith(`[${peer2}] 回复：`)));
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "部分结果" }] });
  assert.equal(api.sent.length, 2, "同正文重试只核对原批次");
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: `/to ${peer2}\n部分结果` }] }), /选择|原批次|未完成/);
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "新消息不能覆盖未知批次" }] }), /未知|未完成/);
  assert.equal(api.sent.length, 2);
  api.modeByPeer[peer] = "completed";
  const restarted = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1 });
  const recovered: any[] = [];
  await call(restarted, "session/load", { sessionId }, message => recovered.push(message));
  assert.deepEqual(recovered.map(message => message.params.update.content.text), [`[${peer}] 回复：部分结果`]);
  assert.equal(api.sent.length, 2, "恢复原批次只查询各自话题，不重复发送");
  await call(restarted, "session/prompt", { sessionId, prompt: [{ type: "text", text: "确认后继续" }] });
  assert.equal(api.sent.length, 4);
}));

test("ACP 多目标 /to 只选择组内Agent，拒绝无效目标和管理员", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1 });
  const created = await call(service, "session/new");
  await call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: `/to ${peer2}\n只发给第二个` }] });
  assert.equal(api.sent.length, 1); assert.equal(api.sent[0].peerAid, peer2); assert.equal(api.sent[0].payload.text, "只发给第二个");
  await assert.rejects(call(service, "session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "/to outsider.agentid.cn\\n拒绝越组" }] }), /目标|Agent|组/);
  const before = api.chatCreates.length;
  const manager = new Type(new DesktopChat(api, context), context, [self, peer]);
  await assert.rejects(call(manager, "session/new"), /管理员|目标/);
  assert.equal(api.chatCreates.length, before, "管理员目标必须在调用 chat-create 前拒绝");
  assert.throws(() => new Type(new DesktopChat(api, context), context, [peer, peer]), /重复/);
  assert.throws(() => new Type(new DesktopChat(api, context), context, Array.from({ length: 33 }, (_, i) => `agent-${i}.agentid.cn`)), /32/);
  const { desktopAcpMain } = require("../installer/node/desktop-acp");
  await assert.rejects(desktopAcpMain(context, ["--peers", `${peer},${peer}`]), /重复/);
  await assert.rejects(desktopAcpMain(context, ["--peers", ""]), /1–32|有效/);
}));

test("ACP 多目标部分失败仍交付其它Agent结果，重排目标组可恢复而缺组不可恢复", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1 });
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  api.modeByPeer[peer] = "failed";
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "部分失败" }] }, message => notices.push(message));
  assert.ok(notices.some(message => message.params.update.content.text.startsWith(`[${peer}] 发送失败`)));
  assert.ok(notices.some(message => message.params.update.content.text.startsWith(`[${peer2}] 回复：部分失败`)));
  const reordered = new Type(new DesktopChat(api, context), context, [peer2, peer], { pollMs: 1 });
  await call(reordered, "session/load", { sessionId });
  const missing = new Type(new DesktopChat(api, context), context, [peer], { pollMs: 1 });
  await assert.rejects(call(missing, "session/load", { sessionId }), /目标组|关联/);
  assert.equal(api.sent.length, 2);
}));

test("ACP 多目标取消只停止查询并保留原批次，恢复同正文绝不重发", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1 });
  const { sessionId } = await call(service, "session/new");
  api.mode = "pending";
  const running = call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "等待取消" }] });
  while (api.polls < 2) await new Promise(resolve => setTimeout(resolve, 1));
  await call(service, "session/cancel", { sessionId });
  await assert.rejects(running, /后台.*仍可能运行|取消/);
  assert.equal(api.sent.length, 2);
  api.mode = "completed";
  const restarted = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1 });
  await call(restarted, "session/prompt", { sessionId, prompt: [{ type: "text", text: "等待取消" }] });
  assert.equal(api.sent.length, 2);
}));

test("ACP 单组查询有无进展时限，每个无回复目标明确超时且不覆盖原批次", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 1, maxWaitMs: 80 });
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  api.mode = "pending";
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "不能无限等待" }] }, message => notices.push(message));
  assert.ok(notices.some(message => message.params.update.content.text.startsWith(`[${peer}] 等待回复超时`)));
  assert.ok(notices.some(message => message.params.update.content.text.startsWith(`[${peer2}] 等待回复超时`)));
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "下一轮不得覆盖" }] }), /未完成|未知/);
  assert.equal(api.sent.length, 2);
  const single = new Type(new DesktopChat(api, context), context, peer, { pollMs: 1, maxWaitMs: 80 });
  const one = await call(single, "session/new");
  await assert.rejects(call(single, "session/prompt", { sessionId: one.sessionId, prompt: [{ type: "text", text: "单目标也有上限" }] }), /超时/);
}));

test("ACP 新增流式回包续期，生成总时长可超过无进展窗口", async () => fixture(async (_service, api, context, Type) => {
  const chat = new DesktopChat(api, context);
  let sentAt = 0;
  const service = new Type({ run: async (operation: string, input: any) => {
    const result = await chat.run(operation, input);
    if (operation === "chat-send") sentAt = Date.now();
    if (operation === "chat-read" && sentAt) {
      const turn = result.messages.find((message: any) => message.role === "user");
      const step = Math.min(4, Math.floor((Date.now() - sentAt) / 70));
      turn.status = step === 4 ? "completed" : "pending";
      turn.collecting = step !== 4;
      for (let index = 1; index <= step; index++) result.messages.push({
        id: turn.id + ":stream-" + index, role: "assistant", text: "生成进展 " + index, timestamp: sentAt + index * 70,
      });
    }
    return result;
  } }, context, peer, { pollMs: 5, maxWaitMs: 180 });
  api.mode = "pending";
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "等待流式生成" }] }, message => notices.push(message));
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["生成进展 1", "生成进展 2", "生成进展 3", "生成进展 4"]);
  assert.equal(api.sent.length, 1);
  assert.ok(Date.now() - sentAt >= 280);
}));

test("ACP 持续核实流仍运行时续期，即使暂时没有新回包", { timeout: 10000 }, async () => fixture(async (_service, api, context, Type) => {
  const chat = new DesktopChat(api, context);
  let sentAt = 0;
  const service = new Type({ run: async (operation: string, input: any) => {
    const result = await chat.run(operation, input);
    if (operation === "chat-send") sentAt = Date.now();
    if (operation === "chat-read" && sentAt) {
      await delay(20);
      const turn = result.messages.find((message: any) => message.role === "user");
      const step = Math.min(4, Math.floor((Date.now() - sentAt) / 45));
      turn.status = step === 4 ? "completed" : "pending";
      turn.collecting = false;
      turn.streaming = step < 4;
      if (step === 4) result.messages.push({ id: turn.id + ":final", role: "assistant", text: "延迟完成", timestamp: Date.now() });
    }
    return result;
  } }, context, peer, { pollMs: 2, maxWaitMs: 100 });
  api.mode = "pending";
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  const started = Date.now();
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "长时间生成任务" }] }, message => notices.push(message));
  assert.ok(Date.now() - started > 100);
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["延迟完成"]);
  assert.equal(api.sent.length, 1);
}));

test("ACP 重复快照不续期，停滞时保留批次且不重复推送", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, peer, { pollMs: 5, maxWaitMs: 100 });
  api.mode = "plain";
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "同一回复不算新进展" }] }, message => notices.push(message)), /连续.*未收到新增回复/);
  assert.equal(notices.filter(message => message.params.update.content.text === "回复：同一回复不算新进展").length, 1);
  assert.equal(api.sent.length, 1);
  api.mode = "pending";
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "不能覆盖旧任务" }] }), /未完成|未知/);
  assert.equal(api.sent.length, 1);
}));

test("ACP 恢复时核实流仍运行会续期至终态", async () => fixture(async (_service, api, context, Type) => {
  const first = new Type(new DesktopChat(api, context), context, peer, { pollMs: 2, maxWaitMs: 30, stderr() {} });
  api.mode = "unknown";
  const { sessionId } = await call(first, "session/new");
  await assert.rejects(call(first, "session/prompt", { sessionId, prompt: [{ type: "text", text: "流式恢复" }] }), /未知/);
  const original = api.command.bind(api); let reads = 0;
  api.command = async <T>(argv: string[]): Promise<T> => {
    const result: any = await original(argv);
    if (argv[0] === "message" && argv[1] === "query") {
      await delay(12);
      const record = result.data.record, complete = ++reads >= 5;
      record.status = complete ? "completed" : "pending";
      record.replies = [{ payload: { type: "text", text: "生成中", reply_state: "streaming", thread_id: record.payload.thread_id, request_id: record.requestId } },
        ...(complete ? [{ payload: { type: "text", text: "最终完成", thread_id: record.payload.thread_id, request_id: record.requestId } }] : [])];
    }
    return result;
  };
  const restarted = new Type(new DesktopChat(api, context), context, peer, { pollMs: 1, maxWaitMs: 30, stderr() {} }), notices: any[] = [];
  const started = Date.now();
  await call(restarted, "session/load", { sessionId }, message => notices.push(message));
  assert.ok(Date.now() - started > 30);
  assert.equal(reads, 5); assert.equal(api.sent.length, 1);
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["生成中", "最终完成"]);
}));

test("ACP 默认首结果等待接受图片任务约 200 秒后的回包", { timeout: 10000 }, async t => fixture(async (_service, api, context, Type) => {
  const chat = new DesktopChat(api, context);
  let submitted = false, readStarted!: () => void, releaseReply!: () => void;
  const started = new Promise<void>(resolve => { readStarted = resolve; });
  const gate = new Promise<void>(resolve => { releaseReply = resolve; });
  const service = new Type({ run: async (operation: string, input: any) => {
    if (operation === "chat-read" && submitted) { readStarted(); await gate; }
    const result = await chat.run(operation, input);
    if (operation === "chat-send") submitted = true;
    return result;
  } }, context, peer);
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const running = call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "慢速图片任务" }] }, message => notices.push(message))
    .then((result: any) => ({ result, error: undefined }), (error: unknown) => ({ result: undefined, error }));
  await started;
  t.mock.timers.tick(199815);
  await new Promise(setImmediate);
  releaseReply();
  const outcome = await running;
  assert.equal(outcome.error, undefined);
  assert.deepEqual(outcome.result, { stopReason: "end_turn" });
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["回复：慢速图片任务"]);
  assert.equal(api.sent.length, 1);
}));

test("ACP 普通text后静默两秒结束原始pending账本的查询", async () => fixture(async (_service, api, context, Type) => {
  const service = new Type(new DesktopChat(api, context), context, [peer, peer2], { pollMs: 20, maxWaitMs: 3500 });
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  api.mode = "plain";
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "普通文本回复" }] }, message => notices.push(message));
  assert.equal(notices.length, 2); assert.equal(api.sent.length, 2);
  assert.ok(notices.every(message => message.params.update.content.text.includes("回复：普通文本回复")));
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "静默结束后继续" }] });
  assert.equal(api.sent.length, 4);
}));

test("ACP 重新载入可交付迟到的普通文字回包并解除旧批次", async () => fixture(async (service, api, context, Type) => {
  const { sessionId } = await call(service, "session/new");
  api.mode = "unknown";
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "迟到的旧任务" }] }), /未知/);
  api.mode = "plain";
  const recovered: any[] = [], logs: string[] = [];
  const restarted = new Type(new DesktopChat(api, context), context, peer, { pollMs: 20, stderr: (line: string) => logs.push(line) });
  await call(restarted, "session/load", { sessionId }, message => recovered.push(message));
  assert.deepEqual(recovered.map(message => message.params.update.content.text), ["回复：迟到的旧任务"]);
  assert.equal(api.sent.length, 1, "恢复只查询，不重发旧业务");
  api.mode = "completed";
  await call(restarted, "session/prompt", { sessionId, prompt: [{ type: "text", text: "恢复后继续" }] });
  assert.equal(api.sent.length, 2);
  assert.ok(logs.some(line => line.includes("ACP 原批次核对") && line.includes("completed")));
  assert.ok(logs.every(line => !line.includes("迟到的旧任务")), "诊断不记录正文");
}));

test("ACP 新正文先查询迟到的原批次，核对完成后只发送新正文", async () => fixture(async (service, api, _context, _Type) => {
  const { sessionId } = await call(service, "session/new");
  api.mode = "unknown";
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "原任务" }] }), /未知/);
  api.mode = "completed";
  const notices: any[] = [];
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "下一轮任务" }] }, message => notices.push(message));
  assert.equal(api.sent.length, 2);
  assert.deepEqual(api.sent.map(record => record.payload.text), ["原任务", "下一轮任务"]);
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["回复：原任务", "回复：下一轮任务"]);
}));


test("ACP 接受新版客户端协商并明确选择协议 1，拒绝无效协议编号", async () => fixture(async (service) => {
  const result = await service.request("initialize", { protocolVersion: 2 });
  assert.equal(result.protocolVersion, 1); assert.equal(result.agentCapabilities.loadSession, true);
  for (const protocolVersion of [undefined, 0, -1, "2", 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(service.request("initialize", { protocolVersion }), /协议/);
  }
}));


test("ACP 每个持久会话使用唯一聊天话题名", async () => fixture(async (service, api) => {
  const first = await call(service, "session/new"), second = await call(service, "session/new");
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(api.threads.size, 2);
  const names = [...api.threads.values()].map(thread => thread.name);
  assert.equal(new Set(names).size, 2);
}));

test("ACP 查询原批次遇到临时后台故障后继续读取，不重发业务", async () => fixture(async (_service, api, context, Type, logs) => {
  const { BridgeApiError } = require("../installer/node/common");
  const chat = new DesktopChat(api, context);
  let submitted = false, failures = 0;
  const service = new Type({ run: async (operation: string, input: any) => {
    if (submitted && operation === "chat-read" && failures++ < 2) throw new BridgeApiError("后台身份接口暂不可用", undefined, { retryable: true });
    const result = await chat.run(operation, input);
    if (operation === "chat-send") submitted = true;
    return result;
  } }, context, peer, { pollMs: 1, maxWaitMs: 1000, stderr: (line: string) => logs.push(line) });
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  await call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "临时故障恢复" }] }, message => notices.push(message));
  assert.equal(api.sent.length, 1);
  assert.deepEqual(notices.map(message => message.params.update.content.text), ["回复：临时故障恢复"]);
  assert.ok(logs.some(line => line.includes("临时读取故障")));
}));

test("ACP 后台始终不可用时仍按无进展上限结束，保留原批次", async () => fixture(async (_service, api, context, Type) => {
  const { BridgeApiError } = require("../installer/node/common");
  const chat = new DesktopChat(api, context);
  let submitted = false;
  const service = new Type({ run: async (operation: string, input: any) => {
    if (submitted && operation === "chat-read") throw new BridgeApiError("后台连接失败", undefined, { retryable: true });
    const result = await chat.run(operation, input);
    if (operation === "chat-send") submitted = true;
    return result;
  } }, context, peer, { pollMs: 1, maxWaitMs: 80 });
  const { sessionId } = await call(service, "session/new");
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "查询中断" }] }), /连续.*未收到新增回复/);
  assert.equal(api.sent.length, 1);
  const saved = require("node:fs").readFileSync(join(service.root, sessionId + ".json"), "utf8");
  assert.ok(JSON.parse(saved).pending);
}));

test("ACP 已声明流式任务静默超过两秒仍等待明确结束，不丢最终回复", async () => fixture(async (_service, api, context, Type) => {
  const chat = new DesktopChat(api, context);
  let submitted = false, release!: () => void, ended = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let complete = false;
  const service = new Type({ run: async (operation: string, input: any) => {
    const result = await chat.run(operation, input);
    if (operation === "chat-send") submitted = true;
    if (operation === "chat-read" && submitted) {
      const turn = result.messages.find((m: any) => m.role === "user");
      turn.status = complete ? "completed" : "pending"; turn.streaming = !complete; turn.collecting = !complete;
      result.messages.push({ id: turn.id + ":first", role: "assistant", text: "开始协作", timestamp: Date.now() });
      if (complete) result.messages.push({ id: turn.id + ":last", role: "assistant", text: "目标真实结果", timestamp: Date.now() });
    }
    return result;
  } }, context, peer, { pollMs: 20, maxWaitMs: 5000 });
  api.mode = "pending";
  const { sessionId } = await call(service, "session/new"), notices: any[] = [];
  const running = call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "等待完整协作" }] }, n => notices.push(n)).finally(() => { ended = true; release(); });
  try {
    await new Promise(resolve => setTimeout(resolve, 2250));
    assert.equal(ended, false, "中间正文后的两秒静默不能冒充任务结束");
    complete = true; await running;
    assert.deepEqual(notices.map(n => n.params.update.content.text), ["开始协作", "目标真实结果"]);
    assert.equal(api.sent.length, 1);
  } finally { complete = true; await Promise.race([gate, running]); }
}));

test("ACP 恢复流式原批次持续查询至终态，不重发也不漏最终正文", async () => fixture(async (service, api, context, Type) => {
  const { sessionId } = await call(service, "session/new");
  api.mode = "unknown";
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "恢复流式任务" }] }), /未知/);
  const original = api.command.bind(api); let reads = 0;
  api.command = async <T>(argv: string[]): Promise<T> => {
    const result: any = await original(argv);
    if (argv[0] === "message" && argv[1] === "query") {
      const record = result.data.record; record.status = ++reads >= 3 ? "completed" : "pending";
      record.replies = [{ payload: { type: "text", text: "中间正文", reply_state: "streaming", thread_id: record.payload.thread_id, request_id: record.requestId } },
        ...(record.status === "completed" ? [{ payload: { type: "text", text: "最终正文", thread_id: record.payload.thread_id, request_id: record.requestId } }] : [])];
    }
    return result;
  };
  const restarted = new Type(new DesktopChat(api, context), context, peer, { pollMs: 5 });
  const notices: any[] = [];
  await call(restarted, "session/load", { sessionId }, message => notices.push(message));
  assert.equal(reads, 3); assert.equal(api.sent.length, 1);
  assert.deepEqual(notices.map(n => n.params.update.content.text), ["中间正文", "最终正文"]);
}));

test("ACP 流式账本变成未知时不能用已有中间正文冒充完成", async () => fixture(async (service, api) => {
  const original = api.command.bind(api);
  api.command = async <T>(argv: string[]): Promise<T> => {
    const result: any = await original(argv);
    if (argv[0] === "message" && argv[1] === "query") {
      const record = result.data.record; record.status = "unknown";
      record.replies = [{ payload: { type: "text", text: "未完成的中间正文", reply_state: "streaming", thread_id: record.payload.thread_id, request_id: record.requestId } }];
    }
    return result;
  };
  const { sessionId } = await call(service, "session/new");
  await assert.rejects(call(service, "session/prompt", { sessionId, prompt: [{ type: "text", text: "原批次超期" }] }), /未知/);
  assert.equal(api.sent.length, 1);
}));

test("ACP 独立成员使用表单确认，另一个真实会话可独立完成，重复快照只响应一次", async () => fixture(async (_service, _api, context, Type) => {
  const interaction = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", prompt: "是否开始生成视频？", options: [
    { optionId: "native-yes", label: "开始生成" }, { optionId: "native-no", label: "取消" }, { optionId: "native-input", label: "让用户可以输入", input: true },
  ] };
  const batches = new Map<string, string>();
  const sent: any[] = [], responses: any[] = [];
  let release!: (value: unknown) => void;
  let asked!: () => void;
  const question = new Promise<void>(resolve => { asked = resolve; });
  const chat = { async run(operation: string, input: any) {
    if (operation === "chat-list") return { bridgeAid: self, agents: [{ aid: peer }, { aid: peer2 }] };
    if (operation === "chat-create") return { bridgeAid: self, thread: { selfAid: self, peerAid: input.peerAid, threadId: "thread-" + randomUUID(), binding: input.peerAid === peer ? "workbuddy" : "dsh", bindingTime: "binding-one", managerTime: "m1" } };
    if (operation === "chat-send") { sent.push(input); batches.set(input.targets[0].peerAid, input.batchId); return { results: input.targets.map((target: any) => ({ ...target, status: "pending" })) }; }
    if (operation === "chat-interaction-respond") { responses.push(input); return { status: "pending", requestId: input.response.responseId }; }
    const batchId = batches.get(input.peerAid);
    const waitingInput = input.peerAid === peer && !responses.length;
    return { thread: { selfAid: self, peerAid: input.peerAid, threadId: input.threadId, binding: input.peerAid === peer ? "workbuddy" : "dsh", bindingTime: "binding-one", managerTime: "m1" },
      messages: batchId ? [{ id: batchId, role: "user", text: "任务", status: waitingInput ? "pending" : "completed", streaming: true, requestId: "original-" + input.peerAid, ...(waitingInput ? { interaction } : {}) },
        ...(!waitingInput ? [{ id: batchId + ":reply", role: "assistant", text: "任务完成" }] : [])] : [] };
  } };
  const first = new Type(chat, context, peer, { pollMs: 1, maxWaitMs: 500, stderr() {} });
  const second = new Type(chat, context, peer2, { pollMs: 1, maxWaitMs: 500, stderr() {} });
  for (const service of [first, second]) await service.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  const a = await first.request("session/new"), b = await second.request("session/new");
  let elicitations = 0;
  const active = first.request("session/prompt", { sessionId: a.sessionId, prompt: [{ type: "text", text: "任务" }] }, () => {}, async (method: string, params: any) => {
    assert.equal(method, "elicitation/create"); assert.equal(params.mode, "form"); assert.equal(params.sessionId, a.sessionId);
    if (elicitations++ === 0) {
      assert.deepEqual(params.requestedSchema.required, ["option"]);
      assert.deepEqual(params.requestedSchema.properties.option.oneOf, [{ const: "native-yes", title: "开始生成" }, { const: "native-no", title: "取消" }, { const: "native-input", title: "让用户可以输入" }]);
      asked(); return new Promise(resolve => { release = resolve; });
    }
    assert.match(params.message, /输入/);
    assert.deepEqual(params.requestedSchema.required, ["input"]);
    return { action: "accept", content: { input: "按用户文字处理" } };
  });
  await question;
  await second.request("session/prompt", { sessionId: b.sessionId, prompt: [{ type: "text", text: "任务" }] });
  assert.equal(responses.length, 0); assert.equal(sent.length, 2);
  await assert.rejects(first.request("session/prompt", { sessionId: a.sessionId, prompt: [{ type: "text", text: "普通后续任务" }] }), /并发|正在等待/);
  release({ action: "accept", content: { option: "native-input" } });
  assert.deepEqual(await active, { stopReason: "end_turn" });
  assert.equal(responses.length, 1); assert.equal(responses[0].response.requestId, "original-" + peer);
  assert.equal(responses[0].response.optionId, "native-input"); assert.equal(responses[0].response.input, "按用户文字处理"); assert.equal(sent[0].interactionMode, "task-bound");
}));

for (const action of ["cancel", "stale", "unknown"]) test(`ACP ${action} 确认不点击、不发送新任务，重启可重新选择原快照`, async () => fixture(async (_service, api, context, Type) => {
  const interaction = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", prompt: "确认消费积分？", options: [{ optionId: "native-yes", label: "确认" }] };
  let batchId = "", sends = 0, responses = 0, altered = false, requests = 0;
  const base = new DesktopChat(api, context);
  const chat = { async run(operation: string, input: any) {
    if (operation === "chat-send") { sends++; batchId = input.batchId; return base.run(operation, input); }
    if (operation === "chat-interaction-respond") { responses++; throw new Error("不应响应"); }
    const result = await base.run(operation, input);
    if (operation === "chat-read" && batchId) result.messages = [{ id: batchId, role: "user", text: "原任务", status: "pending", streaming: true, requestId: "original-one", interaction: { ...interaction, ...(altered ? { revision: "revision-two" } : {}) } }];
    return result;
  } };
  const service = new Type(chat, context, peer, { pollMs: 1, maxWaitMs: 500, stderr() {} });
  await service.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  const { sessionId } = await service.request("session/new");
  const params = { sessionId, prompt: [{ type: "text", text: "原任务" }] };
  await assert.rejects(service.request("session/prompt", params, () => {}, async () => {
    requests++;
    if (action === "stale") altered = true;
    return action === "cancel" ? { action: "cancel" } : { action: "accept", content: { option: action === "unknown" ? "invented-option" : "native-yes" } };
  }), /取消|过期|变化|未知选项/);
  const restarted = new Type(chat, context, peer, { pollMs: 1, maxWaitMs: 500, stderr() {} });
  await restarted.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  await restarted.request("session/load", { sessionId });
  await assert.rejects(restarted.request("session/prompt", { ...params, prompt: [{ type: "text", text: "继续" }] }, () => {}, async () => { requests++; return { action: "cancel" }; }), /取消|变化/);
  assert.equal(requests, action === "stale" ? 1 : 2); assert.equal(responses, 0); assert.equal(sends, 1);
}));

test("ACP stdio 将客户端 result 关联到 elicitation 请求，忽略未知与重复响应", async () => fixture(async (_service, api, context, Type) => {
  const { runDesktopAcp } = require("../installer/node/desktop-acp");
  const interaction = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", prompt: "请选择", options: [{ optionId: "native-yes", label: "开始生成" }] };
  let batchId = "", sends = 0, responses = 0;
  const base = new DesktopChat(api, context);
  const chat = { async run(operation: string, input: any) {
    if (operation === "chat-send") { sends++; batchId = input.batchId; return base.run(operation, input); }
    if (operation === "chat-interaction-respond") { responses++; assert.equal(input.response.optionId, "native-yes"); return { status: "pending", requestId: input.response.responseId }; }
    const result = await base.run(operation, input);
    if (operation === "chat-read" && batchId) result.messages = [{ id: batchId, role: "user", text: "原任务", status: responses ? "completed" : "pending", streaming: true, requestId: "original-one", ...(!responses ? { interaction } : {}) },
      ...(responses ? [{ id: batchId + ":reply", role: "assistant", text: "完成" }] : [])];
    return result;
  } };
  const service = new Type(chat, context, peer, { pollMs: 1, maxWaitMs: 500, stderr() {} });
  const input = new PassThrough(), output = new PassThrough(); const frames: any[] = [];
  let partial = ""; const pending = new Map<number, (value: any) => void>();
  output.on("data", chunk => {
    partial += chunk.toString();
    let newline;
    while ((newline = partial.indexOf("\n")) >= 0) {
      const frame = JSON.parse(partial.slice(0, newline)); partial = partial.slice(newline + 1); frames.push(frame);
      if (frame.method === "elicitation/create") {
        input.write(JSON.stringify({ jsonrpc: "2.0", id: "unknown-response", result: { action: "accept", content: { option: "native-yes" } } }) + "\n");
        const response = JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { action: "accept", content: { option: "native-yes" } } }) + "\n";
        input.write(response); input.write(response);
      } else if (typeof frame.id === "number") { pending.get(frame.id)?.(frame); pending.delete(frame.id); }
    }
  });
  const running = runDesktopAcp(service, input, output);
  const request = (id: number, method: string, params: any) => new Promise<any>(resolve => {
    pending.set(id, resolve); input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    await request(1, "initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
    const created = await request(2, "session/new", {});
    const result = await request(3, "session/prompt", { sessionId: created.result.sessionId, prompt: [{ type: "text", text: "原任务" }] });
    assert.deepEqual(result.result, { stopReason: "end_turn" });
    assert.equal(frames.filter(frame => frame.method === "elicitation/create").length, 1);
    assert.equal(responses, 1); assert.equal(sends, 1);
    assert.ok(!frames.some(frame => frame.error));
  } finally { input.end(); await running; }
}));

test("ACP 重启后恢复已保存的同一确认响应，不重复弹表单或更换 responseId", async () => fixture(async (_service, _api, context, Type) => {
  const interaction = { interactionId: "interaction-recovery", revision: "revision-recovery", sessionId: "native-recovery", prompt: "确认？", options: [{ optionId: "native-yes", label: "确认" }] };
  let batchId = "", sends = 0, asks = 0, responseId = "", deliveries = 0;
  const chat = { async run(operation: string, input: any) {
    if (operation === "chat-list") return { bridgeAid: self, agents: [{ aid: peer }] };
    if (operation === "chat-create") return { bridgeAid: self, thread: { selfAid: self, peerAid: peer, threadId: "thread-" + randomUUID(), binding: "workbuddy", bindingTime: "binding-one", managerTime: "m1" } };
    if (operation === "chat-send") { sends++; batchId = input.batchId; return { results: input.targets.map((target: any) => ({ ...target, status: "pending" })) }; }
    if (operation === "chat-interaction-respond") {
      deliveries++;
      if (deliveries === 1) { responseId = input.response.responseId; throw new Error("投递前连接中断"); }
      assert.equal(input.response.responseId, responseId);
      return { status: "pending", requestId: responseId };
    }
    const delivered = deliveries > 1;
    return { thread: { selfAid: self, peerAid: peer, threadId: input.threadId, binding: "workbuddy", bindingTime: "binding-one", managerTime: "m1" },
      messages: batchId ? [{ id: batchId, role: "user", text: "原任务", status: delivered ? "completed" : "pending", streaming: true,
        requestId: "original-recovery", ...(delivered ? {} : { interaction }) }, ...(delivered ? [{ id: batchId + ":reply", role: "assistant", text: "完成" }] : [])] : [] };
  } };
  const first = new Type(chat, context, peer, { pollMs: 1, maxWaitMs: 500, stderr() {} });
  await first.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  const { sessionId } = await first.request("session/new");
  const params = { sessionId, prompt: [{ type: "text", text: "原任务" }] };
  await assert.rejects(first.request("session/prompt", params, () => {}, async () => {
    asks++; return { action: "accept", content: { option: "native-yes" } };
  }), /中断/);
  const saved = JSON.parse(await (await import("node:fs/promises")).readFile(join(first.root, sessionId + ".json"), "utf8"));
  responseId = saved.pending.interactions[interaction.interactionId].response.responseId;
  const restarted = new Type(chat, context, peer, { pollMs: 1, maxWaitMs: 500, stderr() {} });
  await restarted.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  await restarted.request("session/load", { sessionId });
  assert.deepEqual(await restarted.request("session/prompt", { ...params, prompt: [{ type: "text", text: "继续" }] }, () => {}, async () => {
    asks++; return { action: "cancel" };
  }), { stopReason: "end_turn" });
  assert.equal(asks, 1); assert.equal(deliveries, 2); assert.equal(sends, 1);
}));

test("ACP 已确认后的旧交互快照不重复投递或续期", { timeout: 2000 }, async () => fixture(async (_service, _api, context, Type) => {
  const interaction = { interactionId: "interaction-idle", revision: "revision-idle", sessionId: "native-idle", prompt: "确认？", options: [{ optionId: "native-yes", label: "确认" }] };
  let batchId = "", sends = 0, responses = 0, asks = 0;
  const chat = { async run(operation: string, input: any) {
    if (operation === "chat-list") return { bridgeAid: self, agents: [{ aid: peer }] };
    if (operation === "chat-create") return { bridgeAid: self, thread: { selfAid: self, peerAid: peer, threadId: "thread-" + randomUUID(), binding: "workbuddy", bindingTime: "binding-one", managerTime: "m1" } };
    if (operation === "chat-send") { sends++; batchId = input.batchId; return { results: input.targets.map((target: any) => ({ ...target, status: "pending" })) }; }
    if (operation === "chat-interaction-respond") { responses++; return { status: "pending", requestId: input.response.responseId }; }
    return { thread: { selfAid: self, peerAid: peer, threadId: input.threadId, binding: "workbuddy", bindingTime: "binding-one", managerTime: "m1" },
      messages: batchId ? [{ id: batchId, role: "user", text: "原任务", status: "pending", streaming: true, requestId: "original-idle", interaction }] : [] };
  } };
  const service = new Type(chat, context, peer, { pollMs: 1, maxWaitMs: 100, stderr() {} });
  await service.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  const { sessionId } = await service.request("session/new");
  await assert.rejects(service.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "原任务" }] }, () => {}, async () => {
    asks++; return { action: "accept", content: { option: "native-yes" } };
  }), /连续.*未收到新增回复/);
  assert.equal(asks, 1); assert.equal(responses, 1); assert.equal(sends, 1);
}));

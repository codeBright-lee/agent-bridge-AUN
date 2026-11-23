import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";

const { WebSocketServer } = require("ws");
async function server(t: any, handler: (message: any, send: (data: unknown) => void, socket: any) => void) {
  const dir = await mkdtemp(join(tmpdir(), "ct-"));
  const path = process.platform === "win32" ? `\\\\.\\pipe\\codex-test-${Date.now()}` : join(dir, "socket");
  const http = createServer(); const ws = new WebSocketServer({ server: http });
  const clients = new Set<any>();
  ws.on("connection", (socket: any) => {
    clients.add(socket);
    socket.on("message", (data: Buffer) => {
      const message = JSON.parse(data.toString()); const send = (value: unknown) => socket.send(JSON.stringify(value));
      if (message.method === "initialize") send({ id: message.id, result: { userAgent: "test/0.170.0" } });
      else handler(message, send, socket);
    });
  });
  await new Promise<void>(resolve => http.listen(path, resolve));
  const client = new CodexAppServerClient({ socketPath: path, timeoutMs: 500 });
  t.after(async () => { client.close(); for (const socket of clients) socket.terminate(); await new Promise<void>(resolve => http.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  return client;
}

test("队列消息按 clientId 关联原线程，忽略无关 turn 并读取最终正文", async t => {
  const methods: string[] = [];
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"], nextCursor: null } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", cwd: "C:/work", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/completed", params: { threadId: "other", turnId: "wrong", item: { type: "agentMessage", id: "unrelated", text: "不应返回" } } });
      send({ method: "item/started", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "userMessage", id: "u", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "a", delta: "你好" } });
      send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", id: "a", text: "你好，已完成" } } });
      send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q1", clientUserMessageId: m.params.clientUserMessageId } } });
    }
  });
  const chunks: string[] = [];
  const response = await client.startTurn("thread-1", "测试", undefined, async text => { chunks.push(text); });
  assert.equal(response.text, "你好，已完成"); assert.equal(response.turnId, "turn-1");
  assert.equal(chunks.join(""), response.text);
  assert.equal(methods.includes("turn/start"), false);
});

test("断线立即报告发送状态未知，不重复发送队列消息", async t => {
  let sends = 0;
  const client = await server(t, (m, send, socket) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") { sends++; socket.terminate(); }
  });
  await assert.rejects(client.startTurn("thread-1", "测试"), /断开|关闭|未知/);
  assert.equal(sends, 1);
});

test("没有目标已加载线程时不得恢复或发送", async t => {
  const methods: string[] = [];
  const client = await server(t, (m, send) => { methods.push(m.method); if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: [] } }); });
  await assert.rejects(client.startTurn("missing", "测试"), /未加载/);
  assert.deepEqual(methods.filter(x => x !== "initialized"), ["thread/loaded/list"]);
});

test("连接初始化必须校验真正的 WebSocket 握手", async t => {
  const http = createServer(); const dir = await mkdtemp(join(tmpdir(), "ct-invalid-")); const path = join(dir, "socket");
  http.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: invalid\r\n\r\n"));
  await new Promise<void>(resolve => http.listen(path, resolve));
  const client = new CodexAppServerClient({ socketPath: path, timeoutMs: 150 });
  t.after(async () => { client.close(); await new Promise<void>(resolve => http.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  await assert.rejects(client.connect(), /握手|header|accept/i);
});

test("已入队但未回包时取消等待，删除的只能是本次队列项", async t => {
  const controller = new AbortController(); const removed: string[] = [];
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") { send({ id: m.id, result: { queuedSubmission: { id: "own-queue" } } }); setTimeout(() => controller.abort(new Error("用户取消")), 10); }
    if (m.method === "thread/queue/delete") { removed.push(m.params.queuedSubmissionId); send({ id: m.id, result: { deleted: true } }); }
  });
  await assert.rejects(client.startTurn("thread-1", "测试", controller.signal), /用户取消/);
  assert.deepEqual(removed, ["own-queue"]);
});

test("任务超时保留未知状态且不会重新投递", async t => {
  let sends = 0;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") { sends++; send({ id: m.id, result: { queuedSubmission: { id: "q1" } } }); }
  });
  await assert.rejects(client.startTurn("thread-1", "测试", undefined, undefined, 40), /超时.*状态未知/);
  assert.equal(sends, 1);
});

test("读取并更新原生线程工作目录后再次核对", async t => {
  const calls: any[] = [];
  let cwd = "/tmp/codex-old";
  const client = await server(t, (m, send) => {
    calls.push(m);
    if (m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } }, cwd } });
    if (m.method === "thread/settings/update") { cwd = m.params.cwd; send({ id: m.id, result: {} }); }
  });
  assert.deepEqual(await client.threadSettings("thread-1"), { threadId: "thread-1", cwd: "/tmp/codex-old", busy: false });
  await client.updateThreadCwd("thread-1", "/tmp/codex-new");
  assert.deepEqual(await client.threadSettings("thread-1"), { threadId: "thread-1", cwd: "/tmp/codex-new", busy: false });
  assert.deepEqual(calls.filter(m => m.method === "thread/settings/update")[0].params, { threadId: "thread-1", cwd: "/tmp/codex-new" });
});

test("thread/start 创建并返回真实 Codex 线程", async t => {
  const methods: string[] = [];
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "thread-new", cwd: "/tmp/project", name: "新话题" } } });
  });
  const thread = await client.startThread({ cwd: "/tmp/project", serviceName: "agent_bridge_codex_tunnel" });
  assert.deepEqual(thread, { id: "thread-new", cwd: "/tmp/project", title: "新话题" });
  assert.deepEqual(methods.filter(method => !["initialize", "initialized"].includes(method)), ["thread/start"]);
});

test("thread/start 缺少线程 ID 时报告明确错误", async t => {
  const client = await server(t, (m, send) => {
    if (m.method === "thread/start") send({ id: m.id, result: { thread: {} } });
  });
  await assert.rejects(client.startThread({}), /CODEX_THREAD_CREATE_INVALID/);
});

test("新建空线程首轮直接入队，不能恢复尚未落盘的历史", async t => {
  const methods: string[] = [];
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "fresh" } } });
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["fresh"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: "fresh" } } });
    if (m.method === "thread/resume") send({ id: m.id, error: { code: -32600, message: "no rollout found" } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "fresh", turnId: "turn-fresh", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/completed", params: { threadId: "fresh", turnId: "turn-fresh", item: { id: "a", type: "agentMessage", text: "首轮成功" } } });
      send({ method: "turn/completed", params: { threadId: "fresh", turn: { id: "turn-fresh", status: "completed" } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q-fresh" } } });
    }
  });
  const thread = await client.startThread({});
  assert.equal((await client.startTurn(thread.id, "第一句话")).text, "首轮成功");
  assert.equal(methods.includes("thread/resume"), false);
});

test("旧版 Codex 缺少目录切换接口时报告具体升级原因", async t => {
  const client = await server(t, (m, send) => {
    if (m.method === "thread/settings/update") send({ id: m.id, error: { code: -32601, message: "Method not found: thread/settings/update" } });
  });
  await client.connect();
  await assert.rejects(client.updateThreadCwd("thread-1", "/tmp"), /CODEX_CD_UNSUPPORTED.*升级.*-32601/);
});

test("新话题首条目录命令读取并更新空线程，不恢复尚未落盘的历史", async t => {
  const methods: string[] = [];
  let cwd = "/tmp/old";
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/start" || m.method === "thread/read") send({ id: m.id, result: { thread: { id: "fresh", cwd, status: { type: "idle" } } } });
    if (m.method === "thread/resume") send({ id: m.id, error: { code: -32600, message: "no rollout found" } });
    if (m.method === "thread/settings/update") { cwd = m.params.cwd; send({ id: m.id, result: {} }); }
  });
  await client.startThread({});
  assert.deepEqual(await client.threadSettings("fresh"), { threadId: "fresh", cwd, busy: false });
  await client.updateThreadCwd("fresh", "/tmp/new");
  assert.equal((await client.threadSettings("fresh")).cwd, "/tmp/new");
  assert.equal(methods.includes("thread/resume"), false);
  assert.equal(methods.includes("thread/queue/add"), false);
});

test("两个 Codex 线程同时执行时各自接收回复，同线程拒绝重复执行", async t => {
  const queued = new Map<string, { id: string; clientId: string; send: (value: unknown) => void }>();
  let ready!: () => void;
  const both = new Promise<void>(resolve => { ready = resolve; });
  const client = await server(t, (m, send) => {
    const id = m.params?.threadId;
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["one", "two"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: m.params.threadId } } });
    if (m.method === "thread/queue/add") {
      queued.set(id, { id, clientId: m.params.clientUserMessageId, send });
      send({ id: m.id, result: { queuedSubmission: { id: `q-${id}` } } });
      if (queued.size === 2) ready();
    }
  });
  const first = client.startTurn("one", "一");
  const second = client.startTurn("two", "二");
  await Promise.race([both, new Promise<void>((_, reject) => setTimeout(() => reject(new Error("不同线程被串行阻塞")), 150))]);
  await assert.rejects(client.startTurn("one", "重复"), /CODEX_BUSY/);
  for (const { id, clientId, send } of [...queued.values()].reverse()) {
    send({ method: "item/started", params: { threadId: id, turnId: `t-${id}`, item: { type: "userMessage", clientId } } });
    send({ method: "item/completed", params: { threadId: id, turnId: `t-${id}`, item: { id: `a-${id}`, type: "agentMessage", text: `回复-${id}` } } });
    send({ method: "turn/completed", params: { threadId: id, turn: { id: `t-${id}`, status: "completed" } } });
  }
  assert.deepEqual((await Promise.all([first, second])).map(reply => reply.text), ["回复-one", "回复-two"]);
});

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

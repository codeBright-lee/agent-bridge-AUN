import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { OpenAIAdapter } from "../src-ts/plugins/qwenwork/openai-adapter";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

test("OpenAI 流式正文保留重复片段和空白，最终完整结果不重复发送", async () => {
  const adapter = new OpenAIAdapter(async (_prompt, _signal, _context, onMessage) => {
    for (const text of ["重复", "重复", "\n\n"]) await onMessage!(text, { delta: true });
    return "重复重复\n\n尾部";
  });
  const server = adapter.createServer();
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "测试" }] }) });
    const chunks = (await response.text()).split("\n\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    assert.equal(chunks.map(chunk => chunk.choices[0].delta.content ?? "").join(""), "重复重复\n\n尾部");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("千问 HTTP 请求在提交前恢复 CDP，消息只发送一次", async () => {
  let connected = true;
  let connects = 0;
  const tasks: string[] = [];
  let handler: ((req: unknown, res: unknown) => void | Promise<void>) | undefined;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
    connect: async () => { connects++; connected = true; }, close() { connected = false; }, connected: () => connected,
    send: async () => undefined, direct: async text => { tasks.push(text); return "恢复后的回复"; },
  } });
  await plugin.activate({ config: {}, dataDir: ".", http: {
    register(route) { if (route.method === "POST" && route.path === "/v1/chat/completions") handler = route.handler; },
  } });
  const server = createServer((req, res) => void handler!(req, res));
  const port = await listen(server);
  try {
    await (plugin as any).requestQueue;
    connected = false;
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "断线后的第一条" }] }),
    });
    const body = await response.json() as { choices: Array<{ message: { content: string } }> };
    assert.equal(response.status, 200);
    assert.equal(body.choices[0].message.content, "恢复后的回复");
    assert.deepEqual(tasks, ["断线后的第一条"]);
    assert.equal(connects, 2);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await plugin.deactivate("stop");
  }
});

test("OpenAI adapter separates SSE events with real blank lines", async () => {
  const exchanges: string[] = [];
  const adapter = new OpenAIAdapter(async () => "hello from qwen", { onExchange: (direction, text) => exchanges.push(`${direction}:${text}`) });
  const server = createServer((req, res) => void adapter.handle(req, res));
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwenwork", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.match(text, /data: .*\n\ndata: .*\n\ndata: \[DONE\]\n\n$/);
    assert.ok(!text.includes("\\n\\n"), "SSE must contain actual newlines");
    assert.deepEqual(exchanges, ["request:hi", "reply:hello from qwen"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("OpenAI adapter exposes qwenwork model and validates user messages", async () => {
  const adapter = new OpenAIAdapter(async () => "unused");
  const server = createServer((req, res) => void adapter.handle(req, res));
  const port = await listen(server);
  try {
    const models = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.deepEqual((await models.json() as { data: Array<{ id: string }> }).data[0].id, "qwenwork");
    const invalid = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("OpenAI adapter supports a plugin-specific URL prefix", async () => {
  const adapter = new OpenAIAdapter(async () => "ok", { prefix: "/dsh/v1", model: "dsh" });
  const server = adapter.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/dsh/v1/models`);
    assert.equal((await response.json() as { data: Array<{ id: string }> }).data[0].id, "dsh");
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("通信事件保留请求来源和错误", async () => {
  const exchanges: Array<{ direction: string; text: string; peer?: string; agentAid?: string }> = [];
  const adapter = new OpenAIAdapter(async () => { throw new Error("服务不可用"); }, {
    onExchange: (direction, text, peer, agentAid) => { exchanges.push({ direction, text, peer, agentAid }); },
  });
  const server = adapter.createServer();
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", "x-aun-peer": "sender.agentid.cn", "x-evolcore-agent-aid": "receiver.agentid.cn" },
      body: JSON.stringify({ messages: [{ role: "user", content: "测试" }] }),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(exchanges, [
      { direction: "request", text: "测试", peer: "sender.agentid.cn", agentAid: "receiver.agentid.cn" },
      { direction: "error", text: "服务不可用", peer: "sender.agentid.cn", agentAid: "receiver.agentid.cn" },
    ]);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("QwenWork 中继入口把 HTTP 请求原样交给 DSH", async () => {
  let handler: ((req: any, res: any) => void | Promise<void>) | undefined;
  const plugin = new QwenworkPlugin({ client: {
    connect: async () => { throw new Error("CDP 不应连接"); },
    close: () => undefined,
    direct: async () => "错误回复",
    send: async () => undefined,
    connected: () => false,
  } });
  await plugin.activate({ config: { relayTarget: "dsh" }, dataDir: ".", logger: { info() {}, error() {} },
    callPlugin: async (_id, request) => ({ text: `DSH:${request.task}` }),
    pluginStatus: () => "ready",
    http: { register: (route) => { if (route.method === "POST" && route.path === "/v1/chat/completions") handler = route.handler; return () => undefined; } },
  });
  assert.ok(handler);
  const server = createServer((req, res) => void handler!(req, res));
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "原始问题" }] }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).choices[0].message.content, "DSH:原始问题");
  } finally {
    await plugin.deactivate("stop");
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("OpenAI 会话身份通过可选第三参数透传，旧请求不增加会话", async () => {
  const received: unknown[] = [];
  const adapter = new OpenAIAdapter(async (...args: any[]) => { received.push(args[2]); return "回复"; });
  const server = adapter.createServer();
  const port = await listen(server);
  try {
    for (const headers of [{ "x-evolcore-session-id": "logical-session", "x-aun-peer": "peer.agentid.cn", "x-evolcore-agent-aid": "local.agentid.cn" }, {}] as Array<Record<string, string>>) {
      const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST", headers,
        body: JSON.stringify({ messages: [{ role: "user", content: "测试" }] }),
      });
      assert.equal(response.status, 200);
    }
    assert.deepEqual(received, [{ sessionId: "logical-session", peerId: "peer.agentid.cn", agentAid: "local.agentid.cn" }, undefined]);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("OpenAI 拒绝非法会话身份和范围字段且不调用后端", async () => {
  let calls = 0;
  const adapter = new OpenAIAdapter(async () => { calls++; return "不应执行"; });
  const invalidHeaders = [
    { "x-evolcore-session-id": "" },
    { "x-evolcore-session-id": " " },
    { "x-evolcore-session-id": "s".repeat(257) },
    { "x-evolcore-session-id": ["s1", "s2"] },
    { "x-evolcore-session-id": "bad\nvalue" },
    { "x-evolcore-session-id": "bad\tvalue" },
    { "x-evolcore-session-id": 123 },
    { "x-evolcore-session-id": "bad\u007fvalue" },
    { "x-evolcore-session-id": "s", "x-evolcore-agent-aid": "a".repeat(257) },
    { "x-evolcore-session-id": "s", "x-aun-peer": ["p1", "p2"] },
  ];
  for (const headers of invalidHeaders) {
    const req = Object.assign(Readable.from([JSON.stringify({ messages: [{ role: "user", content: "测试" }] })]), { method: "POST", url: "/v1/chat/completions", headers });
    let body = "";
    const res = Object.assign(new EventEmitter(), { statusCode: 0, writableEnded: false, setHeader() {}, end(value: string) { body = value; this.writableEnded = true; } });
    await adapter.handle(req as any, res as any);
    assert.equal(res.statusCode, 400, JSON.stringify(headers));
    assert.equal(JSON.parse(body).error.type, "invalid_request_error");
  }
  assert.equal(calls, 0);
});

test("SSE 在桌面任务完成前就返回连接，任务失败返回具体原因且不触发 HTTP 500 重试", async () => {
  const { AgentOperationError } = await import("../src-ts/agent");
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const adapter = new OpenAIAdapter(async () => { await pending; throw new AgentOperationError("QWEN_PERMISSION_REQUIRED", "等待千问办公回复", new Error("SandboxFileAccess：需要确认目录访问")); });
  const server = adapter.createServer();
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "制作文档" }] }), signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    release();
    const text = await response.text();
    assert.match(text, /QWEN_PERMISSION_REQUIRED.*SandboxFileAccess/);
    assert.match(text, /\[DONE\]/);
    assert.doesNotMatch(text, /API 不可用/);
  } finally { release(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("非流式桌面任务失败使用 422 并保留具体阶段和底层错误码", async () => {
  const { AgentOperationError } = await import("../src-ts/agent");
  const adapter = new OpenAIAdapter(async () => { throw new AgentOperationError("QWEN_SUBMIT_FAILED", "提交千问办公任务", Object.assign(new Error("连接已重置"), { code: "ECONNRESET" })); });
  const server = adapter.createServer();
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "测试" }] }) });
    assert.equal(response.status, 422);
    const body = await response.json() as any;
    assert.equal(body.error.code, "QWEN_SUBMIT_FAILED");
    assert.match(body.error.message, /提交千问办公任务.*ECONNRESET/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

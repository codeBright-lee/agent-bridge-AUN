import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import fs = require("node:fs/promises");
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import type { PluginContext } from "../src-ts/plugin";

const { WebSocketServer } = require("ws");
const localSocket = { skip: process.platform === "win32", timeout: 15_000 };

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const end = Date.now() + 6000;
  while (!check() && Date.now() < end) await delay(10);
  assert.ok(check(), label);
}

async function server(t: any, rejectedReconnects = 0) {
  const directory = await fs.mkdtemp(join(tmpdir(), "ct-reconnect-")), socketPath = join(directory, "socket");
  const http = createServer(), clients = new Set<any>(), messages: any[] = [];
  let handshakes = 0, latest: any, holdInitialize = false, disconnectRead = false, initialize: (() => void) | undefined;
  const ws = new WebSocketServer({ server: http, verifyClient: (_info: unknown, done: Function) => {
    handshakes++;
    done(handshakes === 1 || handshakes > rejectedReconnects + 1, 503);
  } });
  ws.on("connection", (socket: any) => {
    clients.add(socket); latest = socket;
    socket.on("message", (data: Buffer) => {
      const m = JSON.parse(data.toString()); messages.push(m);
      const send = (result: unknown) => socket.send(JSON.stringify({ id: m.id, result }));
      if (m.method === "initialize") {
        initialize = () => send({ userAgent: "test" });
        if (!holdInitialize) initialize();
      }
      if (m.method === "thread/queue/add") socket.terminate();
      if (m.method === "thread/read" && disconnectRead) { disconnectRead = false; socket.terminate(); return; }
      if (m.method === "thread/read" || m.method === "thread/resume") send({ thread: { id: m.params.threadId, status: { type: "idle" } } });
      if (m.method === "thread/goal/get") send({ goal: null });
    });
  });
  await new Promise<void>(resolve => http.listen(socketPath, resolve));
  const client = new CodexAppServerClient({ socketPath });
  t.after(async () => {
    client.close(); for (const socket of clients) socket.terminate();
    await new Promise<void>(resolve => http.close(() => resolve())); await fs.rm(directory, { recursive: true, force: true });
  });
  return { client, directory, socketPath, messages, get handshakes() { return handshakes; },
    disconnect: () => latest.terminate(), breakRead: () => { disconnectRead = true; }, hold: () => { holdInitialize = true; }, release: () => initialize!() };
}

test("断线后无需新请求，首次重连失败时第二次自动恢复且不重发原消息", localSocket, async t => {
  const fixture = await server(t, 1), { client, messages } = fixture;
  await client.connect(); const identity = client.getIdentity(), cursor = client.threadEvents("original").cursor;
  const oldSocket = (client as any).socket;
  await assert.rejects(client.request("thread/queue/add", { threadId: "original", input: [] }), /断开|未知/);
  await waitFor(() => fixture.handshakes === 3 && client.connected(), "两次自动重连后应恢复");
  assert.equal(client.getIdentity(), identity);
  assert.equal(messages.filter(m => m.method === "thread/queue/add").length, 1);
  assert.throws(() => client.threadEvents("original", cursor), { code: "CODEX_EVENTS_RESET" });
  await client.subscribeThread("original");
  assert.deepEqual(messages.find(m => m.method === "thread/resume").params, { threadId: "original", excludeTurns: true });
  oldSocket.emit("close"); assert.equal(client.connected(), true, "旧连接的迟到事件不能破坏新连接");
  fixture.disconnect(); await waitFor(() => fixture.handshakes === 4 && client.connected(), "下一次独立断线仍应自动恢复");
});

test("连续两次自动重连失败后停止，不因失败连接的关闭事件开启新一轮", localSocket, async t => {
  const fixture = await server(t, Infinity);
  await fixture.client.connect(); fixture.disconnect();
  await waitFor(() => fixture.handshakes === 3, "应完成两次重连尝试");
  await delay(3200);
  assert.equal(fixture.handshakes, 3); assert.equal(fixture.client.connected(), false);
});

test("主动关闭取消待执行的自动重连", localSocket, async t => {
  const fixture = await server(t);
  await fixture.client.connect(); fixture.disconnect();
  await waitFor(() => !fixture.client.connected(), "应观察到断线");
  fixture.client.close(); await delay(3200);
  assert.equal(fixture.handshakes, 1);
  await assert.rejects(fixture.client.connect(), { code: "CODEX_CLOSED" });
});

test("重连正在初始化时关闭，不重新建立后台连接", localSocket, async t => {
  const fixture = await server(t);
  await fixture.client.connect(); fixture.hold(); fixture.disconnect();
  await waitFor(() => fixture.messages.filter(m => m.method === "initialize").length === 2, "应进入重连初始化");
  assert.equal(fixture.client.connected(), false, "初始化未确认不能报告 ready");
  fixture.client.close(); await delay(3200);
  assert.equal(fixture.handshakes, 2); assert.equal(fixture.client.connected(), false);
});

test("初始化成功前不能报告就绪或投递普通请求", localSocket, async t => {
  const fixture = await server(t); fixture.hold();
  const connecting = fixture.client.connect();
  await waitFor(() => fixture.messages.some(m => m.method === "initialize"), "应进入初始化");
  try {
    assert.equal(fixture.client.connected(), false);
    await assert.rejects(fixture.client.request("thread/queue/add", {}), { code: "CODEX_NOT_CONNECTED" });
    assert.equal(fixture.messages.some(m => m.method === "thread/queue/add"), false);
  } finally { fixture.release(); await connecting; }
  assert.equal(fixture.client.connected(), true);
});

test("重连发现原 socket 身份变化时保留旧身份并拒绝初始化", localSocket, async t => {
  const fixture = await server(t), { client } = fixture;
  await client.connect(); const identity = client.getIdentity();
  const stat = fs.stat;
  const probe = t.mock.method(fs, "stat", async (...args: Parameters<typeof fs.stat>) => {
    const info = await (stat as Function)(...args);
    return Object.assign(info, { ino: info.ino + 1 });
  });
  fixture.disconnect();
  await waitFor(() => probe.mock.callCount() >= 2, "应核验两次重连身份");
  assert.equal(client.connected(), false); assert.equal(client.getIdentity(), identity);
  assert.equal(fixture.messages.filter(m => m.method === "initialize").length, 1);
});

test("插件断线及重连后原游标失效均可触发既有 AUN 续订", localSocket, async t => {
  const fixture = await server(t, 1), plugin = new CodexTunnelPlugin(), logs: unknown[] = [];
  const logger = Object.fromEntries(["info", "warn", "error"].map(level => [level, (text: string, data: unknown) => logs.push({ level, text, data })]));
  await plugin.activate({ dataDir: fixture.directory, config: { socketPath: fixture.socketPath, terminalIdleTimeoutMs: 0 }, logger } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  const events = plugin.abilities.find(item => item.definition.path === "agent/session/events")!;
  const invocation = { path: "agent/session/events", providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", signal: new AbortController().signal };
  const before = await events.handler({ sessionId: "original" }, invocation) as any;
  fixture.disconnect(); await waitFor(() => pluginClientDisconnected(plugin), "插件应报告断线");
  await assert.rejects(events.handler({ sessionId: "original", cursor: before.cursor }, invocation), { code: "CODEX_EVENTS_RESET" });
  await waitFor(() => !pluginClientDisconnected(plugin), "插件应自动恢复 ready");
  assert.equal((await plugin.health()).status, "ready");
  await assert.rejects(events.handler({ sessionId: "original", cursor: before.cursor }, invocation), { code: "CODEX_EVENTS_RESET" });
  assert.equal((await events.handler({ sessionId: "original" }, invocation) as any).sessionId, "original");
  assert.ok(logs.some(log => JSON.stringify(log).includes("重连")), "应记录自动重连结果");
  assert.equal(fixture.messages.some(m => m.method === "thread/queue/add"), false);
});

function pluginClientDisconnected(plugin: CodexTunnelPlugin): boolean { return !(plugin as any).client.connected(); }

test("事件读取途中断线也返回可恢复标记，不终止原话题持续同步", localSocket, async t => {
  const fixture = await server(t), plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: fixture.directory, config: { socketPath: fixture.socketPath, terminalIdleTimeoutMs: 0 }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  fixture.breakRead();
  const events = plugin.abilities.find(item => item.definition.path === "agent/session/events")!;
  await assert.rejects(events.handler({ sessionId: "original" }, { path: "agent/session/events", providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", signal: new AbortController().signal }), { code: "CODEX_EVENTS_RESET" });
});

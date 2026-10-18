import assert from "node:assert/strict";
import test from "node:test";
import { QwenworkPlugin, qwenworkManifest } from "../src-ts/plugins/qwenwork";
import { resolveRuntimePort } from "../src-ts/plugin";
import { assistantMessageSelector, freshAssistantMessages } from "../src-ts/plugins/qwenwork/cdp-client";

test("qwenwork manifest declares the dynamic plugin contract", () => {
  assert.equal(qwenworkManifest.id, "qwenwork");
  assert.equal(qwenworkManifest.entry, "dist/index.js");
  assert.deepEqual(qwenworkManifest.capabilities, ["chat", "openai-compatible", "health"]);
  assert.equal(qwenworkManifest.defaults.cdpPort, 9228);
  assert.equal(qwenworkManifest.defaults.httpPort, 17893);
});

test("桌面插件端口按配置、守护进程运行时、环境变量和默认值优先级解析", () => {
  const original = process.env.QWEN_CDP_PORT;
  process.env.QWEN_CDP_PORT = "9238";
  try {
    assert.equal(resolveRuntimePort({ cdpPort: 9240 }, { ports: { qwenwork: 9239 } }, "qwenwork", "QWEN_CDP_PORT", 9228), 9239);
    assert.equal(resolveRuntimePort({}, { ports: { qwenwork: 9239 } }, "qwenwork", "QWEN_CDP_PORT", 9228), 9239);
    assert.equal(resolveRuntimePort({}, undefined, "qwenwork", "QWEN_CDP_PORT", 9228), 9238);
  } finally {
    if (original === undefined) delete process.env.QWEN_CDP_PORT; else process.env.QWEN_CDP_PORT = original;
  }
});

test("assistant reply detection uses message ids and contenteditable selector", () => {
  assert.match(assistantMessageSelector, /contenteditable|data-message-id/);
  const before = new Set(["old"]);
  const fresh = freshAssistantMessages(before, [
    { id: "old", text: "previous" },
    { id: "new", text: "reply" },
    { id: "empty", text: "  " },
  ]);
  assert.deepEqual(fresh, [{ id: "new", text: "reply" }]);
});

test("真实心跳只接受千问原样返回的校验码", async () => {
  const { verifyQwenHeartbeatReply } = await import("../src-ts/plugins/qwenwork/cdp-client");
  assert.equal(verifyQwenHeartbeatReply("MAB_QWEN_HEARTBEAT_123", "MAB_QWEN_HEARTBEAT_123"), true);
  assert.throws(() => verifyQwenHeartbeatReply("MAB_QWEN_HEARTBEAT_123", "API不可用"), /真实对话心跳未通过/);
  assert.throws(() => verifyQwenHeartbeatReply("MAB_QWEN_HEARTBEAT_123", "MAB_QWEN_HEARTBEAT_123，请稍候"), /真实对话心跳未通过/);
});

test("心跳轮询只在完整校验码出现时通过，不接受稳定的部分回复", async () => {
  const { isQwenHeartbeatReplyComplete } = await import("../src-ts/plugins/qwenwork/cdp-client");
  assert.equal(isQwenHeartbeatReplyComplete("MAB_QWEN_HEARTBEAT_12", "MAB_QWEN_HEARTBEAT_12345678"), false);
  assert.equal(isQwenHeartbeatReplyComplete("MAB_QWEN_HEARTBEAT_12345678", "MAB_QWEN_HEARTBEAT_12345678"), true);
  assert.equal(isQwenHeartbeatReplyComplete("API不可用", "MAB_QWEN_HEARTBEAT_12345678"), false);
});

test("真实聊天心跳每 30 分钟最多发送一次，期间仍检查 CDP", async () => {
  let heartbeats = 0;
  let healthChecks = 0;
  const plugin = new QwenworkPlugin({ healthIntervalMs: 60_000, httpPort: 0, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, direct: async () => "unused",
    healthCheck: async () => { healthChecks++; },
    chatHeartbeat: async () => { heartbeats++; },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    const internal = plugin as any;
    for (let index = 0; index < 100 && (heartbeats === 0 || internal.checking); index++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(heartbeats, 1);
    internal.lastHeartbeat = new Date(Date.now() - 10 * 60_000).toISOString();
    await internal.checkHealth();
    assert.equal(heartbeats, 1);
    assert.equal(healthChecks, 1);
    internal.lastHeartbeat = new Date(Date.now() - 30 * 60_000 - 1).toISOString();
    await internal.checkHealth();
    assert.equal(heartbeats, 2);
  } finally { await plugin.deactivate("stop"); }
});

test("页面健康但真实回复失败时不能就绪，重启后仍须真实验证通过", async () => {
  let healthy = false;
  let restarts = 0;
  let checks = 0;
  const plugin = new QwenworkPlugin({ healthIntervalMs: 5, httpPort: 0, restartDesktop: async () => { restarts++; healthy = true; }, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, direct: async () => "unused", healthCheck: async () => undefined,
    chatHeartbeat: async () => { checks++; if (!healthy) throw new Error("真实对话心跳未通过：API不可用"); },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    assert.notEqual((await plugin.health()).status, "ready");
    for (let index = 0; index < 100 && restarts === 0; index++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(restarts, 1);
    assert.ok(checks >= 3);
    assert.equal((await plugin.health()).status, "ready");
    assert.ok((await plugin.health()).details?.lastHeartbeat);
  } finally { await plugin.deactivate("stop"); }
});

test("千问返回 API 不可用时将本次请求失败并立即恢复，不重复发送任务", async () => {
  let restarts = 0;
  let sends = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, restartDesktop: async () => { restarts++; }, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, healthCheck: async () => undefined,
    direct: async () => { sends++; return "API不可用"; },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await assert.rejects(plugin.handle({ task: "执行任务" }), /千问生成接口不可用/);
    assert.equal(restarts, 1);
    assert.equal(sends, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("qwenwork plugin implements lifecycle without sending a second AUN message", async () => {
  const plugin = new QwenworkPlugin({
    client: {
      connect: async () => undefined,
      close: () => undefined,
      direct: async (text: string) => `echo:${text}`,
      send: async () => undefined,
      connected: () => true,
    },
    httpPort: 0,
  });
  await plugin.activate({ config: {}, dataDir: ".", logger: { info() {}, error() {} } });
  assert.deepEqual(await plugin.handle({ task: "hi" }), { text: "echo:hi" });
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate("stop");
  assert.equal((await plugin.health()).status, "stopped");
});

test("千问办公 /new 调用真实新任务并返回逻辑会话标识", async () => {
  let created = 0;
  const plugin = new QwenworkPlugin({
    client: { connect: async () => undefined, close: () => undefined, connected: () => true, send: async () => undefined, direct: async () => "回复", createSession: async () => { created++; } },
    httpPort: 0,
  });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    assert.deepEqual(plugin.sessionOperations, ["new"]);
    assert.deepEqual(await plugin.controlSession({ operation: "new", sessionId: "qwen-session", name: "测试" }), { text: "千问办公已创建新会话", sessionId: "qwen-session" });
    assert.equal(created, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("千问办公没有真实新任务能力时拒绝 /new", async () => {
  const plugin = new QwenworkPlugin({ client: { connect: async () => undefined, close: () => undefined, connected: () => true, send: async () => undefined, direct: async () => "回复" }, httpPort: 0 });
  await plugin.activate({ config: {}, dataDir: "." });
  try { assert.deepEqual(plugin.sessionOperations, []); await assert.rejects(plugin.controlSession({ operation: "new", sessionId: "qwen-session" }), /不支持新建会话/); }
  finally { await plugin.deactivate("stop"); }
});

test("千问 CDP 仅在新任务状态校验通过后确认创建成功", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const original = globalThis.WebSocket;
  let allowClick = true;
  class TestWebSocket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(_url: string) { queueMicrotask(() => this.onopen?.()); }
    send(raw: string) {
      const request = JSON.parse(raw);
      const expression = request.params.expression as string;
      const value = expression.includes("button[aria-label") ? allowClick
        : expression.includes("const state =") ? true
        : expression.includes("url: location.href") ? { url: "file:///index.html?windowId=main&chat=old", messages: 4, input: true }
        : "ok";
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value } } }) }));
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  const client = new QwenCdpClient({ fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "file:///index.html?windowId=main", webSocketDebuggerUrl: "ws://test" }])) });
  try {
    await client.connect();
    await client.createSession();
    allowClick = false;
    await assert.rejects(client.createSession(), /新任务入口未找到或不可用/);
  } finally { client.close(); globalThis.WebSocket = original; }
});

test("定时健康检查失败时只执行一次桌面恢复并重新连接", async () => {
  let healthy = false;
  let restartCount = 0;
  let connectCount = 0;
  const plugin = new QwenworkPlugin({
    healthIntervalMs: 5,
    restartDesktop: async () => { restartCount += 1; healthy = true; },
    client: {
      connect: async () => { connectCount += 1; },
      close: () => undefined,
      direct: async (text: string) => `echo:${text}`,
      send: async () => undefined,
      connected: () => true,
      healthCheck: async () => { if (!healthy) throw new Error("千问主页面无响应"); },
    },
    httpPort: 0,
  });
  await plugin.activate({ config: {}, dataDir: ".", logger: { info() {}, error() {} } });
  for (let index = 0; index < 100 && restartCount === 0; index++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(restartCount, 1);
  assert.equal(connectCount, 2);
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate("stop");
});

test("请求失败后恢复再接受新请求，避免把同一任务自动发送两次", async () => {
  let restarts = 0;
  let calls = 0;
  const plugin = new QwenworkPlugin({
    httpPort: 0,
    restartDesktop: async () => { restarts++; },
    client: {
      connect: async () => undefined, close: () => undefined, connected: () => true,
      send: async () => undefined, healthCheck: async () => undefined,
      direct: async () => { if (++calls === 1) throw new Error("千问办公 UI 超时未返回回复"); return "新请求成功"; },
    },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await assert.rejects(plugin.handle({ task: "可能产生副作用的任务" }), /超时/);
    assert.equal(calls, 1);
    assert.deepEqual(await plugin.handle({ task: "新请求" }), { text: "新请求成功" });
    assert.equal(restarts, 1);
    assert.equal(calls, 2);
    assert.ok((await plugin.health()).details?.lastHeartbeat);
  } finally { await plugin.deactivate("stop"); }
});

test("桌面恢复失败后继续定时重试，停用后不再重启", async () => {
  let attempts = 0;
  let healthy = false;
  const plugin = new QwenworkPlugin({
    healthIntervalMs: 5, httpPort: 0,
    restartDesktop: async () => { if (++attempts === 1) throw new Error("启动暂时失败"); healthy = true; },
    client: {
      connect: async () => undefined, close: () => undefined, connected: () => true,
      direct: async () => "ok", send: async () => undefined,
      healthCheck: async () => { if (!healthy) throw new Error("页面失联"); },
    },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    for (let index = 0; index < 100 && attempts < 2; index++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(attempts, 2);
    assert.equal((await plugin.health()).status, "ready");
  } finally { await plugin.deactivate("stop"); }
  healthy = false;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(attempts, 2);
});

test("中继模式绕过千问 CDP 并原样返回 DSH 回复", async () => {
  const calls: string[] = [];
  let targetStatus = "ready";
  const plugin = new QwenworkPlugin({ client: {
    connect: async () => { calls.push("connect"); },
    close: () => { calls.push("close"); },
    direct: async () => { calls.push("direct"); return "千问回复"; },
    send: async () => undefined,
    connected: () => false,
  }, httpPort: 0 });
  await plugin.activate({ config: { relayTarget: "dsh" }, dataDir: ".", logger: { info() {}, error() {} },
    callPlugin: async (id, request) => { calls.push(`${id}:${request.task}`); return { text: "DSH 原文" }; },
    pluginStatus: () => targetStatus as "ready" | "disabled",
  });
  assert.deepEqual(await plugin.handle({ task: "原始问题" }), { text: "DSH 原文" });
  assert.deepEqual(calls, ["dsh:原始问题"]);
  assert.equal((await plugin.health()).status, "ready");
  targetStatus = "disabled";
  assert.equal((await plugin.health()).status, "degraded");
  await plugin.deactivate("stop");
  assert.deepEqual(calls, ["dsh:原始问题"]);
});

test("中继模式拒绝非 DSH 目标", async () => {
  const plugin = new QwenworkPlugin({ httpPort: 0 });
  await assert.rejects(() => plugin.activate({ config: { relayTarget: "qwenwork" }, dataDir: ".", logger: { info() {}, error() {} } }), /中继目标/);
});

test("CDP 端口不可达时给出可读的启动提示", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient({ port: 9226, fetchImpl: async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); } });
  await assert.rejects(client.connect(), /无法连接千问办公 CDP 端口 9226.*--remote-debugging-port=9226.*ECONNREFUSED/);
});

test("CDP 仍连接但页面失效时心跳失败，断线后清理连接并可重新连接", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const original = globalThis.WebSocket;
  let latest: TestWebSocket;
  class TestWebSocket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(_url: string) { latest = this; queueMicrotask(() => this.onopen?.()); }
    send(raw: string) {
      const request = JSON.parse(raw);
      const value = request.params.expression.includes("Boolean(window.electronTRPC") ? false : "ok";
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value } } }) }));
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  const client = new QwenCdpClient({ fetchImpl: async () => new Response(JSON.stringify([
    { type: "page", url: "file:///index.html?windowId=main", webSocketDebuggerUrl: "ws://test" },
  ])) });
  try {
    await client.connect();
    assert.equal(client.connected(), true);
    await assert.rejects(client.healthCheck(), /主页面或输入框无响应/);
    latest!.close();
    assert.equal(client.connected(), false);
    await client.connect();
    assert.equal(client.connected(), true);
  } finally { client.close(); globalThis.WebSocket = original; }
});

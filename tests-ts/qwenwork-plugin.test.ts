import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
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

test("空闲真实心跳每 2 小时最多执行一次，期间只检查 CDP", async () => {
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
    await internal.checkHealth();
    assert.equal(heartbeats, 1);
    assert.equal(healthChecks, 1);
    internal.lastHeartbeatAttempt = new Date(Date.now() - 2 * 60 * 60_000 - 1).toISOString();
    await internal.checkHealth();
    assert.equal(heartbeats, 2);
    assert.equal(healthChecks, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("新会话操作结束前即使 CDP 断开也不检测或重启", async () => {
  let connected = true;
  let restarts = 0;
  let checks = 0;
  let release!: () => void;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000,
    restartDesktop: async () => { restarts++; connected = true; },
    client: {
      connect: async () => undefined, close: () => undefined, connected: () => connected,
      direct: async () => "完成", send: async () => undefined,
      healthCheck: async () => { checks++; },
      createSession: async () => { await new Promise<void>((resolve) => { release = resolve; }); },
    },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  const internal = plugin as any;
  await internal.requestQueue;
  const operation = plugin.controlSession({ operation: "new", sessionId: "新会话" });
  try {
    // 等待队列进入真实会话操作，保持操作尚未结束。
    await new Promise<void>((resolve) => setImmediate(resolve));
    connected = false;
    const checksBefore = checks;
    await internal.checkHealth();
    await internal.recover();
    assert.equal(checks, checksBefore);
    assert.equal(restarts, 0);
    release();
    await operation;
    await internal.checkHealth();
    assert.equal(restarts, 1);
  } finally { release?.(); await operation; await plugin.deactivate("stop"); }
});

test("任务期间不执行健康检测", async () => {
  let heartbeats = 0;
  let started = false;
  let release!: () => void;
  const plugin = new QwenworkPlugin({ httpPort: 0, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined,
    direct: async () => { started = true; await new Promise<void>((resolve) => { release = resolve; }); return "完成"; },
    healthCheck: async () => undefined,
    chatHeartbeat: async () => { heartbeats++; },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    const internal = plugin as any;
    for (let index = 0; index < 100 && heartbeats === 0; index++) await new Promise((resolve) => setTimeout(resolve, 5));
    const task = plugin.handle({ task: "执行任务" });
    for (let index = 0; index < 100 && !started; index++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(started, true);
    const checksBeforeTaskHealthCheck = heartbeats;
    await internal.checkHealth();
    assert.equal(heartbeats, checksBeforeTaskHealthCheck);
    release();
    await task;
  } finally { await plugin.deactivate("stop"); }
});

test("健康通信失败但 CDP 仍连接时不重启桌面", async () => {
  let restarts = 0;
  const plugin = new QwenworkPlugin({ healthIntervalMs: 5, httpPort: 0, restartDesktop: async () => { restarts++; }, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, direct: async () => "unused",
    healthCheck: async () => { throw new Error("千问接口暂时不可用"); },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(restarts, 0);
    assert.equal((await plugin.health()).status, "degraded");
  } finally { await plugin.deactivate("stop"); }
});

test("千问返回 API 不可用时本次请求失败但不重启客户端", async () => {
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
    assert.equal(restarts, 0);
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
        : expression.includes("url: location.href") ? { url: "file:///index.html?windowId=main&chat=old", messages: 4, input: "" }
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

test("千问空白新任务页重复 /new 不要求 URL 再次变化", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient({ timeoutMs: 1 });
  const editor = { innerText: "" };
  let clicks = 0;
  let url = "file:///index.html?chat=old";
  const document = {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector === ".new-task-model-selector" ? {} : selector.includes('aria-label="新任务"') ? { click() { clicks++; url = "file:///index.html?chat=blank"; }, getAttribute() { return null; } } : null,
    querySelectorAll: () => [],
  };
  (client as any).evaluate = async (expression: string) => runInNewContext(expression, { document, location: { get href() { return url; } } });
  await client.createSession();
  await client.createSession();
  assert.equal(clicks, 0);
});

test("千问只有用户消息的任务不能按空白新任务直接确认", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient();
  const editor = { innerText: "" };
  let blank = false;
  let clicks = 0;
  const document = {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor
      : selector === ".new-task-model-selector" ? (blank ? {} : null)
      : selector.includes('aria-label="新任务"') ? { click() { clicks++; blank = true; }, getAttribute() { return null; } } : null,
    querySelectorAll: (selector: string) => selector === "[data-message-id]" && !blank ? [{}] : [],
  };
  (client as any).evaluate = async (expression: string) => runInNewContext(expression, { document, location: { get href() { return `file:///index.html?chat=${blank ? "new" : "old"}`; } } });
  await client.createSession();
  assert.equal(clicks, 1);
});

test("千问点击发送按钮并确认提交，Enter 无效时仍能得到本轮回复", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient({ timeoutMs: 10 });
  const editor = { innerText: "", focus() {} };
  let sent = false;
  let inserted = 0;
  const reply = { innerText: "本轮回复", getAttribute() { return "assistant-new"; } };
  const document = {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('aria-label="发送消息"') ? { disabled: false, getAttribute() { return null; }, click() { sent = true; editor.innerText = ""; } } : null,
    querySelectorAll: () => sent ? [reply] : [],
  };
  const window = {};
  (client as any).evaluate = async (expression: string) => runInNewContext(expression, { document, window, location: { href: "file:///index.html?chat=current" } });
  (client as any).cdp = async (method: string, params: { text?: string }) => {
    if (method === "Input.insertText") { inserted++; editor.innerText += params.text; }
  };
  assert.equal(await client.direct("你好", 10_000), "本轮回复");
  assert.equal(sent, true);
  editor.innerText = "用户草稿";
  await assert.rejects(client.direct("后台检测", 1, undefined, "MAB_QWEN_ABC"), /跳过后台健康检测/);
  assert.equal(inserted, 1);
  assert.equal(editor.innerText, "用户草稿");
});

test("千问真实通信失败后 CDP 检查通过仍保持降级，真实回复后才恢复", async () => {
  let fail = true;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, healthCheck: async () => undefined, chatHeartbeat: async () => undefined,
    direct: async () => { if (fail) throw new Error("千问办公 UI 超时未返回回复"); return "回复"; },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await (plugin as any).requestQueue;
    await assert.rejects(plugin.handle({ task: "请求" }), /超时/);
    assert.equal((await plugin.health()).status, "degraded");
    await (plugin as any).checkHealth();
    assert.equal((await plugin.health()).status, "degraded");
    fail = false;
    await plugin.handle({ task: "再次请求" });
    assert.equal((await plugin.health()).status, "ready");
  } finally { await plugin.deactivate("stop"); }
});

test("千问停用等待进行中的健康检查，避免重载重复发送心跳", async () => {
  let release!: () => void;
  const plugin = new QwenworkPlugin({ httpPort: 0, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, direct: async () => "回复",
    healthCheck: async () => undefined, chatHeartbeat: async () => { await new Promise<void>(resolve => { release = resolve; }); },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  const internal = plugin as any;
  for (let index = 0; index < 100 && !internal.checking; index++) await new Promise(resolve => setTimeout(resolve, 1));
  const stopping = plugin.deactivate("reload");
  let finished = false;
  void stopping.then(() => { finished = true; });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(finished, false);
  release();
  await stopping;
  assert.equal(finished, true);
});

test("定时健康检查失败时只执行一次桌面恢复并重新连接", async () => {
  let healthy = false;
  let connected = true;
  let restartCount = 0;
  let connectCount = 0;
  const plugin = new QwenworkPlugin({
    healthIntervalMs: 5,
    restartDesktop: async () => { restartCount += 1; healthy = true; connected = true; },
    client: {
      connect: async () => { connectCount += 1; },
      close: () => undefined,
      direct: async (text: string) => `echo:${text}`,
      send: async () => undefined,
      connected: () => connected,
      healthCheck: async () => { if (!healthy) throw new Error("千问主页面无响应"); },
    },
    httpPort: 0,
  });
  connected = false;
  await plugin.activate({ config: {}, dataDir: ".", logger: { info() {}, error() {} } });
  for (let index = 0; index < 100 && (restartCount === 0 || connectCount < 2); index++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(restartCount, 1);
  assert.equal(connectCount, 2);
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate("stop");
});

test("任务超时不重启客户端，后续请求仍可继续", async () => {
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
    assert.equal(restarts, 0);
    assert.equal(calls, 2);
  } finally { await plugin.deactivate("stop"); }
});

test("CDP 仍连接时恢复请求无操作", async () => {
  let restarts = 0;
  let closes = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, restartDesktop: async () => { restarts++; }, client: {
    connect: async () => undefined, close: () => { closes++; }, connected: () => true,
    send: async () => undefined, direct: async () => "unused", healthCheck: async () => undefined,
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await (plugin as any).recover();
    assert.equal(restarts, 0);
    assert.equal(closes, 0);
  } finally { await plugin.deactivate("stop"); }
});

test("桌面恢复失败后继续定时重试，停用后不再重启", async () => {
  let attempts = 0;
  let healthy = false;
  let connected = false;
  const plugin = new QwenworkPlugin({
    healthIntervalMs: 5, httpPort: 0,
    restartDesktop: async () => { if (++attempts === 1) throw new Error("启动暂时失败"); healthy = true; connected = true; },
    client: {
      connect: async () => undefined, close: () => undefined, connected: () => connected,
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

test("千问结构化回复保留图片附件并经同一任务队列返回", async () => {
  const response = { text: "图片已生成", attachments: [{ kind: "image" as const, filename: "猫捉鱼.jpg", contentType: "image/jpeg", data: new Uint8Array([255, 216, 255]) }] };
  const plugin = new QwenworkPlugin({ httpPort: 0, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, direct: async () => { throw new Error("不应退回纯文本接口"); },
    complete: async () => response,
  } as any });
  await plugin.activate({ config: {}, dataDir: "." });
  try { assert.deepEqual(await plugin.handle({ task: "生成图片" }), response); }
  finally { await plugin.deactivate("stop"); }
});

test("千问将入站附件透传给桌面客户端，不能静默降为纯文本", async () => {
  const attachments = [{ kind: "file" as const, filename: "校验.txt", contentType: "text/plain", data: new TextEncoder().encode("随机内容") }];
  let received: unknown;
  const client = { connect: async () => undefined, close: () => undefined, connected: () => true, send: async () => undefined, direct: async () => "", complete: async (...args: unknown[]) => { received = args[4]; return { text: "已读取" }; }, attachmentInput: true };
  const plugin = new QwenworkPlugin({ httpPort: 0, client });
  await plugin.activate({ config: {}, dataDir: "." });
  try { assert.equal(plugin.attachmentInput, true); await plugin.handle({ task: "读取附件", attachments }); assert.deepEqual(received, attachments); }
  finally { await plugin.deactivate("stop"); }
});

test("千问新版停止按钮出现时禁止新建会话或发送，避免打断媒体生成", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient() as any;
  let clicked = false;
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelector: (selector: string) => selector.includes('aria-label="停止"') ? {} : selector.includes('aria-label="新任务"') ? { click() { clicked = true; } } : null }, window: {} });
  await assert.rejects(client.createSession(), /正在生成回复/);
  assert.equal(clicked, false);
});

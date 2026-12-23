import { qwenTestPage } from "./qwenwork-test-page";
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { QwenworkPlugin, qwenworkManifest } from "../src-ts/plugins/qwenwork";
import { resolveRuntimePort } from "../src-ts/plugin";
import { assistantMessageSelector, freshAssistantMessages, mergeAssistantMessages } from "../src-ts/plugins/qwenwork/cdp-client";

test("千问冷启动主窗口超过三十秒才出现时，首条请求仍等待同一次启动", async t => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { waitFor } = await import("../src-ts/plugins/desktop-launch");
  const root = await mkdtemp(join(tmpdir(), "qwen-cold-start-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executablePath = join(root, "QwenWorkCN.exe");
  await writeFile(executablePath, "");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const readyAt = Date.now() + 35_000;
  let launches = 0;
  const plugin = new QwenworkPlugin() as any;
  plugin.stopped = false;
  plugin.context = { config: { executablePath }, desktop: { recover: async (request: any) => {
    launches++;
    return waitFor(request.connect, request.timeoutMs, 250);
  } } };
  const result = plugin.startDesktop({ connect: async () => { if (Date.now() < readyAt) throw new Error("主窗口尚未出现"); } });
  void result.catch(() => undefined);
  // 等待真实文件定位结束，再推进模拟的桌面冷启动时钟。
  while (!launches) await new Promise<void>(resolve => setImmediate(resolve));
  for (let second = 0; second < 40; second++) {
    t.mock.timers.tick(1000);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  await result;
  assert.equal(launches, 1);
});

test("千问冷启动连接不能在输入框挂载前返回成功", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    close() { this.readyState = 3; }
  } as unknown as typeof WebSocket;
  const client = new QwenCdpClient({ timeoutMs: 5000, fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "file:///index.html#windowId=main", webSocketDebuggerUrl: "ws://localhost/page" }])) }) as any;
  let ready = false;
  let connected = false;
  client.evaluate = async (expression: string) => expression.includes("querySelectorAll") ? ready : true;
  const result = client.connect().then(() => { connected = true; });
  void result.catch(() => undefined);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(connected, false, "只有 WebSocket 不代表输入框已经可用");
  ready = true;
  t.mock.timers.tick(250);
  await result;
  client.close();
});

test("千问超时诊断只报告当前对话等待的权限及路径，不批准也不停止任务", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient() as any;
  const queries: string[] = [];
  client.evaluate = async () => true;
  client.trpc = async (path: string, type: string) => {
    queries.push(`${type}:${path}`);
    return { result: { type: "data", data: { json: [
      { chatId: "other", pendingInteractions: [{ kind: "permission", toolName: "Write", toolInput: { path: "其它任务.txt" } }] },
      { chatId: "current", pendingInteractions: [{ kind: "permission", toolName: "SandboxFileAccess", toolInput: { operation: "create", path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\Dictionaries" } }] },
    ] } } };
  };
  const error = await client.permissionStatus("file:///index.html?chat=prefixcurrent");
  assert.match(error, /QWEN_PERMISSION_REQUIRED.*SandboxFileAccess/);
  assert.match(error, /Dictionaries/);
  assert.ok(!error.includes("其它任务.txt"));
  assert.deepEqual(queries, ["query:agent.getAllStreamingStates"]);
  assert.equal(await client.permissionStatus("file:///index.html?chat=absent"), undefined);
  client.evaluate = async (expression: string) => {
    if (expression.includes("千问桌面端正在生成回复")) throw new Error("千问桌面端正在生成回复");
    if (expression === "location.href") return "file:///index.html?chat=prefixcurrent";
    return true;
  };
  await assert.rejects(client.ensureVisible(), /QWEN_PERMISSION_REQUIRED.*Dictionaries/);
});

test("qwenwork manifest declares the dynamic plugin contract", () => {
  assert.equal(qwenworkManifest.id, "qwenwork");
  assert.equal(qwenworkManifest.entry, "dist/index.js");
  assert.deepEqual(qwenworkManifest.capabilities, ["chat", "openai-compatible", "health", "model-provider", "desktop-layouts"]);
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

test("千问同一消息的多个正文 part 会合并，避免只取到最后一段", () => {
  assert.deepEqual(mergeAssistantMessages([
    { id: "new", text: "第一段" },
    { id: "new", text: "第二段" },
    { id: "other", text: "另一条" },
  ]), [
    { id: "new", text: "第一段第二段" },
    { id: "other", text: "另一条" },
  ]);
  assert.deepEqual(freshAssistantMessages(new Set(), [
    { id: "new", text: "第一段" },
    { id: "new", text: "第二段" },
  ]), [{ id: "new", text: "第一段第二段" }]);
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

test("空闲、降级和重载均不发送心跳，也不调用 CDP 探测", async () => {
  let probes = 0;
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, direct: async () => "回复",
    healthCheck: async () => { probes++; }, chatHeartbeat: async () => { probes++; },
  };
  const plugin = new QwenworkPlugin({ healthIntervalMs: 60_000, httpPort: 0, client });
  await plugin.activate({ config: {}, dataDir: "." });
  await (plugin as any).requestQueue;
  await (plugin as any).checkHealth();
  assert.equal(probes, 0);
  await plugin.deactivate("reload");
  await plugin.activate({ config: {}, dataDir: "." });
  await (plugin as any).requestQueue;
  assert.equal(probes, 0);
  await plugin.deactivate("stop");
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
    assert.equal(restarts, 0);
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

test("健康轮询不探测桌面页面，也不因接口故障重启桌面", async () => {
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
    assert.equal((await plugin.health()).status, "ready");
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

test("千问办公仅在重载时请求结束桌面进程", async () => {
  let restarts = 0;
  const client = {
    connect: async () => undefined,
    close: () => undefined,
    connected: () => true,
    send: async () => undefined,
    direct: async () => "回复",
  };
  const plugin = new QwenworkPlugin({ client, httpPort: 0, restartDesktop: async () => { restarts++; } });
  await plugin.activate({ config: {}, dataDir: "." });
  await plugin.deactivate("reload");
  assert.equal(restarts, 1);
  await plugin.activate({ config: {}, dataDir: "." });
  await plugin.deactivate("stop");
  assert.equal(restarts, 1);
});

test("千问办公升级清理保留桌面进程", async () => {
  let restarts = 0;
  let closed = 0;
  const plugin = new QwenworkPlugin({
    httpPort: 0, restartDesktop: async () => { restarts++; },
    client: { connect: async () => undefined, close: () => { closed++; }, connected: () => true, send: async () => undefined, direct: async () => "回复" },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  await plugin.deactivate("reload", { preserveDesktop: true });
  assert.equal(restarts, 0);
  assert.equal(closed, 1);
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

test("千问模型来源按个人助理会话恢复桌面会话并保留取消信号", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "qwen-model-provider-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const calls: unknown[] = [];
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    send: async () => undefined, direct: async () => "不应使用普通入口",
    currentSessionId: async () => "user-chat",
    createSession: async () => { calls.push("create"); return "desktop-chat-a"; },
    activateSession: async (id: string) => { calls.push(["activate", id]); },
    complete: async (text: string, _timeout: number, signal?: AbortSignal) => { calls.push(["complete", text, signal]); return { text: "模型 JSON", sessionId: "desktop-chat-a" }; },
  } as any });
  await plugin.activate({ config: {}, dataDir });
  const controller = new AbortController();
  try {
    const provider = (plugin as any).modelProvider;
    assert.deepEqual(await provider.complete({ prompt: "第一轮", sessionId: "pa-thread", timeoutMs: 5000, signal: controller.signal }), { text: "模型 JSON" });
    assert.deepEqual(await provider.complete({ prompt: "第二轮", sessionId: "pa-thread", timeoutMs: 5000, signal: controller.signal }), { text: "模型 JSON" });
    assert.deepEqual(calls, ["create", ["complete", "第一轮", controller.signal], ["activate", "user-chat"], ["activate", "desktop-chat-a"], ["complete", "第二轮", controller.signal], ["activate", "user-chat"]]);
  } finally { await plugin.deactivate("stop"); }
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
      const value = expression.startsWith("(() => { const current =") ? true
        : expression.includes("button[aria-label") ? allowClick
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
    (client as any).readTaskState = async () => ({ url: "file:///index.html", editor: 1, chatId: "old", subChatId: "old-sub", messages: 4, input: "" });
    (client as any).currentSessionId = async () => undefined;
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
  (client as any).evaluate = qwenTestPage(client, { document, location: { get href() { return url; } } });
  await client.createSession();
  await client.createSession();
  assert.equal(clicks, 0);
});

for (const changeUrl of [false, true]) test(`千问新会话按空白任务状态校验，URL ${changeUrl ? "变化但状态未就绪则失败" : "不变也能成功"}`, async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient({ timeoutMs: 10 });
  let clicked = false;
  const editor = { innerText: "" };
  const document = {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor
      : selector === ".new-task-model-selector" ? (clicked && !changeUrl ? {} : null)
      : selector.includes('aria-label="新任务"') ? { click() { clicked = true; }, getAttribute() { return null; } } : null,
    querySelectorAll: () => clicked ? [] : [{}],
  };
  (client as any).evaluate = qwenTestPage(client, { document, location: { get href() { return `file:///index.html?chat=${changeUrl && clicked ? "new" : "old"}`; } } });
  if (changeUrl) await assert.rejects(client.createSession(), /新会话状态校验失败/);
  else await client.createSession();
  assert.equal(clicked, true);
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
  (client as any).evaluate = qwenTestPage(client, { document, location: { get href() { return `file:///index.html?chat=${blank ? "new" : "old"}`; } } });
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
  (client as any).evaluate = qwenTestPage(client, { document, window, location: { href: "file:///index.html?chat=current" } });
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


test("定时连接检查不重连 socket，收到消息才重连且不重启可用桌面", async () => {
  let connected = true;
  let connects = 0;
  let restarts = 0;
  const plugin = new QwenworkPlugin({ healthIntervalMs: 60_000, httpPort: 0,
    restartDesktop: async () => { restarts++; },
    client: { connect: async () => { connects++; connected = true; }, close() {}, connected: () => connected,
      direct: async () => "完成", send: async () => undefined, healthCheck: async () => { throw new Error("不得探测页面"); } },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await (plugin as any).requestQueue;
    connected = false;
    await (plugin as any).checkHealth();
    assert.equal(connects, 1);
    assert.equal(restarts, 0);
    assert.equal((await plugin.health()).status, "degraded");
    assert.deepEqual(await plugin.handle({ task: "按需恢复连接" }), { text: "完成" });
    assert.equal(connects, 2);
    assert.equal(restarts, 0);
    assert.equal((await plugin.health()).status, "ready");
  } finally { await plugin.deactivate("stop"); }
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

test("socket 重连失败后定时检查不重试，下次消息重试，停用后不再重连", async () => {
  let connected = true;
  let attempts = 0;
  const plugin = new QwenworkPlugin({ healthIntervalMs: 60_000, httpPort: 0,
    restartDesktop: async () => { throw new Error("不得重启桌面"); },
    client: { connect: async () => { if (++attempts === 2) throw new Error("ECONNREFUSED"); connected = true; },
      close() {}, connected: () => connected, direct: async () => "完成", send: async () => undefined },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  await (plugin as any).requestQueue;
  connected = false;
  await assert.rejects(plugin.handle({ task: "第一次恢复失败" }), /不得重启桌面/);
  assert.equal((await plugin.health()).status, "degraded");
  await (plugin as any).checkHealth();
  assert.equal(attempts, 2);
  assert.deepEqual(await plugin.handle({ task: "再次收到消息后恢复" }), { text: "完成" });
  assert.equal((await plugin.health()).status, "ready");
  assert.equal(attempts, 3);
  await plugin.deactivate("stop");
  await (plugin as any).checkHealth();
  assert.equal(attempts, 3);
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

test("千问模型新建、恢复和提交时保留用户草稿并拒绝切换", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  for (const operation of ["create", "activate", "complete"]) {
    const client = new QwenCdpClient() as any;
    const editor = { innerText: "用户尚未发送的内容" };
    let edits = 0, clicks = 0, navigations = 0;
    let href = "file:///index.html?chat=user";
    client.recoverDraft = async () => { edits++; editor.innerText = ""; };
    client.waitFor = async () => undefined;
    client.evaluate = qwenTestPage(client, {
      URL, window: {}, location: { get href() { return href; }, set href(value: string) { navigations++; href = value; } },
      document: { querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('aria-label="新任务"') ? { click() { clicks++; }, getAttribute() { return null; } } : null, querySelectorAll: () => [] },
    });
    const run = () => operation === "create" ? client.createSession(undefined, true, true) : operation === "activate" ? client.activateSession("model", true) : client.complete("模型提示", 1, undefined, undefined, undefined, undefined, true);
    await assert.rejects(run(), /未发送内容|用户草稿/);
    assert.deepEqual({ edits, clicks, navigations, text: editor.innerText }, { edits: 0, clicks: 0, navigations: 0, text: "用户尚未发送的内容" });
  }
});

test("千问 socket 断开后先重连，重连成功不重启桌面", async () => {
  let connected = true;
  let restarts = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, restartDesktop: async () => { restarts++; }, client: {
    connect: async () => { connected = true; }, close() {}, connected: () => connected, send: async () => undefined, direct: async () => "完成",
  } });
  await plugin.activate({ dataDir: ".", config: {} });
  try {
    connected = false;
    await (plugin as any).recover();
    assert.equal(connected, true);
    assert.equal(restarts, 0);
  } finally { await plugin.deactivate("stop"); }
});

test("千问提交失败带具体阶段并保留底层错误码", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient() as any;
  client.ensureVisible = async () => undefined;
  client.recoverDraft = async () => undefined;
  client.evaluate = async (expression: string) => expression.includes("JSON.stringify([...document.querySelectorAll") ? "[]" : true;
  client.readTaskState = async () => ({ url: "file:///index.html?chat=test", editor: 1, chatId: "test", subChatId: "test-sub" });
  client.cdp = async () => { throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" }); };
  await assert.rejects(client.complete("测试"), /QWEN_SUBMIT_FAILED.*提交.*ECONNRESET/);
});

test("千问 AUN 调用采用插件配置的任务等待时间，请求参数仍可覆盖", async () => {
  const timeouts: Array<number | undefined> = [];
  const client = { connect: async () => undefined, close() {}, connected: () => true, send: async () => undefined, direct: async () => "回复", complete: async (_text: string, timeoutMs?: number) => { timeouts.push(timeoutMs); return { text: "已完成" }; } };
  const plugin = new QwenworkPlugin({ client });
  try {
    await plugin.activate({ config: { timeoutMs: 900000 }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} } } as any);
    await plugin.handle({ task: "生成文件" });
    await plugin.handle({ task: "快速检查", timeoutMs: 1000 });
    assert.deepEqual(timeouts, [900000, 1000]);
  } finally { await plugin.deactivate("stop"); }
});


test("千问模型与普通任务按调用顺序进入同一队列并恢复用户会话", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "qwen-model-boundary-"));
  let active = "user-chat";
  const calls: string[] = [];
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
    connect: async () => undefined, close() {}, connected: () => true, send: async () => undefined, direct: async () => "回复",
    currentSessionId: async () => active,
    createSession: async () => { active = "model-chat"; return active; },
    activateSession: async id => { active = id; },
    complete: async text => { calls.push(`${active}:${text}`); return { text: "回复", sessionId: active }; },
  } });
  try {
    await plugin.activate({ config: {}, dataDir });
    const model = (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-fifo", timeoutMs: 5000, signal: new AbortController().signal });
    const task = plugin.handle({ task: "用户续聊" });
    await Promise.all([model, task]);
    assert.deepEqual(calls, ["model-chat:模型提示", "user-chat:用户续聊"]);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});


test("千问取消后继续观察桌面生成直至结束，超过等待时限也不释放底层任务", async t => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new QwenCdpClient() as any;
  const controller = new AbortController();
  let submitted = false;
  let generating = true;
  let settled = false;
  client.ensureVisible = client.recoverDraft = client.waitFor = async () => undefined;
  client.readArtifacts = async () => [];
  client.readTaskState = async () => ({ url: "file:///index.html?chat=model-chat", editor: 1, chatId: "model-chat", subChatId: "model-chat-sub" });
  client.cdp = async () => { submitted = true; };
  client.evaluate = async (expression: string) => {
    if (expression === "location.href") return "file:///index.html?chat=model-chat";
    if (expression.includes("JSON.stringify([...document.querySelectorAll")) return JSON.stringify(submitted ? [{ id: "reply", text: "迟到回复" }] : []);
    if (expression.startsWith("Boolean(document.querySelector(")) return generating;
    return true;
  };
  const running = client.complete("模型提示", 10, controller.signal).then((value: unknown) => { settled = true; return value; });
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort(new Error("停止等待"));
  t.mock.timers.tick(2000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  generating = false;
  for (let index = 0; index < 3; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await running, { text: "迟到回复", sessionId: "model-chat" });
});

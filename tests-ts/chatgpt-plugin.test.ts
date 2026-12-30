import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { EventEmitter } from "node:events";
import { DesktopCdp } from "../src-ts/desktop-cdp";
import { ChatgptCdpClient, ChatgptPlugin, chatgptManifest } from "../src-ts/plugins/chatgpt";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";

test("ChatGPT 升级清理保留桌面，普通停止仍关闭桥接持有的进程", async t => {
  const terminated: unknown[] = [];
  t.mock.method(desktopLaunch, "terminateOwnedProcess", async (child: unknown) => { if (child) terminated.push(child); });
  let closed = 0;
  const plugin = new ChatgptPlugin({ client: { connect: async () => undefined, close: () => { closed++; }, connected: () => true, direct: async () => "回复" } });
  const context = { config: {}, logger: { info() {}, warn() {}, error() {} } };
  const owned = { pid: 12345 };
  await plugin.activate(context);
  (plugin as any).ownedProcess = owned;
  await plugin.deactivate("reload", { preserveDesktop: true });
  assert.equal(closed, 1);
  assert.deepEqual(terminated, []);
  await plugin.activate(context);
  (plugin as any).ownedProcess = owned;
  await plugin.deactivate();
  assert.deepEqual(terminated, [owned]);
});

test("ChatGPT 插件通过已连接 CDP 客户端转发请求", async () => {
  const calls: string[] = [];
  const plugin = new ChatgptPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async (text) => { calls.push(text); return "回复"; } } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(await plugin.handle({ task: "你好", sessionId: "s1" }), { text: "回复", sessionId: "s1" });
  assert.deepEqual(calls, ["你好"]);
  assert.equal(chatgptManifest.id, "chatgpt");
  assert.equal((await plugin.health()).details?.remote, false);
  await plugin.deactivate();
});

test("ChatGPT /new 绑定真实新会话，后续消息沿用该会话", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "chatgpt-new-"));
  let active: { id: string; host: string; title: string } | undefined = { id: "old", host: "h", title: "旧会话" };
  let blank = false;
  const sent: string[] = [];
  let listed = [{ id: "old", host: "h", title: "旧会话" }];
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => listed,
    activeSession: async () => active,
    createSession: async () => { blank = true; active = undefined; return undefined; },
    switchSession: async (session: NonNullable<typeof active>) => { active = session; },
    direct: async (text: string) => {
      if (blank) { blank = false; active = { id: "new", host: "h", title: "新会话" }; listed = [listed[0], active]; }
      sent.push(`${active?.id}:${text}`);
      return "回复";
    },
  };
  const plugin = new ChatgptPlugin({ client });
  try {
    await plugin.activate({ config: {}, dataDir, logger: { info() {}, warn() {}, error() {} } });
    assert.deepEqual(plugin.sessionOperations, ["new"]);
    await plugin.handle({ task: "旧会话消息", sessionId: "aun-session" });
    assert.deepEqual(await plugin.controlSession({ operation: "new", sessionId: "aun-session", name: "新会话" }), { text: "ChatGPT 已创建新会话", sessionId: "aun-session" });
    assert.equal(blank, true);
    await plugin.handle({ task: "新会话消息", sessionId: "aun-session" });
    assert.deepEqual(sent, ["old:旧会话消息", "new:新会话消息"]);
    await plugin.deactivate();
    const { readFile } = await import("node:fs/promises");
    const snapshot = JSON.parse(await readFile(join(dataDir, "chatgpt-sessions.json"), "utf8"));
    assert.equal(snapshot.bindings["aun-session"].id, "new");
    assert.deepEqual(snapshot.pendingBindings, {});
  } finally { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); }
});

test("ChatGPT 模型来源为个人助理建立专用会话，不复用桌面当前会话", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "chatgpt-model-provider-"));
  const existing = { id: "user-chat", host: "h", title: "用户会话" };
  const dedicated = { id: "pa-chat", host: "h", title: "个人助理模型" };
  let active = existing;
  const calls: string[] = [];
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => [existing, dedicated],
    activeSession: async () => active,
    createSession: async () => { active = dedicated; return dedicated; },
    switchSession: async (session: typeof existing) => { active = session; },
    direct: async (text: string) => { calls.push(`${active.id}:${text}`); return "模型 JSON"; },
  };
  const plugin = new ChatgptPlugin({ client });
  try {
    await plugin.activate({ config: {}, dataDir, logger: { info() {}, warn() {}, error() {} } });
    assert.deepEqual(await (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-thread", timeoutMs: 5000, signal: new AbortController().signal }), { text: "模型 JSON" });
    assert.deepEqual(calls, ["pa-chat:模型提示"]);
    assert.equal(active.id, "user-chat");
  } finally { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); }
});

test("ChatGPT 一个来源待确认的新会话不阻塞其他来源", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "chatgpt-pending-"));
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => [{ id: "old", host: "h", title: "旧会话" }],
    activeSession: async () => ({ id: "old", host: "h", title: "旧会话" }),
    createSession: async () => undefined,
    switchSession: async () => undefined,
    direct: async (text: string) => `已处理：${text}`,
  };
  const plugin = new ChatgptPlugin({ client });
  try {
    await plugin.activate({ config: {}, dataDir, logger: { info() {}, warn() {}, error() {} } });
    await plugin.controlSession({ operation: "new", sessionId: "source-a" });
    assert.deepEqual(await plugin.handle({ task: "其他来源消息", sessionId: "source-b" }), { text: "已处理：其他来源消息", sessionId: "source-b" });
  } finally { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); }
});

test("ChatGPT /new 后多个新条目时绑定活动会话并返回已生成回复", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "chatgpt-active-new-"));
  const old = { id: "old", host: "h", title: "旧会话" };
  const first = { id: "new-a", host: "h", title: "新增会话 A" };
  const active = { id: "new-b", host: "h", title: "新增会话 B" };
  let sessions = [old];
  let current: typeof old | undefined = old;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => sessions,
    activeSession: async () => current,
    createSession: async () => { current = undefined; return undefined; },
    direct: async () => { sessions = [old, first, active]; current = active; return "桌面端已生成的回复"; },
  };
  const plugin = new ChatgptPlugin({ client });
  try {
    await plugin.activate({ config: {}, dataDir, logger: { info() {}, warn() {}, error() {} } });
    await plugin.controlSession({ operation: "new", sessionId: "peer-session" });
    assert.deepEqual(await plugin.handle({ task: "你好", sessionId: "peer-session" }), { text: "桌面端已生成的回复", sessionId: "peer-session" });
    await plugin.deactivate();
    const snapshot = JSON.parse(await readFile(join(dataDir, "chatgpt-sessions.json"), "utf8"));
    assert.equal(snapshot.bindings["peer-session"].id, "new-b");
    assert.deepEqual(snapshot.pendingBindings, {});
  } finally { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); }
});

test("ChatGPT 会话仍无法确认时保留回复和待绑定状态", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "chatgpt-unresolved-new-"));
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => [{ id: "old", host: "h", title: "旧会话" }],
    activeSession: async () => undefined,
    createSession: async () => undefined,
    direct: async () => "桌面端已生成的回复",
  };
  const plugin = new ChatgptPlugin({ client });
  try {
    await plugin.activate({ config: {}, dataDir, logger: { info() {}, warn() {}, error() {} } });
    await plugin.controlSession({ operation: "new", sessionId: "peer-session" });
    assert.deepEqual(await plugin.handle({ task: "你好", sessionId: "peer-session" }), { text: "桌面端已生成的回复", sessionId: "peer-session" });
    await plugin.deactivate();
    const snapshot = JSON.parse(await readFile(join(dataDir, "chatgpt-sessions.json"), "utf8"));
    assert.equal(snapshot.bindings["peer-session"], undefined);
    assert.ok(snapshot.pendingBindings["peer-session"]);
  } finally { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); }
});

test("ChatGPT CDP 客户端选择 ChatGPT 页面并建立 WebSocket", async () => {
  let connectedUrl = "";
  const fakeSocket = {
    onopen: undefined as ((event: Event) => void) | undefined,
    onerror: undefined as ((event: Event) => void) | undefined,
    onclose: undefined as ((event: Event) => void) | undefined,
    onmessage: undefined as ((event: MessageEvent) => void) | undefined,
    send(raw: string) {
      const command = JSON.parse(raw);
      queueMicrotask(() => fakeSocket.onmessage?.({ data: JSON.stringify({ id: command.id, result: { result: { value: true } } }) } as MessageEvent));
    },
    close() {},
  } as unknown as WebSocket & { onopen?: (event: Event) => void };
  const client = new ChatgptCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "ChatGPT", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/1" }])),
    webSocketFactory: (url) => { connectedUrl = url.href; queueMicrotask(() => fakeSocket.onopen?.(new Event("open"))); return fakeSocket; },
  });
  await client.connect();
  assert.equal(connectedUrl, "ws://127.0.0.1:9230/devtools/page/1");
  assert.equal(client.connected(), true);
  client.close();
});

test("ChatGPT/Codex 桌面端使用 app 页面 target 时可以连接", async () => {
  let connectedUrl = "";
  let onMessage: ((event: MessageEvent) => void) | undefined;
  const client = new ChatgptCdpClient({
    timeoutMs: 100,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "请只回复：CDP连通测试成功", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/2" }])),
    webSocketFactory: (url) => {
      connectedUrl = url.toString();
      return {
        set onmessage(handler: (event: MessageEvent) => void) { onMessage = handler; },
        set onclose(_: unknown) {}, set onerror(_: unknown) {}, set onopen(handler: () => void) { queueMicrotask(handler); }, close() {},
        send(raw: string) {
          const command = JSON.parse(raw);
          queueMicrotask(() => onMessage?.({ data: JSON.stringify({ id: command.id, result: { result: { value: true } } }) } as MessageEvent));
        },
      } as unknown as WebSocket;
    },
  });
  await client.connect();
  assert.equal(connectedUrl, "ws://127.0.0.1:9230/devtools/page/2");
  client.close();
});

test("ChatGPT CDP 建连使用独立于任务的超时", async () => {
  const options = {
    timeoutMs: 5_000,
    connectionTimeoutMs: 10,
    fetchImpl: async () => new Response(JSON.stringify([])),
  };
  const client = new ChatgptCdpClient(options);
  const started = Date.now();
  await assert.rejects(() => client.connect(), /ChatGPT CDP 连接超时/);
  assert.ok(Date.now() - started < 1_000);
});

test("ChatGPT 的共享 CDP 在 SSH 隧道启动失败后可以重新建立转发", async t => {
  let launches = 0, connectedUrl = "";
  const processes = require("node:child_process");
  t.mock.method(processes, "spawn", () => {
    const child = Object.assign(new EventEmitter(), { kill: () => true });
    if (++launches === 1) queueMicrotask(() => child.emit("exit"));
    return child;
  });
  const client = new ChatgptCdpClient({
    ssh: { host: "windows.example", user: "tester", localPort: 9233, remotePort: 9230 },
    connectionTimeoutMs: 1_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "ChatGPT", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/1" }])),
    createCdp: options => new DesktopCdp(options, new AbortController().signal),
    webSocketFactory: url => {
      connectedUrl = url.href;
      const socket = {
        readyState: 1, onopen: () => {}, onmessage: (_: { data: string }) => {},
        send(raw: string) { socket.onmessage({ data: JSON.stringify({ id: JSON.parse(raw).id, result: { result: { value: true } } }) }); },
        close() { socket.readyState = 3; },
      };
      queueMicrotask(() => socket.onopen());
      return socket as unknown as WebSocket;
    },
  });
  try {
    await assert.rejects(client.connect(), /SSH CDP 隧道已关闭/);
    await client.connect();
    assert.equal(launches, 2);
    assert.equal(connectedUrl, "ws://127.0.0.1:9233/devtools/page/1");
    assert.equal(client.connected(), true);
  } finally { client.close(); }
});

test("ChatGPT CDP 重启后等待输入框挂载，页面未就绪时关闭连接", async () => {
  for (const ready of [true, false]) {
    let checks = 0, closed = false, onMessage: ((event: MessageEvent) => void) | undefined;
    const expressions: string[] = [];
    const client = new ChatgptCdpClient({
      timeoutMs: 10,
      connectionTimeoutMs: ready ? 1_000 : 30,
      fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://localhost:9230/task" }])),
      webSocketFactory: () => ({
        set onopen(handler: () => void) { queueMicrotask(handler); },
        set onmessage(handler: (event: MessageEvent) => void) { onMessage = handler; },
        set onclose(_: unknown) {}, set onerror(_: unknown) {},
        close() { closed = true; },
        send(raw: string) {
          const command = JSON.parse(raw);
          expressions.push(command.params.expression);
          const value = ready && ++checks >= 2;
          queueMicrotask(() => onMessage?.({ data: JSON.stringify({ id: command.id, result: { result: { value } } }) } as MessageEvent));
        },
      }) as unknown as WebSocket,
    });
    if (ready) {
      await client.connect();
      assert.equal(checks, 2);
      assert.ok(expressions.every(expression => expression.includes("data-codex-composer") && expression.includes("[hidden]")));
      assert.equal(client.connected(), true);
    } else {
      await assert.rejects(client.connect(), /界面|输入框.*就绪/);
      assert.equal(client.connected(), false);
      assert.equal(closed, true);
    }
    client.close();
  }
});

test("ChatGPT CDP 新建会话必须确认空编辑页", async () => {
  let onMessage: ((event: MessageEvent) => void) | undefined;
  let activeId = "old";
  const client = new ChatgptCdpClient({
    timeoutMs: 200,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/1" }])),
    webSocketFactory: () => ({
      set onmessage(handler: (event: MessageEvent) => void) { onMessage = handler; },
      set onopen(handler: () => void) { queueMicrotask(handler); }, set onclose(_: unknown) {}, set onerror(_: unknown) {}, close() {},
      send(raw: string) {
        const command = JSON.parse(raw) as { id: number; params: { expression?: string } };
        const expression = command.params.expression ?? "";
        let value: unknown = true;
        if (expression.startsWith("JSON.stringify({ editor:")) value = JSON.stringify({ editor: "", turns: 0, generating: false });
        else if (expression.includes("const turns = document.querySelectorAll")) value = true;
        else if (expression.includes("data-app-action-sidebar-thread-selected")) value = activeId === "old" ? { id: activeId, host: "h", title: "旧" } : null;
        else if (expression.includes("new chat")) { activeId = "new"; value = true; }
        queueMicrotask(() => onMessage?.({ data: JSON.stringify({ id: command.id, result: { result: { value } } }) } as MessageEvent));
      },
    }) as unknown as WebSocket,
  });
  await client.connect();
  try { assert.equal(await client.createSession?.("新"), undefined); }
  finally { client.close(); }
});

test("ChatGPT CDP 只返回本轮新用户消息之后的回复", async () => {
  let messageHandler: ((event: MessageEvent) => void) | undefined;
  let sentText = "";
  let states = 0;
  const expressions: string[] = [];
  const fakeSocket = {
    onopen: undefined as ((event: Event) => void) | undefined,
    onerror: undefined as ((event: Event) => void) | undefined,
    onclose: undefined as ((event: Event) => void) | undefined,
    set onmessage(handler: ((event: MessageEvent) => void) | undefined) { messageHandler = handler; },
    get onmessage() { return messageHandler; },
    send(raw: string) {
      const command = JSON.parse(raw) as { id: number; method: string; params: { text?: string; expression?: string } };
      if (command.method === "Input.insertText") sentText = command.params.text ?? "";
      let value: unknown = true;
      if (command.method === "Runtime.evaluate") {
        const expression = command.params.expression ?? "";
        expressions.push(expression);
        if (expression.includes("findLast((item, index)")) {
          states++;
          value = JSON.stringify(states === 1
            ? { reply: "", active: true }
            : { reply: "本轮回复", active: false, artifacts: [{ conversationId: "current", messageId: "new" }], hasArtifacts: false });
        } else if (expression.includes("data-chatgpt-conversation-turn-id") && expression.startsWith("JSON.stringify")) value = "[]";
        else if (expression.startsWith("Boolean(document.querySelector")) value = true;
        else if (expression.includes("editor.focus()")) value = true;
        else if (expression.includes("button[aria-label")) value = true;
        else if (expression.includes(".trim() ===")) value = true;
        else value = false;
      }
      queueMicrotask(() => messageHandler?.({ data: JSON.stringify({ id: command.id, result: { result: { value } } }) } as MessageEvent));
    },
    close() {},
  } as unknown as WebSocket & { onopen?: (event: Event) => void };
  const client = new ChatgptCdpClient({
    timeoutMs: 5_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "ChatGPT", webSocketDebuggerUrl: "ws://127.0.0.1:9230/devtools/page/1" }])),
    webSocketFactory: () => { queueMicrotask(() => fakeSocket.onopen?.(new Event("open"))); return fakeSocket; },
  });
  await client.connect();
  try {
    assert.equal(await client.direct("你好", 5_000), "本轮回复");
    assert.ok(sentText.startsWith("你好 附件回传约定："));
    assert.ok(expressions.some((expression) => expression.includes("data-codex-composer")));
    assert.ok(expressions.some((expression) => expression.includes("data-chatgpt-conversation-turn-id")));
    assert.ok(expressions.some((expression) => expression.includes("data-user-message-bubble")));
    assert.ok(expressions.some((expression) => expression.includes("button[aria-label")));
    assert.ok(expressions.some((expression) => expression.includes("data-content-search-unit-key")));
  } finally { client.close(); }
});

test("ChatGPT 最近任务走缓存，频道切换后后续消息回到绑定会话", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "chatgpt-memory-"));
  const sessions = [
    { id: "s1", host: "h", title: "语音插件", updatedAt: "2026-10-13T00:00:00.000Z" },
    { id: "s2", host: "h", title: "远程测试", updatedAt: "2026-10-13T00:00:00.000Z" },
  ];
  let selected = sessions[0];
  let lists = 0;
  const sent: string[] = [];
  const switched: string[] = [];
  const client = { connect: async () => {}, close() {}, connected: () => true,
    listSessions: async () => { lists++; return sessions; },
    activeSession: async () => selected,
    switchSession: async (entry: typeof selected) => { selected = entry; switched.push(entry.id); },
    direct: async (text: string) => { sent.push(`${selected.id}:${text}`); return "收到"; },
  };
  const plugin = new ChatgptPlugin({ client });
  const context = { config: {}, dataDir, logger: { info() {}, warn() {}, error() {} } };
  try {
    await plugin.activate(context);
    assert.match((await plugin.handle({ task: "最近任务", sessionId: "channel-a" })).text, /语音插件/);
    await plugin.handle({ task: "最近任务", sessionId: "channel-a" });
    assert.equal(lists, 1);
    assert.deepEqual(sent, []);
    assert.match((await plugin.handle({ task: "切换会话：远程测试", sessionId: "channel-a" })).text, /已切换/);
    await plugin.handle({ task: "继续处理语音插件", sessionId: "channel-b" });
    await plugin.handle({ task: "检查进度", sessionId: "channel-a" });
    assert.equal(sent.at(-1), "s2:检查进度");
    assert.ok(switched.includes("s2"));
    await plugin.deactivate();
    const second = new ChatgptPlugin({ client });
    await second.activate(context);
    await second.handle({ task: "最近任务" });
    assert.equal(lists, 1);
    await second.deactivate();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("ChatGPT 切换歧义或失败时不发送消息，普通消息不按标题自动切换", async () => {
  const sessions = [{ id: "a", host: "h", title: "语音接口" }, { id: "b", host: "h", title: "语音测试" }];
  let sends = 0;
  const client = { connect: async () => {}, close() {}, connected: () => true,
    listSessions: async () => sessions, activeSession: async () => undefined,
    switchSession: async () => { throw new Error("目标不可用"); },
    direct: async () => { sends++; return "收到"; },
  };
  const plugin = new ChatgptPlugin({ client });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  assert.match((await plugin.handle({ task: "继续处理语音" })).text, /多个/);
  assert.equal(sends, 0);
  await assert.rejects(plugin.handle({ task: "切换会话：语音接口" }), /不可用/);
  assert.equal(sends, 0);
  assert.equal((await plugin.handle({ task: "语音接口怎么写" })).text, "收到");
  assert.equal(sends, 1);
  await plugin.deactivate();
});

test("ChatGPT 固定 CDP 操作按主机和 ID 切换，生成中等待且超时不切换", async () => {
  const { runInNewContext } = await import("node:vm");
  const entries = [{ id: 'a"\\', host: "h1", title: "旧会话" }, { id: 'a"\\', host: "h2", title: "目标会话" }];
  let selected = 0;
  let generating = false;
  const editor = { innerText: "" };
  const nodes = [...entries, entries[1]].map((entry, index) => ({
    getAttribute: (key: string) => key.endsWith("selected") ? String(index === selected)
      : key.endsWith("host-id") ? entry.host : key.endsWith("thread-id") ? entry.id : entry.title,
    click: () => { selected = index; },
  }));
  const document = {
    querySelectorAll: () => nodes,
    querySelector: (selector: string) => selector.includes("selected") ? nodes[selected] : selector.includes("composer") ? editor : selector.includes("Stop") && generating ? {} : null,
  };
  let onMessage: ((event: MessageEvent) => void) | null = null;
  const client = new ChatgptCdpClient({
    timeoutMs: 300,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://localhost:9230/a" }])),
    webSocketFactory: () => ({
      set onmessage(fn: (event: MessageEvent) => void) { onMessage = fn; },
      set onopen(fn: () => void) { queueMicrotask(fn); },
      set onclose(_: unknown) {}, set onerror(_: unknown) {}, close() {},
      send(raw: string) {
        const command = JSON.parse(raw);
        let result;
        try { result = { result: { value: JSON.parse(JSON.stringify(runInNewContext(command.params.expression, { document }))) } }; }
        catch (error) { result = { exceptionDetails: { text: String(error) } }; }
        queueMicrotask(() => onMessage?.({ data: JSON.stringify({ id: command.id, result }) } as MessageEvent));
      },
    }) as unknown as WebSocket,
  });
  await client.connect();
  try {
    assert.deepEqual(await client.listSessions(), entries);
    await client.switchSession(entries[1]);
    assert.equal(selected, 1);
    assert.deepEqual(await client.activeSession(), entries[1]);
    generating = true;
    setTimeout(() => { generating = false; }, 100);
    await client.switchSession(entries[0]);
    assert.equal(selected, 0);
  } finally { client.close(); }
});

test("ChatGPT 缓存限制容量、可恢复并按连接隔离，损坏或未知版本可重新生成", async () => {
  const { ChatgptSessionStore } = await import("../src-ts/plugins/chatgpt/session-store");
  const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "chatgpt-store-"));
  const file = join(dir, "chatgpt-sessions.json");
  try {
    const store = new ChatgptSessionStore(dir, "remote-a");
    store.synchronize(Array.from({ length: 25 }, (_, i) => ({ id: String(i), host: "h", title: `任务${i}` })));
    assert.equal(store.sessions.length, 20);
    store.remember(store.sessions[2], "HELLO".repeat(200), "回复".repeat(500));
    await store.save();
    const loaded = new ChatgptSessionStore(dir, "remote-a");
    await loaded.load();
    assert.equal(loaded.sessions[0].id, "2");
    assert.equal(loaded.sessions[0].lastUserMessage?.length, 500);
    assert.equal(loaded.match("hello")[0].id, "2");
    const isolated = new ChatgptSessionStore(dir, "remote-b");
    await isolated.load(); assert.equal(isolated.sessions.length, 0);
    const value = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...value, version: 999 }));
    const future = new ChatgptSessionStore(dir, "remote-a");
    await future.load(); assert.equal(future.sessions.length, 0);
    await writeFile(file, "{broken");
    const broken = new ChatgptSessionStore(dir, "remote-a");
    await broken.load(); assert.equal(broken.sessions.length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ChatGPT 远程断开后仍可查询已保存索引，刷新失败不覆盖缓存", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "chatgpt-offline-"));
  let online = true;
  let calls = 0;
  const client = { connect: async () => { if (!online) throw new Error("远程不可达"); },
    close() {}, connected: () => online, direct: async () => "回复",
    listSessions: async () => { calls++; return [{ id: "s", title: "记住的任务", host: "h" }]; },
  };
  const context = { config: {}, dataDir: dir, logger: { info() {}, warn() {}, error() {} } };
  try {
    const initial = new ChatgptPlugin({ client });
    await initial.activate(context); await initial.handle({ task: "最近任务" }); await initial.deactivate();
    online = false;
    const offline = new ChatgptPlugin({ client });
    await offline.activate(context);
    assert.equal((await offline.health()).status, "degraded");
    assert.match((await offline.handle({ task: "最近任务" })).text, /记住的任务/);
    assert.equal(calls, 1);
    await assert.rejects(offline.handle({ task: "刷新最近任务" }), /不可达/);
    assert.match((await offline.handle({ task: "最近任务" })).text, /记住的任务/);
    await offline.deactivate();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ChatGPT 转发输入附件并保留结构化输出附件", async () => {
  const attachment = { kind: "file" as const, data: new TextEncoder().encode("回归标记"), filename: "附件.txt", contentType: "text/plain" };
  let received: unknown;
  const client = { connect: async () => undefined, close() {}, connected: () => true, attachmentInput: true,
    direct: async (_text: string, _timeout?: number, attachments?: readonly unknown[]) => { received = attachments; return { text: "完成", attachments: [attachment] }; } };
  const plugin = new ChatgptPlugin({ client });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  try {
    assert.equal(plugin.attachmentInput, true);
    assert.deepEqual(await plugin.handle({ task: "复制附件", attachments: [attachment], sessionId: "media" }), { text: "完成", attachments: [attachment], sessionId: "media" });
    assert.deepEqual(received, [attachment]);
  } finally { await plugin.deactivate(); }
});

test("ChatGPT 附件链接只接受绝对本地路径并拒绝路径穿越", async () => {
  const { chatgptAttachmentPath: parse } = await import("../src-ts/plugins/chatgpt/cdp-client");
  const chatgptAttachmentPath = (href: string) => parse(href, "agent-bridge-chatgpt-test");
  assert.equal(chatgptAttachmentPath("file:///tmp/agent-bridge-chatgpt-test/中文%20附件.mp4"), "/tmp/agent-bridge-chatgpt-test/中文 附件.mp4");
  assert.equal(chatgptAttachmentPath("file:///C:/Users/test/AppData/Local/Temp/agent-bridge-chatgpt-test/output.png"), "C:/Users/test/AppData/Local/Temp/agent-bridge-chatgpt-test/output.png");
  assert.equal(chatgptAttachmentPath("C:/Users/test/AppData/Local/Temp/agent-bridge-chatgpt-test/output.png"), "C:/Users/test/AppData/Local/Temp/agent-bridge-chatgpt-test/output.png");
  assert.equal(chatgptAttachmentPath("sandbox:/tmp/agent-bridge-chatgpt-test/result.txt"), "/tmp/agent-bridge-chatgpt-test/result.txt");
  for (const href of ["https://example.test/file", "file://server/share/file", "file:///tmp/../secret", "file:///tmp/%2e%2e/secret", "/tmp/%252e%252e/secret", "file:///tmp/file?token=secret", "file:///tmp/secret%00.txt", "file:///etc/passwd", "file:///home/user/.ssh/id_rsa", "../secret", "//server/file"]) {
    assert.equal(chatgptAttachmentPath(href), undefined, href);
  }
});

test("ChatGPT 按本轮会话和消息读取文件、图片、视频，先检查大小", async () => {
  const { runInNewContext } = await import("node:vm");
  const pngPath = "C:/Users/test/AppData/Local/Temp/agent-bridge-chatgpt-test/result.png";
  const files = new Map([
    ["/tmp/agent-bridge-chatgpt-test/result.txt", Buffer.from("附件标记")],
    [pngPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")],
    ["/tmp/agent-bridge-chatgpt-test/result.mp4", Buffer.alloc(5 * 1024 * 1024, 0x5a)],
  ]);
  const calls: Array<{ name: string; path: string }> = [];
  let oversized = false;
  let changedSize = false;
  const requestIds = new Set<string>();
  const listeners = new Set<(event: unknown) => void>();
  const nativeWindow = {
    addEventListener: (_name: string, receive: (event: unknown) => void) => listeners.add(receive),
    removeEventListener: (_name: string, receive: (event: unknown) => void) => listeners.delete(receive),
    electronBridge: { sendMessageFromView(request: { requestId: string; url: string; body: string }) {
      const name = request.url.split("/").at(-1)!;
      const params = JSON.parse(request.body);
      assert.equal(name, "read-file-metadata");
      assert.match(request.requestId, /^[a-f0-9-]{36}$/);
      assert.equal(requestIds.has(request.requestId), false);
      requestIds.add(request.requestId);
      calls.push({ name, path: params.path });
      assert.equal(params.hostId, "h");
      const data = files.get(params.path)!;
      const result = { isFile: true, createdAtMs: Date.now(), sizeBytes: oversized ? 33 * 1024 * 1024 : data.length };
      queueMicrotask(() => listeners.forEach(receive => {
        const rejected = { type: "fetch-response", requestId: request.requestId, responseType: "error", status: 432 };
        receive({ source: {}, origin: "", data: rejected });
        receive({ source: null, origin: "https://other.test", data: rejected });
        receive({ source: null, origin: "", data: { ...rejected, requestId: "other-request" } });
        receive({ source: requestIds.size % 2 ? null : nativeWindow, origin: "", data: { type: "fetch-response", requestId: request.requestId, responseType: "success", status: 200, bodyJsonString: JSON.stringify(result) } });
      }));
    } },
  };
  const node = (conversation: string, id: string, hrefs: Array<string | { prompt: string }>) => ({
    closest: () => ({ getAttribute: (key: string) => key === "data-response-annotation-target" ? id : conversation }),
    querySelectorAll: (selector: string) => hrefs.filter(href => typeof href === "string" || selector.includes("[data-file-reference][data-prompt-link-href]")).map(href => ({ getAttribute: (key: string) => typeof href === "string" ? key === "href" ? href : null : key === "data-prompt-link-href" ? href.prompt : null })),
  });
  const active = { id: "local:current", host: "h", title: "当前会话" };
  const client = new ChatgptCdpClient({ timeoutMs: 100 });
  client.activeSession = async () => active;
  let selectedId = active.id;
  let switchOnChunk = false;
  const scope = {
    window: nativeWindow, crypto, setTimeout, clearTimeout, URL,
    fetch: async (url: string) => {
      assert.equal(url, "https://chatgpt.test/assets/index-test.js");
      return { text: async () => 'import "./rpc-test.js"' };
    },
    nativeImport: async (url: string) => {
      assert.equal(url, "https://chatgpt.test/assets/rpc-test.js");
      return { appServices: { workspaceFiles: { read: async (params: { hostId: string; path: string; representation: string }) => {
        calls.push({ name: "workspaceFiles.read", path: params.path });
        assert.equal(params.hostId, "h");
        assert.equal(params.representation, "blob");
        const data = files.get(params.path)!;
        return { blob: (changedSize ? Buffer.concat([data, Buffer.alloc(3)]) : data).toString("base64") };
      } } } };
    },
    document: {
      scripts: [{ src: "https://chatgpt.test/assets/index-test.js" }],
      querySelector: () => ({ getAttribute: (key: string) => key.endsWith("host-id") ? "h" : selectedId }),
      querySelectorAll: () => [node("current", "old", ["file:///tmp/history.txt"]), node("other", "new", ["file:///tmp/wrong-session.txt"]), node("current", "new", ["https://example.test/file", "file:///tmp/agent-bridge-chatgpt-test/result.txt", { prompt: pngPath }, "file:///tmp/agent-bridge-chatgpt-test/result.mp4"])],
    },
  };
  let chunks = 0;
  Object.assign(client, { evaluate: async (expression: string) => {
    new Function(expression);
    const result = await runInNewContext(expression.replace("await import(", "await nativeImport("), scope);
    if (typeof result === "string") {
      chunks++; assert.ok(result.length <= 256 * 1024);
      if (switchOnChunk && result.length === 256 * 1024) selectedId = "local:other";
    }
    return result;
  } });
  const read = () => (client as unknown as { readArtifacts(messages: { conversationId: string; messageId: string }[], origin: typeof active, directory: string, startedAt: number): Promise<import("../src-ts/agent").AgentAttachment[]> }).readArtifacts([{ conversationId: "current", messageId: "new" }], active, "agent-bridge-chatgpt-test", Date.now());
  const output = await read();
  assert.deepEqual(output.map(item => [item.filename, item.kind, item.contentType]), [["result.txt", "file", "text/plain"], ["result.png", "image", "image/png"], ["result.mp4", "file", "video/mp4"]]);
  assert.deepEqual(output.map(item => Buffer.from(item.data)), [...files.values()]);
  assert.deepEqual(calls.map(call => call.name), Array(3).fill(["read-file-metadata", "workspaceFiles.read"]).flat());
  calls.length = 0; oversized = true;
  await assert.rejects(read(), /32 MiB/);
  assert.deepEqual(calls.map(call => call.name), ["read-file-metadata"]);
  oversized = false; changedSize = true;
  await assert.rejects(read(), /内容无效|大小或编码不一致/);
  changedSize = false; switchOnChunk = true;
  await assert.rejects(read(), /会话已变化/);
  assert.equal(listeners.size, 0);
  assert.ok(chunks > 20);
  assert.equal(Object.keys(scope).some(key => key.startsWith("__agentBridgeChatgptOutput_")), false);
});

test("ChatGPT 首轮占位会话仅在本轮消息已提交且助手会话唯一时读取附件", async () => {
  const origin = { id: "local:client-new-thread:test", host: "h", title: "新会话" };
  const first = "01a1590b-7a2a-7022-981c-34668be9ad8e";
  const second = "11a1590b-7a2a-7022-981c-34668be9ad8e";
  let active = origin;
  const client = new ChatgptCdpClient();
  client.activeSession = async () => active;
  Object.assign(client, { evaluate: async () => [] });
  const read = (messages: { conversationId: string; messageId: string }[], submitted: boolean) => (client as unknown as {
    readArtifacts(messages: { conversationId: string; messageId: string }[], session: typeof origin, directory: string, startedAt: number, submitted: boolean): Promise<import("../src-ts/agent").AgentAttachment[]>;
  }).readArtifacts(messages, origin, "agent-bridge-chatgpt-test", Date.now(), submitted);
  assert.deepEqual(await read([{ conversationId: first, messageId: "new" }], true), []);
  await assert.rejects(read([{ conversationId: first, messageId: "new" }], false), /身份尚未确认/);
  await assert.rejects(read([{ conversationId: first, messageId: "new" }, { conversationId: second, messageId: "other" }], true), /身份尚未确认/);
  active = { id: `local:${first}`, host: "h", title: "已切换会话" };
  await assert.rejects(read([{ conversationId: first, messageId: "new" }], true), /会话已变化/);
});

test("ChatGPT 折叠长用户消息只按正文确认提交，忽略展开控件且拒绝其他正文", async () => {
  const { runInNewContext } = await import("node:vm");
  const client = new ChatgptCdpClient();
  const origin = { id: "local:client-new-thread:test", host: "local", title: "验收" };
  let sentText = "", polling = "", userText = "";
  const bubble = {
    get innerText() { return `${userText}\n\n…\nShow more`; },
    querySelector: (selector: string) => selector === '[data-markdown-text-tone="user-message"]' ? { get innerText() { return userText; } } : null,
  };
  const scope = { document: {
    querySelector: () => null,
    querySelectorAll: (selector: string) => {
      if (selector.includes('[data-user-message-bubble]')) return [bubble];
      if (selector.includes('[data-markdown-text-style="assistant-message"]')) return [{
        innerText: "本轮完成",
        closest: () => ({ getAttribute: (key: string) => key.endsWith("conversation") ? "01a1590b-7a2a-7022-981c-34668be9ad8e" : "new" }),
        querySelector: () => ({}),
      }];
      return [];
    },
  } };
  Object.assign(client, {
    cdp: async (_method: string, params: { text: string }) => { sentText = params.text; userText = sentText; },
    activeSession: async () => origin,
    readArtifacts: async (_messages: unknown, _origin: unknown, _directory: string, _startedAt: number, submitted: boolean) => {
      assert.equal(submitted, true, "折叠控件不能影响本轮正文的精确匹配");
      return [];
    },
    evaluate: async (expression: string) => {
      if (expression.includes("findLast((item, index)")) { polling = expression; return runInNewContext(expression, scope); }
      if (expression.startsWith("JSON.stringify(")) return "[]";
      if (expression.endsWith(".length")) return 0;
      return true;
    },
  });
  assert.equal(await client.direct("这是需要折叠的长消息", 5000), "本轮完成");
  assert.ok(sentText.includes("附件回传约定"));
  userText = `${sentText} 其他内容`;
  assert.equal(JSON.parse(runInNewContext(polling, scope)).submitted, false);
});

test("ChatGPT 输出附件拒绝异常分块长度且清理失败不遮蔽读取错误", async () => {
  const active = { id: "local:current", host: "h", title: "当前会话" };
  const client = new ChatgptCdpClient();
  client.activeSession = async () => active;
  let metadataCalls = 0;
  Object.assign(client, { evaluate: async (expression: string) => {
    if (expression.includes("const references = []")) return ["/tmp/agent-bridge-chatgpt-test/result.txt"];
    if (expression.startsWith("(async () =>")) { metadataCalls++; return { length: Number.MAX_SAFE_INTEGER, size: 1 }; }
    if (expression.startsWith("delete globalThis")) throw new Error("清理失败");
    throw new Error("不应读取分块");
  } });
  const read = () => (client as unknown as {
    readArtifacts(messages: { conversationId: string; messageId: string }[], origin: typeof active, directory: string, startedAt: number): Promise<import("../src-ts/agent").AgentAttachment[]>;
  }).readArtifacts([{ conversationId: "current", messageId: "new" }], active, "agent-bridge-chatgpt-test", Date.now());
  await assert.rejects(read(), error => {
    assert.ok(error instanceof AggregateError);
    assert.match(String(error.cause), /内容无效/);
    assert.deepEqual(error.errors.map(String), ["Error: ChatGPT 输出附件内容无效", "Error: 清理失败"]);
    return true;
  });
  assert.equal(metadataCalls, 1);
});

test("ChatGPT 原生附件投递脚本有效且保留临时文件路径", async () => {
  const client = new ChatgptCdpClient();
  let expression = "";
  Object.assign(client, { evaluate: async (value: string) => { expression ||= value; new Function(value); return true; } });
  await (client as unknown as { injectAttachments(items: unknown[], slot: string): Promise<void> }).injectAttachments([{ kind: "file", filename: "中文.txt", contentType: "text/plain", data: Buffer.from("文件") }], "testSlot");
  assert.match(expression, /createTemporaryFile/);
  assert.match(expression, /Object\.defineProperty\(file, 'path'/);
  assert.match(expression, /ClipboardEvent\('paste'/);
});

test("ChatGPT 同时发送和清理失败时保留原发送错误", async () => {
  const client = new ChatgptCdpClient();
  const primary = new Error("发送失败");
  const cleanup = new Error("清理失败");
  Object.assign(client, { directTurn: async () => { throw primary; }, evaluate: async () => { throw cleanup; } });
  await assert.rejects(client.direct("测试", 100, [{ kind: "file", filename: "test.txt", contentType: "text/plain", data: Buffer.from("test") }]), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, primary);
    assert.deepEqual(error.errors, [primary, cleanup]);
    return true;
  });
});

test("ChatGPT 发送失败只清理本轮记录的附件按钮和临时文件", async () => {
  const { runInNewContext } = await import("node:vm");
  const client = new ChatgptCdpClient();
  const removed: string[] = [];
  const released: string[] = [];
  let disconnected = false;
  const scope: Record<string, unknown> = {};
  Object.assign(client, {
    directTurn: async (_text: string, _timeout: number, _items: unknown, slot: string) => {
      scope[slot] = {
        observer: { disconnect() { disconnected = true; } },
        buttons: new Set([{ isConnected: true, click() { removed.push("本轮附件"); } }, { isConnected: false, click() { removed.push("已发送附件"); } }]),
        paths: ["/tmp/本轮附件"],
        services: { workspaceFiles: { releaseTemporaryFile: async ({ path }: { path: string }) => released.push(path) } },
      };
      throw new Error("上传后发送失败");
    },
    evaluate: (expression: string) => runInNewContext(expression, scope),
  });
  await assert.rejects(client.direct("测试", 100, [{ kind: "file", filename: "test.txt", contentType: "text/plain", data: Buffer.from("test") }]), /上传后发送失败/);
  assert.deepEqual(removed, ["本轮附件"]);
  assert.deepEqual(released, ["/tmp/本轮附件"]);
  assert.equal(disconnected, true);
  assert.equal(Object.keys(scope).length, 0);
});

test("ChatGPT 仅包含附件的回复也能结束等待", async () => {
  const client = new ChatgptCdpClient();
  const attachment = { kind: "file" as const, filename: "result.mp4", contentType: "video/mp4", data: Buffer.from("视频") };
  Object.assign(client, {
    cdp: async () => undefined,
    activeSession: async () => ({ id: "local:current", host: "h", title: "当前" }),
    readArtifacts: async () => [attachment],
    evaluate: async (expression: string) => {
      if (expression.includes("findLast((item, index)")) return JSON.stringify({ reply: "", active: false, artifacts: [{ conversationId: "current", messageId: "new" }], hasArtifacts: true });
      if (expression.startsWith("JSON.stringify(")) return "[]";
      if (expression.endsWith(".length")) return 0;
      return true;
    },
  });
  assert.deepEqual(await client.direct("返回附件", 5000), { text: "", attachments: [attachment] });
});


test("ChatGPT 模型取消立即结束等待并保留原队列，普通消息恢复用户会话", async () => {
  const user = { id: "user", host: "h", title: "用户任务" };
  const model = { id: "model", host: "h", title: "模型会话" };
  let active = user;
  let release!: () => void;
  const calls: string[] = [];
  const plugin = new ChatgptPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => [user, model], activeSession: async () => active,
    createSession: async () => { calls.push("create"); active = model; return model; },
    switchSession: async session => { active = session; },
    direct: async text => { calls.push(`${active.id}:${text}`); if (text === "模型提示") await new Promise<void>(resolve => { release = resolve; }); return "回复"; },
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  const controller = new AbortController();
  let error: any;
  const generating = (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-cancel", timeoutMs: 5000, signal: controller.signal }).catch((value: unknown) => { error = value; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const normal = plugin.handle({ task: "用户续聊" });
  controller.abort(new Error("取消模型等待"));
  await new Promise<void>(resolve => setImmediate(resolve));
  const canceledImmediately = Boolean(error);
  const callsBeforeReply = [...calls];
  release();
  await generating;
  await normal;
  await plugin.deactivate();
  assert.equal(canceledImmediately, true);
  assert.match(error.stage, /generate/);
  assert.deepEqual(callsBeforeReply, ["create", "model:模型提示"]);
  assert.deepEqual(calls, ["create", "model:模型提示", "user:用户续聊"]);
});

test("ChatGPT 模型来源在断线时拒绝且不调用桌面恢复", async () => {
  let connected = true;
  let reconnects = 0;
  let creates = 0;
  const chat = { id: "user", host: "h", title: "用户任务" };
  const plugin = new ChatgptPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => connected,
    listSessions: async () => [chat], activeSession: async () => chat,
    createSession: async () => { creates++; return chat; }, switchSession: async () => undefined,
    direct: async () => "回复",
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  (plugin as any).reconnect = async () => { reconnects++; connected = true; };
  connected = false;
  const error = await (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-offline", timeoutMs: 5000, signal: new AbortController().signal }).then(() => undefined, (value: unknown) => value);
  await plugin.deactivate();
  assert.match(String(error), /连接|断开/);
  assert.equal(reconnects, 0);
  assert.equal(creates, 0);
});

test("ChatGPT 模型新建、切换和提交时保留用户草稿", async () => {
  for (const operation of ["create", "switch", "direct"]) {
    const client = new ChatgptCdpClient() as any;
    const editor = { innerText: "用户正在编辑" };
    let edits = 0, clicks = 0;
    client.recoverDraft = async () => { edits++; editor.innerText = ""; };
    client.waitFor = async () => undefined;
    client.activeSession = async () => undefined;
    client.evaluate = async (expression: string) => runInNewContext(expression, {
      document: { querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null, querySelectorAll: (selector: string) => selector.includes("sidebar-thread-id") || selector.startsWith("button,") ? [{ textContent: "新聊天", getAttribute: (key: string) => key.endsWith("thread-id") ? "model" : key.endsWith("host-id") ? "h" : null, click() { clicks++; } }] : [] },
    });
    const run = () => operation === "create" ? client.createSession(undefined, true) : operation === "switch" ? client.switchSession({ id: "model", host: "h", title: "模型" }, true) : client.directTurn("模型提示", 1, undefined, "slot", "out", Date.now(), undefined, true);
    await assert.rejects(run(), /未发送内容/);
    assert.deepEqual({ edits, clicks, text: editor.innerText }, { edits: 0, clicks: 0, text: "用户正在编辑" });
  }
});

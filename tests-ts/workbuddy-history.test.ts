import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import type { SessionHistoryProvider } from "../src-ts/session-history";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient, type WorkbuddyClient } from "../src-ts/plugins/workbuddy/cdp-client";

type Snapshot = { conversationId?: string; messages: Array<{ id?: string; role: string; text: string; complete: boolean }>; missingReasons: string[]; unavailableReason?: string };
const logger = { info() {}, warn() {}, error() {} };
const snapshot = (): Snapshot => ({ conversationId: "task-a", messages: [
  { id: "u1", role: "user", text: "问题", complete: true },
  { id: "a1", role: "assistant", text: "回答", complete: true },
  { id: "draft", role: "assistant", text: "草稿", complete: false },
  { id: "tool", role: "tool", text: "工具输出", complete: true },
  { role: "user", text: "没有稳定 ID", complete: true },
], missingReasons: [] });

async function fixture(overrides: Partial<WorkbuddyClient & { readHistorySnapshot(): Promise<Snapshot> }> = {}, config: Record<string, unknown> = { transport: "cdp" }) {
  const calls: string[] = [];
  let activeId: string | undefined = "task-a";
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    conversationId: async () => activeId,
    listConversations: async () => activeId ? [{ id: activeId, title: "WorkBuddy 当前任务" }] : [],
    activateConversation: async (id: string) => { activeId = id; },
    historyAvailability: async () => ({ conversationId: activeId, waiting: false }),
    readHistorySnapshot: async () => { calls.push("read"); return snapshot(); },
    direct: async () => { calls.push("direct"); return "普通回复"; },
    complete: async () => { calls.push("complete"); return { text: "普通回复" }; },
    createTask: async () => { calls.push("createTask"); },
    ...overrides,
  };
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config, logger });
  const history = (plugin as WorkbuddyPlugin & { sessionHistory?: SessionHistoryProvider }).sessionHistory;
  assert.ok(history, "WorkBuddy 应公开受限原生历史 provider");
  return { plugin, history, calls, client, setActiveId: (value: string | undefined) => { activeId = value; } };
}

test("WorkBuddy 原生历史只列出并读取当前任务，拒绝任意 ID 且不调用普通任务接口", async () => {
  const { history, calls } = await fixture();
  assert.equal(history.mode, "sidebar");
  const listed = await history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported) return;
  assert.deepEqual(listed.sessions.map(item => item.id), ["task-a"]);
  assert.equal(listed.complete, false);
  assert.equal((await history.readSession({ sessionId: "other", limit: 100 })).supported, false);
  const read = await history.readSession({ sessionId: "task-a", limit: 100 });
  assert.equal(read.supported, true);
  if (!read.supported) return;
  assert.deepEqual(read.turns, [{ id: "u1", role: "user", text: "问题" }, { id: "a1", role: "assistant", text: "回答" }]);
  assert.equal(read.complete, false);
  assert.ok(read.missingReasons.some(reason => /完整|已加载/.test(reason)));
  assert.deepEqual(calls, ["read"]);
});

test("WorkBuddy 原生目录按桌面可见任务列出并去除重复 ID", async () => {
  const tasks = [
    { id: "task-new", title: "新任务", updatedAt: "2026-11-02T10:00:00.000Z" },
    { id: "task-old", title: "旧任务", updatedAt: "2026-11-01T10:00:00.000Z" },
    { id: "task-new", title: "重复项", updatedAt: "2026-11-02T10:00:00.000Z" },
  ];
  const { history } = await fixture({ listConversations: async () => tasks } as unknown as Partial<WorkbuddyClient & { readHistorySnapshot(): Promise<Snapshot> }>);
  const listed = await history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported) return;
  assert.deepEqual(listed.sessions, tasks.slice(0, 2));
  assert.equal(listed.complete, false);
  assert.ok(listed.missingReasons.some(reason => /渲染|可见/.test(reason)));
});

test("WorkBuddy 有草稿仍可切换最近原生目录任务并回显最后五条消息", async () => {
  const turns = Array.from({ length: 7 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", text: `内容${index}`, complete: true }));
  const active: { id: string } = { id: "task-a" };
  const { history } = await fixture({
    conversationId: async () => active.id,
    activateConversation: async (id: string) => { active.id = id; },
    historyAvailability: async () => ({ conversationId: active.id, waiting: false, draft: true }),
    listConversations: async () => [{ id: "task-a", title: "当前任务" }, { id: "task-old", title: "历史任务" }],
    readHistorySnapshot: async () => ({ conversationId: active.id, messages: turns, missingReasons: [] }),
  } as unknown as Partial<WorkbuddyClient & { readHistorySnapshot(): Promise<Snapshot> }>);
  const listed = await history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported || !history.activateSession) return;
  const result = await history.activateSession({ sessionId: "task-old", bindingId: "bridge-session" });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.deepEqual(result.turns.map(turn => turn.text), ["内容2", "内容3", "内容4", "内容5", "内容6"]);
  assert.equal(active.id, "task-old");
});

test("WorkBuddy CLI、旧客户端、断线、等待选择与未列出的任务明确不支持读取", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-history-cli-"));
  try {
    const cliPath = join(root, "codebuddy.cjs");
    await writeFile(cliPath, "throw Error('不应运行 CLI');");
    const cli = await fixture({}, { transport: "cli", cliPath });
    assert.equal(cli.history.mode, "unsupported");
    assert.equal((await cli.history.listSessions({ limit: 50 })).supported, false);
    assert.deepEqual(cli.calls, []);
  } finally { await rm(root, { recursive: true, force: true }); }
  for (const overrides of [
    { readHistorySnapshot: undefined },
    { connected: () => false },
    { pendingInteractionSessionId: () => "logical-a" },
    { historyAvailability: async () => ({ conversationId: "task-a", waiting: true }) },
  ]) {
    const { history, calls } = await fixture(overrides);
    assert.equal((await history.listSessions({ limit: 50 })).supported, false);
    assert.deepEqual(calls, []);
  }
  const { history, calls } = await fixture({ readHistorySnapshot: async () => ({ ...snapshot(), messages: [{ id: "a1", role: "assistant", text: "回复", complete: true }] }) });
  const missingUser = await history.listSessions({ limit: 50 });
  assert.equal(missingUser.supported, true);
  if (!missingUser.supported) return;
  const result = await history.readSession({ sessionId: missingUser.sessions[0].id, limit: 100 });
  assert.equal(result.supported, true);
  if (result.supported) {
    assert.equal(result.complete, false);
    assert.ok(result.missingReasons.some(reason => /用户消息/.test(reason)));
  }
  assert.deepEqual(calls, []);
});

test("WorkBuddy 任务忙时立即拒绝历史读取，历史读取和 handle 共用队列", async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const { plugin, history } = await fixture({ complete: async () => { await waiting; return { text: "完成" }; } });
  const request = plugin.handle({ task: "执行任务" });
  const busy = await history.listSessions({ limit: 50 });
  assert.equal(busy.supported, false);
  if (!busy.supported) assert.match(busy.reason, /忙/);
  release();
  await request;
  let releaseRead!: () => void;
  let entered!: () => void;
  const reading = new Promise<void>(resolve => { releaseRead = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const next = await fixture({ readHistorySnapshot: async () => { entered(); await reading; return snapshot(); } });
  await next.history.listSessions({ limit: 50 });
  const read = next.history.readSession({ sessionId: "task-a", limit: 100 });
  await started;
  const handle = next.plugin.handle({ task: "普通任务" });
  assert.deepEqual(next.calls, []);
  releaseRead();
  assert.equal((await read).supported, true);
  await handle;
  assert.deepEqual(next.calls, ["complete"]);
});

test("WorkBuddy 读取前后身份变化及快照任务不一致时拒绝", async () => {
  const current = await fixture();
  await current.history.listSessions({ limit: 50 });
  current.setActiveId("task-b");
  assert.equal((await current.history.readSession({ sessionId: "task-a", limit: 100 })).supported, false);
  assert.deepEqual(current.calls, []);
  let reads = 0;
  const changed = await fixture({ conversationId: async () => ++reads <= 3 ? "task-a" : "task-b", historyAvailability: async () => ({ conversationId: ++reads <= 3 ? "task-a" : "task-b", waiting: false }) });
  await changed.history.listSessions({ limit: 50 });
  assert.equal((await changed.history.readSession({ sessionId: "task-a", limit: 100 })).supported, false);
  const mismatch = await fixture({ readHistorySnapshot: async () => ({ ...snapshot(), conversationId: "task-b" }) });
  await mismatch.history.listSessions({ limit: 50 });
  assert.equal((await mismatch.history.readSession({ sessionId: "task-a", limit: 100 })).supported, false);
});

test("WorkBuddy 没有用户证据和被排除的未完成回复时保留明确缺失原因", async () => {
  const value = await fixture({ readHistorySnapshot: async () => ({ ...snapshot(), messages: snapshot().messages.filter(item => item.role === "assistant" && item.complete), missingReasons: ["未完成助手回复已排除。"] }) });
  const listed = await value.history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported) return;
  const result = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 100 });
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.complete, false);
  assert.ok(result.missingReasons.some(reason => /用户/.test(reason)));
  assert.ok(result.missingReasons.some(reason => /未完成/.test(reason)));
});

test("WorkBuddy 分页上限、不可伪造游标及 60000 字符限制", async () => {
  const value = await fixture({ readHistorySnapshot: async () => ({ ...snapshot(), messages: Array.from({ length: 3 }, (_, index) => ({ id: `u${index}`, role: "user", text: `问题${index}`, complete: true })) }) });
  assert.equal((await value.history.listSessions({ limit: 51 })).supported, false);
  assert.equal((await value.history.readSession({ sessionId: "task-a", limit: 101 })).supported, false);
  assert.equal((await value.history.readSession({ sessionId: "task-a", limit: 0 })).supported, false);
  assert.equal((await value.history.readSession({ sessionId: "task-a", limit: 1, cursor: "task-b" })).supported, false);
  const listed = await value.history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported) return;
  const first = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1 });
  assert.equal(first.supported, true);
  if (!first.supported) return;
  assert.equal(first.turns.length, 1);
  assert.ok(first.nextCursor);
  assert.ok(!first.nextCursor.includes("task-a"));
  const second = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 100, cursor: first.nextCursor });
  assert.equal(second.supported, true);
  if (second.supported) assert.deepEqual(second.turns.map(turn => turn.id), ["u1", "u2"]);
  assert.deepEqual(value.calls, []);
  const oversized = await fixture({ readHistorySnapshot: async () => ({ ...snapshot(), messages: [{ id: "u1", role: "user", text: "字".repeat(60_001), complete: true }] }) });
  const oversizedList = await oversized.history.listSessions({ limit: 50 });
  assert.equal(oversizedList.supported, true);
  if (!oversizedList.supported) return;
  const result = await oversized.history.readSession({ sessionId: oversizedList.sessions[0].id, limit: 100 });
  assert.equal(result.supported, false);
  if (!result.supported) assert.match(result.reason, /60000/);
});

test("WorkBuddy 正文快照变化后拒绝使用旧历史游标", async () => {
  let changed = false;
  const value = await fixture({ readHistorySnapshot: async () => ({
    ...snapshot(),
    messages: changed
      ? [{ id: "u1", role: "user", text: "改写后的问题", complete: true }, { id: "a1", role: "assistant", text: "回答", complete: true }]
      : [{ id: "u1", role: "user", text: "问题", complete: true }, { id: "a1", role: "assistant", text: "回答", complete: true }],
  }) });
  const listed = await value.history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported) return;
  const first = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1 });
  assert.equal(first.supported, true);
  if (!first.supported || !first.nextCursor) return;
  changed = true;
  const rejected = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1, cursor: first.nextCursor });
  assert.equal(rejected.supported, false);
  if (!rejected.supported) assert.match(rejected.reason, /快照|变化|游标/);
  changed = false;
  const restored = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1, cursor: first.nextCursor });
  assert.equal(restored.supported, false, "正文恢复后旧游标也必须保持失效");
  const fresh = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1 });
  assert.equal(fresh.supported, true);
  if (fresh.supported) assert.equal(fresh.turns[0].text, "问题");
});

test("WorkBuddy CDP 历史 DOM 只读排除推理、工具、附件、草稿及未完成正文", async () => {
  const client = new WorkbuddyCdpClient();
  const read = (client as unknown as { readHistorySnapshot?: () => Promise<Snapshot> }).readHistorySnapshot;
  assert.equal(typeof read, "function", "CDP 应提供单独的只读历史快照方法");
  const removed: string[] = [];
  const body = (text: string) => ({ cloneNode: () => ({ textContent: text, querySelectorAll: (selector: string) => { removed.push(selector); return []; } }) });
  const message = (id: string, role: string, text: string, finished: boolean) => ({
    getAttribute: (name: string) => name === "data-message-id" ? id : null,
    matches: (selector: string) => selector.includes(".cr-agent") && role === "assistant",
    querySelector: (selector: string) => selector === '[data-user-content]' ? role === "user" ? body(text) : null : selector === '[data-assistant-content]' ? role === "assistant" ? body(text) : null : selector.includes("conversation-finished-footer") ? finished ? {} : null : null,
  });
  const selected = { className: "_selected_", getAttribute: () => "task-a" };
  const expressions: string[] = [];
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async expression => {
    expressions.push(expression);
    return runInNewContext(expression, { document: {
      querySelectorAll: (selector: string) => selector === '[data-conversation-id]' ? [selected] : selector.includes("data-message-id") ? [message("u1", "user", "问题", true), message("a1", "assistant", "回答", true), message("draft", "assistant", "草稿", false)] : [],
      querySelector: () => null,
    } });
  };
  const result = await read!.call(client);
  assert.deepEqual(JSON.parse(JSON.stringify(result.messages)), [{ id: "u1", role: "user", text: "问题", complete: true }, { id: "a1", role: "assistant", text: "回答", complete: true }]);
  assert.ok(removed.some(selector => /cr-reasoning/.test(selector) && /tool/.test(selector) && /artifact/.test(selector)));
  assert.ok(expressions.every(expression => !/\.click\(|\.focus\(|fetch\(|Input\.|dispatchEvent|createTask|complete\(/.test(expression)));
  internal.evaluate = async expression => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === '[data-conversation-id]' ? [selected] : [],
    querySelector: (selector: string) => selector.includes("pending-sandbox-panel") ? {} : null,
  } });
  const waiting = await read!.call(client);
  assert.match(waiting.unavailableReason ?? "", /等待用户选择/);
});

test("WorkBuddy CDP 原生目录仅读取可见任务，读取 ID、标题和更新时间且不点击", async () => {
  const client = new WorkbuddyCdpClient();
  const rows = [
    { id: "new", title: "新任务", time: "2026-11-02T10:00:00.000Z", visible: true },
    { id: "old", title: "旧任务", time: "2026-11-01T10:00:00.000Z", visible: true },
    { id: "old", title: "重复任务", time: "2026-11-01T09:00:00.000Z", visible: true },
    { id: "hidden", title: "隐藏任务", time: "2026-10-01T00:00:00.000Z", visible: false },
  ];
  const clicked: string[] = [];
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async expression => runInNewContext(expression, {
    document: { querySelectorAll: () => rows.map(row => ({
      getAttribute: (name: string) => name === "data-conversation-id" ? row.id : name === "data-title" ? row.title : null,
      getBoundingClientRect: () => ({ width: row.visible ? 100 : 0, height: row.visible ? 20 : 0 }),
      getAttributeTime: () => row.time,
      querySelector: (selector: string) => selector === "time" ? { getAttribute: () => row.time } : null,
      innerText: row.title,
      click: () => clicked.push(row.id),
    })) },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  });
  const listed = await client.listConversations();
  assert.deepEqual(JSON.parse(JSON.stringify(listed)), [
    { id: "new", title: "新任务", updatedAt: rows[0].time },
    { id: "old", title: "旧任务", updatedAt: rows[1].time },
  ]);
  assert.deepEqual(clicked, []);
});

test("WorkBuddy 输入正文排除技能标签及零宽占位", async () => {
  const client = new WorkbuddyCdpClient() as any;
  for (const body of ["", "真实正文"]) {
    let tagRemoved = false;
    const editor = { cloneNode: () => ({
      get textContent() { return `${tagRemoved ? "" : "Excel 表格处理"}\u200B${body}`; },
      querySelectorAll: (selector: string) => selector.includes('data-slate-void') ? [{ remove() { tagRemoved = true; } }] : [],
    }) };
    client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
      querySelectorAll: () => [],
      querySelector: (selector: string) => selector.includes('contenteditable') ? editor : null,
    } });
    assert.equal((await client.historyAvailability()).draft, Boolean(body));
  }
});

test("WorkBuddy 当前页面存在未登记的等待选择时拒绝读取", async () => {
  let waiting = false;
  const value = await fixture({ historyAvailability: async () => ({ conversationId: "task-a", waiting }) });
  const client = value.client as WorkbuddyClient;
  const listed = await value.history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported) return;
  waiting = true;
  const result = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 100 });
  assert.equal(result.supported, false);
  if (!result.supported) assert.match(result.reason, /等待用户选择/);
});

test("WorkBuddy 页面已等待选择时不列出任务", async () => {
  const value = await fixture({ historyAvailability: async () => ({ conversationId: "task-a", waiting: true }) });
  const listed = await value.history.listSessions({ limit: 50 });
  assert.equal(listed.supported, false);
  if (!listed.supported) assert.match(listed.reason, /等待用户选择/);
});

test("WorkBuddy 分页期间出现等待选择时拒绝续页并清除缓存", async () => {
  let waiting = false;
  const value = await fixture({
    historyAvailability: async () => ({ conversationId: "task-a", waiting }),
    readHistorySnapshot: async () => ({ ...snapshot(), messages: Array.from({ length: 2 }, (_, index) => ({ id: `u${index}`, role: "user", text: `问题${index}`, complete: true })) }),
  });
  const listed = await value.history.listSessions({ limit: 50 });
  assert.equal(listed.supported, true);
  if (!listed.supported) return;
  const first = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1 });
  assert.equal(first.supported, true);
  if (!first.supported || !first.nextCursor) return;
  waiting = true;
  const rejected = await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1, cursor: first.nextCursor });
  assert.equal(rejected.supported, false);
  if (!rejected.supported) assert.match(rejected.reason, /等待用户选择/);
  waiting = false;
  assert.equal((await value.history.readSession({ sessionId: listed.sessions[0].id, limit: 1, cursor: first.nextCursor })).supported, false);
});

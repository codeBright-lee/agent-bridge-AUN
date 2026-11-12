import assert from "node:assert/strict";
import test from "node:test";
import { AgentOperationError, errorDetails } from "../src-ts/agent";
import type { PluginAbility, PluginAbilityInvocation } from "../src-ts/plugin";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";
import type { AgentRequest } from "../src-ts/agent";
import { runInNewContext } from "node:vm";

const context = { config: {}, logger: { info() {}, warn() {}, error() {} } } as any;
const invocation = { providerAid: "zcode.agentid.cn", callerAid: "peer.agentid.cn", path: "agent/task/recent", signal: new AbortController().signal } as PluginAbilityInvocation;
const client = () => ({ connect: async () => undefined, close() {}, connected: () => true, direct: async () => "回复" });
const paths = ["agent/status/readiness", ...["run", "recent", "read", "switch", "new"].map(action => `agent/task/${action}`), "agent/chat/run", "agent/image/generate", "agent/document/generate"];

test("ZCode 激活后动态透传委托任务能力并保留自身就绪入口", async () => {
  const plugin = new ZcodePlugin({ client: client() });
  assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), paths);
  const cached = plugin.abilities[2];
  await assert.rejects(cached.handler({}, invocation), /ZCode 插件尚未激活/);
  try {
    await plugin.activate(context);
    const delegate = (plugin as any).delegate;
    const source = delegate.abilities.find((ability: PluginAbility) => ability.definition.path === "agent/task/run") as PluginAbility;
    let received: unknown;
    const recent = { definition: { ...source.definition, path: "agent/task/recent" }, handler: async (params: unknown, call: PluginAbilityInvocation) => { received = [params, call]; return { sessions: [] }; } };
    delegate.abilities[delegate.abilities.findIndex((ability: PluginAbility) => ability.definition.path === recent.definition.path)] = recent;
    const forwarded = plugin.abilities.find(ability => ability.definition.path === recent.definition.path);
    assert.ok(forwarded, "激活后应读取委托当前能力");
    assert.deepEqual(await forwarded.handler({ limit: 3 }, invocation), { sessions: [] });
    assert.deepEqual(received, [{ limit: 3 }, invocation]);
    assert.deepEqual(await cached.handler({ limit: 3 }, invocation), { sessions: [] });
    assert.equal(plugin.abilities.filter(ability => ability.definition.path === "agent/task/run").length, 1);
    assert.equal((await plugin.abilities[0].handler({}, invocation) as any).status, "ready");
  } finally { await plugin.deactivate("stop"); }
  assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), paths);
});

test("ZCode 的 run 使用委托能力处理器并转换任务错误前缀", async () => {
  const plugin = new ZcodePlugin({ client: client() });
  try {
    await plugin.activate(context);
    const delegate = (plugin as any).delegate;
    const source = delegate.abilities.find((ability: PluginAbility) => ability.definition.path === "agent/task/run") as PluginAbility;
    const index = delegate.abilities.indexOf(source);
    delegate.abilities[index] = { ...source, handler: async () => { throw new AgentOperationError("WORKBUDDY_TASK_FAILED", "执行 WorkBuddy 桌面任务", new Error("WorkBuddy 任务不存在")); } };
    const run = plugin.abilities.find(ability => ability.definition.path === "agent/task/run")!;
    await assert.rejects(run.handler({ task: "继续已选任务" }, invocation), error => {
      assert.ok(error instanceof AgentOperationError);
      assert.equal(error.code, "ZCODE_TASK_FAILED");
      assert.match(errorDetails(error), /ZCode 任务不存在/);
      assert.doesNotMatch(errorDetails(error), /WorkBuddy/);
      return true;
    });
    delegate.abilities[index] = { ...source, handler: async () => { throw new Error("WorkBuddy 目标任务不存在"); } };
    await assert.rejects(run.handler({ task: "继续已选任务" }, invocation), /ZCode 目标任务不存在/);
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode 真正委托 recent/read/switch/new/run 并保留 Peer 的任务选择", async () => {
  let active: string | undefined = "old", blank = "", sequence = 0;
  const sessions = [{ id: "old", title: "已有任务" }];
  const sent: string[] = [];
  const plugin = new ZcodePlugin({ client: {
    ...client(), conversationId: async () => active,
    listConversations: async () => sessions,
    historyAvailability: async () => ({ conversationId: active, waiting: false }),
    readHistorySnapshot: async () => ({ conversationId: active, messages: [{ id: "r1", role: "assistant", text: "历史正文", complete: true }], missingReasons: [] }),
    activateConversation: async id => { active = id; blank = ""; },
    createTask: async () => { active = undefined; blank = `blank-${++sequence}`; },
    blankTaskToken: async () => blank || undefined,
    complete: async (request: AgentRequest, _expert?: string, _newTask?: boolean, expected?: string | null, expectedBlank?: string) => {
      assert.equal(active ?? null, expected);
      if (expectedBlank) assert.equal(blank, expectedBlank);
      if (!active) { active = `new-${sequence}`; sessions.push({ id: active, title: "新任务" }); blank = ""; }
      sent.push(active);
      return { text: request.task, sessionId: active };
    },
  } });
  const call = async (action: string, params: unknown = {}) => {
    const ability = plugin.abilities.find(ability => ability.definition.path === `agent/task/${action}`)!;
    return await ability.handler(params, { ...invocation, path: ability.definition.path }) as any;
  };
  try {
    await plugin.activate(context);
    assert.equal((await call("recent")).sessions[0].id, "old");
    assert.equal((await call("read", { sessionId: "old" })).turns[0].text, "历史正文");
    await call("switch", { sessionId: "old" });
    assert.equal((await call("run", { task: "继续" })).sessionId, "old");
    assert.match((await call("new")).sessionId, /pending:/);
    assert.equal((await call("run", { task: "首条" })).sessionId, "new-1");
    assert.equal((await call("run", { task: "续条" })).sessionId, "new-1");
    assert.deepEqual(sent, ["old", "new-1", "new-1"]);
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode 原生任务目录、只读快照和可用状态复用同一桌面身份", async () => {
  const client = new ZcodeCdpClient() as any;
  const nodes = [{ getAttribute: (name: string) => name === "data-testid" ? "task-item-session-a" : null, innerText: "原生任务", getBoundingClientRect: () => ({ width: 100, height: 20 }) }];
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: () => nodes }, getComputedStyle: () => ({ display: "block", visibility: "visible" }) });
  assert.deepEqual(JSON.parse(JSON.stringify(await client.listConversations())), [{ id: "session-a", title: "原生任务" }]);
  client.snapshot = async () => ({ sessionId: "session-a", editor: true, draft: "", running: false, attachments: [], rows: [{ id: "u1", role: "user", text: "问题" }, { id: "a1", role: "assistant", text: "正文", finished: true }, { id: "a2", role: "assistant", text: "未完成", finished: false }] });
  const snapshot = await client.readHistorySnapshot();
  assert.equal(snapshot.conversationId, "session-a");
  assert.deepEqual(snapshot.messages.map((message: any) => message.id), ["u1", "a1"]);
  assert.deepEqual(await client.historyAvailability(), { conversationId: "session-a", waiting: false, generating: false, draft: false });
});

test("ZCode 原生空白令牌在用户操作后失效并在发送前复核", async () => {
  const client = new ZcodeCdpClient() as any;
  const handlers = new Map<string, () => void>();
  const editor = { innerText: "", getAttribute: () => "true" };
  const root = {
    closest: (selector: string) => selector.includes('[inert]') ? null : ({ getAttribute: () => "false" }),
    querySelector: (selector: string) => selector.includes("v4-composer-input") ? editor : selector.includes("v4-session-pane") ? { getAttribute: () => "draft" } : null,
    querySelectorAll: () => [],
  };
  const page: any = { document: {
    querySelector: () => root,
    addEventListener: (event: string, handler: () => void) => handlers.set(event, handler),
    removeEventListener: (event: string) => handlers.delete(event),
  }, crypto: { randomUUID: () => "blank-token" } };
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  const token = await client.blankTaskToken();
  assert.equal(token, "blank-token");
  assert.equal(await client.blankTaskToken(), token);
  editor.innerText = "暂存草稿";
  assert.equal(await client.blankTaskToken(), undefined);
  editor.innerText = "";
  page.crypto.randomUUID = () => "draft-replaced-token";
  assert.notEqual(await client.blankTaskToken(), token);
  handlers.get("pointerdown")?.();
  page.crypto.randomUUID = () => "replacement-token";
  assert.notEqual(await client.blankTaskToken(), token);
  let inserted = false;
  client.cdp = async () => { inserted = true; };
  await assert.rejects(client.complete({ task: "不能发送" }, undefined, false, null, token), /空白任务绑定/);
  assert.equal(inserted, false);
});

function firstTurnFixture(timeoutMs = 1000) {
  const state = { id: "draft", draft: "", sent: false, sends: 0, deferred: false, microtask: false, delayed: false, delayMs: 20, switchDuringSubmit: false, switchEvent: "pointerdown", rows: [] as Array<{ id: string; role: string; text: string }> };
  const handlers = new Map<string, Set<() => void>>();
  const observers = new Set<() => void>();
  const events = { addEventListener: (name: string, listener: () => void) => { const set = handlers.get(name) ?? new Set(); set.add(listener); handlers.set(name, set); }, removeEventListener: (name: string, listener: () => void) => handlers.get(name)?.delete(listener) };
  const editor = { get innerText() { return state.draft; }, getAttribute: () => "true", focus() {} };
  const rows = () => state.rows.map(row => ({
    getAttribute: () => row.id,
    classList: { contains: () => row.role === "assistant" },
    querySelector: (selector: string) => selector.includes("data-v4-user-input") === (row.role === "user") ? { innerText: row.text, querySelectorAll: () => [] } : null,
  }));
  const root: any = {
    closest: (selector: string) => selector.includes('[inert]') ? null : ({ getAttribute: () => "false" }),
    querySelector: (selector: string) => {
      if (selector.includes("v4-composer-input")) return editor;
      if (selector.includes("v4-session-pane")) return { getAttribute: () => state.id };
      if (selector.includes("v4-composer-send")) return { disabled: !state.draft, click() {
        state.sent = true;
        state.sends++;
        const text = state.draft;
        const commit = () => { if (!state.deferred) {
          state.id = "submitted-native";
          state.rows = [{ id: "submitted-user", role: "user", text }, { id: "submitted-reply", role: "assistant", text: "本轮真实回复" }];
          for (const observer of observers) observer();
        } };
        if (state.delayed) setTimeout(commit, state.delayMs); else if (state.microtask) queueMicrotask(commit); else commit();
        if (state.switchDuringSubmit) queueMicrotask(() => { for (const handler of handlers.get(state.switchEvent) ?? []) handler(); state.id = "other-native"; state.rows = [{ id: "other-user", role: "user", text }, { id: "other-reply", role: "assistant", text: "其他会话回复" }]; for (const observer of observers) observer(); });
        state.draft = "";
      } };
      if (selector.includes("v4-feedback-like")) return {};
      return null;
    },
    querySelectorAll: (selector: string) => selector === "[data-row-id]" ? rows() : [],
  };
  const page: any = { document: { ...events, querySelector: () => root, querySelectorAll: () => [], createRange: () => ({ selectNodeContents() {}, collapse() {} }), execCommand: (_command: string, _ui: boolean, text: string) => { state.draft += text; return true; } }, window: { ...events, getSelection: () => ({ removeAllRanges() {}, addRange() {} }) }, location: { href: "zcode://workspace" }, crypto: { randomUUID: () => "native-token" }, setInterval, clearInterval, setTimeout, clearTimeout, MutationObserver: class { constructor(private callback: () => void) {} observe() { observers.add(this.callback); } disconnect() { observers.delete(this.callback); } } };
  const client = new ZcodeCdpClient({ timeoutMs }) as any;
  client.evaluate = async (expression: string) => JSON.parse(JSON.stringify(await runInNewContext(expression, page)) ?? "null");
  client.cdp = async () => { state.draft = "相同问题"; };
  return { client, state, handlers, observers };
}

test("ZCode 空白首轮只认领实际提交时捕获的原生 ID 并返回该身份", async () => {
  const { client } = firstTurnFixture();
  const response = await client.complete({ task: "相同问题", timeoutMs: 2000 }, undefined, false, null);
  assert.equal(response.text, "本轮真实回复");
  assert.equal(response.sessionId, "submitted-native");
});

test("ZCode 空白首轮等待同一页面的微任务提交身份", async () => {
  for (const delayed of [false, true]) {
    const { client, state } = firstTurnFixture();
    state.microtask = !delayed;
    state.delayed = delayed;
    const response = await client.complete({ task: "相同问题", timeoutMs: 2000 }, undefined, false, null);
    assert.equal(response.text, "本轮真实回复");
    assert.equal(response.sessionId, "submitted-native");
  }
});

test("ZCode 空白首轮等待六秒后出现的原生身份且只提交一次", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const { client, state, handlers, observers } = firstTurnFixture(30_000);
  state.delayed = true;
  state.delayMs = 6000;
  const result = client.complete({ task: "相同问题" }, undefined, false, null);
  void result.catch(() => undefined);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(state.sends, 1);
  t.mock.timers.tick(6000);
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < 7; i++) {
    t.mock.timers.tick(200);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.deepEqual(await result, { text: "本轮真实回复", sessionId: "submitted-native" });
  assert.equal(state.sends, 1);
  assert.equal(observers.size, 0);
  assert.ok([...handlers.values()].every(listeners => listeners.size === 0));
});

for (const { label, cdpTimeoutMs, requestTimeoutMs, deadlineMs } of [
  { label: "显式短期限", cdpTimeoutMs: 30_000, requestTimeoutMs: 1200, deadlineMs: 1200 },
  { label: "CDP 期限的 80%", cdpTimeoutMs: 1000, requestTimeoutMs: undefined, deadlineMs: 800 },
  { label: "默认 24 秒", cdpTimeoutMs: 30_000, requestTimeoutMs: undefined, deadlineMs: 24_000 },
]) {
  test(`ZCode 空白首轮按${label}拒绝无法确认的身份且不重发`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const { client, state, handlers, observers } = firstTurnFixture(cdpTimeoutMs);
    state.deferred = true;
    let failure: unknown;
    const result = client.complete({ task: "相同问题", timeoutMs: requestTimeoutMs }, undefined, false, null);
    void result.catch((error: unknown) => { failure = error; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(state.sends, 1);
    t.mock.timers.tick(deadlineMs - 1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(failure, undefined, "达到确认期限前不能提前拒绝");
    t.mock.timers.tick(1);
    await assert.rejects(result, /身份无法证明.*确认超时/);
    assert.equal(state.sends, 1);
    assert.equal(observers.size, 0);
    assert.ok([...handlers.values()].every(listeners => listeners.size === 0));
  });
}

test("ZCode 空白首轮等待超过五秒时仍拒绝用户切换且不重发", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  for (const event of ["pointerdown", "keydown", "click", "popstate", "hashchange", "pagehide"]) {
    const { client, state, handlers, observers } = firstTurnFixture(30_000);
    state.deferred = true;
    let settled = false;
    const result = client.complete({ task: "相同问题" }, undefined, false, null);
    void result.then(() => { settled = true; }, () => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(6000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    for (const handler of handlers.get(event) ?? []) handler();
    state.id = "other-native";
    state.rows = [{ id: "other-user", role: "user", text: "相同问题" }, { id: "other-reply", role: "assistant", text: "其他会话回复" }];
    await assert.rejects(result, /身份|切换/);
    assert.equal(state.sends, 1);
    assert.equal(observers.size, 0);
    assert.ok([...handlers.values()].every(listeners => listeners.size === 0));
  }
});

test("ZCode 空白首轮异步确认前用户切换会使提交保留失效", async () => {
  for (const event of ["pointerdown", "keydown", "click", "popstate", "hashchange", "pagehide"]) {
    const { client, state } = firstTurnFixture();
    state.deferred = true;
    state.switchDuringSubmit = true;
    state.switchEvent = event;
    await assert.rejects(client.complete({ task: "相同问题", timeoutMs: 2000 }, undefined, false, null), /身份|切换/);
  }
});

test("ZCode preserveDraft 保留发送前晚到的用户草稿", async () => {
  for (const id of ["draft", "existing-native"]) {
    const { client, state } = firstTurnFixture();
    state.id = id;
    const evaluate = client.evaluate;
    client.evaluate = async (expression: string) => { if (expression.includes("const beforeText")) state.draft = "用户刚输入的草稿"; return evaluate(expression); };
    await assert.rejects(client.complete({ task: "相同问题" }, undefined, false, id === "draft" ? null : id, undefined, true), /草稿|未输入/);
    assert.equal(state.draft, "用户刚输入的草稿");
    assert.equal(state.sent, false);
  }
});

test("ZCode 空白首轮提交后切到相同问题的其他任务也拒绝交付", async () => {
  for (const deferred of [false, true]) {
    const { client, state } = firstTurnFixture();
    state.deferred = deferred;
    const evaluate = client.evaluate;
    client.evaluate = async (expression: string) => {
      if (state.sent) {
        state.id = "unrelated-native";
        state.rows = [{ id: "other-user", role: "user", text: "相同问题" }, { id: "other-reply", role: "assistant", text: "另一个会话的回答" }];
      }
      return evaluate(expression);
    };
    await assert.rejects(client.complete({ task: "相同问题", timeoutMs: 2000 }, undefined, false, null), /身份|切换|证明/);
  }
});

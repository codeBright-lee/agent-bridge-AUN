import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { ChatgptCdpClient, ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import type { ChatgptClient } from "../src-ts/plugins/chatgpt/cdp-client";
import type { SessionHistoryProvider, SessionHistoryTurn } from "../src-ts/session-history";

const logger = { info() {}, warn() {}, error() {} };
const active = { id: "local:one", host: "h", title: "当前任务" };
const sourceId = (host = active.host, id = active.id) => JSON.stringify([host, id]);
function history(plugin: ChatgptPlugin): SessionHistoryProvider {
  const provider = (plugin as unknown as { sessionHistory?: SessionHistoryProvider }).sessionHistory;
  assert.ok(provider, "插件应提供原生历史能力描述");
  return provider;
}
function fixture() {
  let connected = true, generating = false;
  let selected: typeof active | undefined = active;
  let sessions = Array.from({ length: 55 }, (_, i) => ({ ...active, id: i ? `local:${i}` : active.id }));
  let turns: SessionHistoryTurn[] = Array.from({ length: 105 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `正文${i}` }));
  let readCount = 0;
  const forbidden = () => { assert.fail("历史读取不得发送、切换或新建会话"); };
  const client = {
    connect: async () => undefined, close() {}, connected: () => connected,
    direct: async (): Promise<string> => forbidden(), switchSession: async () => forbidden(), createSession: async (): Promise<typeof active | undefined> => forbidden(),
    listSessions: async () => sessions, activeSession: async () => selected,
    historyBusy: async () => generating,
    readSessionHistory: async () => { readCount++; return { supported: true as const, turns, complete: false, missingReasons: [] as string[] }; },
  };
  const plugin = new ChatgptPlugin({ client });
  return { plugin, client, setConnected: (value: boolean) => connected = value, setGenerating: (value: boolean) => generating = value,
    setSelected: (value: typeof active | undefined) => selected = value, setTurns: (value: SessionHistoryTurn[]) => turns = value,
    setSessions: (value: typeof sessions) => sessions = value, reads: () => readCount };
}

test("ChatGPT 原生历史列举已加载侧栏并分页，读取当前会话正文且永不走发送路径", async () => {
  const f = fixture();
  await f.plugin.activate({ config: {}, logger });
  const p = history(f.plugin);
  assert.equal(p.mode, "sidebar");
  const first = await p.listSessions({ limit: 999 });
  assert.equal(first.supported, true);
  if (!first.supported) return;
  assert.equal(first.sessions.length, 50);
  assert.equal(first.sessions[0].id, sourceId());
  assert.equal(first.complete, false);
  assert.ok(first.missingReasons.some(reason => /侧栏/.test(reason)));
  const second = await p.listSessions({ limit: 50, cursor: first.nextCursor });
  assert.equal(second.supported && second.sessions.length, 5);
  const body = await p.readSession({ sessionId: sourceId(), limit: 999 });
  assert.equal(body.supported, true);
  if (!body.supported) return;
  assert.equal(body.turns.length, 100);
  assert.equal(body.complete, false);
  const tail = await p.readSession({ sessionId: sourceId(), limit: 100, cursor: body.nextCursor });
  assert.equal(tail.supported && tail.turns.length, 5);
  assert.equal(tail.supported && tail.nextCursor, undefined);
  const other = await p.readSession({ sessionId: sourceId("h", "local:1"), limit: 100 });
  assert.equal(other.supported, false);
  assert.equal(f.reads(), 2);
  await f.plugin.deactivate();
});

test("ChatGPT 旧客户端明确不支持，scope 隔离端点且不含私钥路径", async () => {
  const client: ChatgptClient = { connect: async () => undefined, close() {}, connected: () => true, direct: async () => "" };
  const local = new ChatgptPlugin({ client });
  const remote = new ChatgptPlugin({ client });
  await local.activate({ config: {}, logger });
  await remote.activate({ config: { sshHost: "server", sshUser: "user", sshKeyPath: "/秘密/私钥" }, logger });
  assert.equal(history(local).mode, "unsupported");
  assert.equal((await history(local).listSessions({ limit: 50 })).supported, false);
  assert.notEqual(history(local).scope, history(remote).scope);
  assert.ok(!history(remote).scope.includes("秘密"));
  await local.deactivate(); await remote.deactivate();
});

test("ChatGPT 历史读取拒绝断线、生成中、未知身份和伪造游标，超限不截断", async () => {
  const f = fixture();
  await f.plugin.activate({ config: {}, logger });
  const p = history(f.plugin);
  f.setConnected(false);
  assert.equal((await p.listSessions({ limit: 50 })).supported, false);
  f.setConnected(true); f.setGenerating(true);
  assert.equal((await p.readSession({ sessionId: sourceId(), limit: 100 })).supported, false);
  assert.equal((await p.listSessions({ limit: 50 })).supported, false);
  f.setGenerating(false);
  assert.equal((await p.readSession({ sessionId: sourceId("foreign-host"), limit: 100 })).supported, false);
  f.setSelected(undefined);
  assert.equal((await p.readSession({ sessionId: sourceId(), limit: 100 })).supported, false);
  f.setSelected(active);
  await assert.rejects(p.listSessions({ limit: 50, cursor: "1" }), /游标/);
  await assert.rejects(p.readSession({ sessionId: sourceId(), limit: 0 }), /limit|条数/);
  f.setTurns([{ role: "assistant", text: "长".repeat(60_001) }]);
  await assert.rejects(p.readSession({ sessionId: sourceId(), limit: 100 }), /60,?000|60000|上限/);
  assert.equal(f.reads(), 1);
  await f.plugin.deactivate();
});

test("ChatGPT 翻页拒绝内容变化与跨查询游标，读取前后活动身份必须一致", async () => {
  const f = fixture();
  await f.plugin.activate({ config: {}, logger });
  const p = history(f.plugin);
  const page = await p.listSessions({ limit: 1 });
  assert.ok(page.supported && page.nextCursor);
  if (!page.supported) return;
  await assert.rejects(p.readSession({ sessionId: sourceId(), limit: 100, cursor: page.nextCursor }), /游标/);
  f.setSessions([{ ...active, title: "列表已经变化" }]);
  await assert.rejects(p.listSessions({ limit: 50, cursor: page.nextCursor }), /变化|游标/);
  f.client.readSessionHistory = async () => { f.setSelected({ ...active, host: "other" }); return { supported: true, turns: [{ role: "assistant", text: "不应泄漏" }], complete: false, missingReasons: [] }; };
  const changed = await p.readSession({ sessionId: sourceId(), limit: 100 });
  assert.equal(changed.supported, false);
  await f.plugin.deactivate();
});

test("ChatGPT 普通发送和会话控制共用忙碌边界，历史请求立即拒绝且不插队", async () => {
  for (const operation of ["handle", "control"] as const) {
    const f = fixture();
    let release!: () => void;
    const pending = new Promise<void>(resolve => release = resolve);
    if (operation === "handle") f.client.direct = async () => { await pending; return "完成"; };
    else f.client.createSession = async () => { await pending; return undefined as never; };
    await f.plugin.activate({ config: {}, logger });
    const running = operation === "handle" ? f.plugin.handle({ task: "执行" }) : f.plugin.controlSession({ operation: "new", sessionId: "s" });
    assert.equal((await history(f.plugin).listSessions({ limit: 50 })).supported, false);
    assert.equal(f.reads(), 0);
    release(); await running;
    assert.equal((await history(f.plugin).listSessions({ limit: 50 })).supported, true);
    await f.plugin.deactivate();
  }
});

test("ChatGPT CDP 历史脚本只读真实正文选择器，排除推理工具草稿和未确认助手内容", async () => {
  const client = new ChatgptCdpClient();
  const annotation = (conversation: string, target: string) => ({ getAttribute: (name: string) => name.endsWith("conversation") ? conversation : target });
  const user = { innerText: "问题\n展开", querySelector: () => ({ innerText: "问题" }), closest: () => null };
  const assistant = (text: string, conversation = "one", identified = true) => ({
    innerText: text, closest: (selector: string) => selector.includes("data-response-annotation") && identified ? annotation(conversation, "m") : null,
    querySelector: () => null,
  });
  const turn = {
    getAttribute: () => "turn-one",
    closest: () => ({ getAttribute: (name: string) => name.endsWith("host-id") ? active.host : name.endsWith("thread-id") ? active.id : active.title }),
    querySelectorAll: (selector: string) => selector === "[data-user-message-bubble]" ? [user]
      : selector === '[data-markdown-text-style="assistant-message"]' ? [assistant("最终答复"), assistant("其他会话", "other"), assistant("未确认", "one", false)] : [],
  };
  let generating = false;
  const expressions: string[] = [];
  const document = {
    querySelector: (selector: string) => selector.includes("sidebar-thread-selected") ? { getAttribute: (name: string) => name.endsWith("host-id") ? active.host : name.endsWith("thread-id") ? active.id : active.title }
      : selector.includes("Stop") && generating ? {} : null,
    querySelectorAll: (selector: string) => selector.includes('[data-chatgpt-conversation-turn="true"]') ? [turn] : [],
  };
  Object.assign(client, { connected: () => true, evaluate: async (expression: string) => {
    expressions.push(expression);
    assert.doesNotMatch(expression, /\.click\(|\.focus\(|Input\.|fetch\(|import\(|workspaceFiles|innerText\s*=/);
    return runInNewContext(expression, { document });
  } });
  const read = () => (client as unknown as { readSessionHistory(session: typeof active): Promise<{ supported: boolean; turns: SessionHistoryTurn[] }> }).readSessionHistory(active);
  const result = await read();
  assert.equal(result.supported, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.turns)).map((turn: SessionHistoryTurn) => [turn.role, turn.text]), [["user", "问题"], ["assistant", "最终答复"]]);
  assert.ok(expressions.some(value => value.includes("data-markdown-text-tone")));
  generating = true;
  assert.equal((await read()).supported, false);
  generating = false;
  assert.equal((await (client as unknown as { readSessionHistory(session: typeof active): Promise<{ supported: boolean }> }).readSessionHistory({ ...active, host: "forged" })).supported, false);
});

test("ChatGPT 历史正文缺少专用用户正文或 turn 身份时跳过，不采集附件与控件文案", async () => {
  const client = new ChatgptCdpClient();
  const activeSession = { id: "local:one", host: "h", title: "当前任务" };
  const messages = [
    { id: "turn-valid", body: null },
    { id: null, body: { innerText: "不可信正文" } },
  ];
  const document = {
    querySelector: (selector: string) => selector.includes("sidebar-thread-selected") ? {
      getAttribute: (name: string) => name.endsWith("host-id") ? "h" : name.endsWith("thread-id") ? "local:one" : "当前任务",
    } : null,
    querySelectorAll: (selector: string) => selector.includes('[data-chatgpt-conversation-turn="true"]') ? messages.map(message => ({
      getAttribute: (name: string) => name === "data-chatgpt-conversation-turn-id" ? message.id : null,
      querySelectorAll: (nested: string) => nested === "[data-user-message-bubble]" ? [{
        innerText: "附件秘密 + 控件文案",
        querySelector: () => message.body,
      }] : [],
    })) : [],
  };
  Object.assign(client, { connected: () => true, evaluate: async (expression: string) => runInNewContext(expression, { document }) });
  const result = await (client as unknown as { readSessionHistory(session: typeof activeSession): Promise<{ supported: boolean; turns: SessionHistoryTurn[]; missingReasons: string[] }> }).readSessionHistory(activeSession);
  assert.equal(result.supported, true);
  assert.equal(result.turns.length, 0);
  assert.ok(result.missingReasons.some(reason => /专用正文/.test(reason)), JSON.stringify(result.missingReasons));
  assert.ok(result.missingReasons.some(reason => /身份/.test(reason)));
});

test("ChatGPT 新版桌面通过搜索轮次身份读取用户正文与当前会话最终答复", async () => {
  const client = new ChatgptCdpClient();
  const user = { querySelector: () => ({ innerText: "回一句：你很帅" }) };
  const assistant = {
    innerText: "你很帅",
    closest: (selector: string) => selector.includes("data-response-annotation") ? {
      getAttribute: (name: string) => name.endsWith("conversation") ? "one" : "message-one",
    } : null,
  };
  const turn = {
    getAttribute: (name: string) => name === "data-content-search-turn-key" ? "turn-one" : null,
    querySelectorAll: (selector: string) => selector === "[data-user-message-bubble]" ? [user]
      : selector === '[data-markdown-text-style="assistant-message"]' ? [assistant] : [],
  };
  const document = {
    querySelector: (selector: string) => selector.includes("sidebar-thread-selected") ? {
      getAttribute: (name: string) => name.endsWith("host-id") ? active.host : name.endsWith("thread-id") ? active.id : active.title,
    } : null,
    querySelectorAll: (selector: string) => selector.includes("[data-content-search-turn-key]") ? [turn] : [],
  };
  Object.assign(client, { connected: () => true, evaluate: async (expression: string) => {
    assert.doesNotMatch(expression, /\.click\(|\.focus\(|Input\.|fetch\(|import\(|innerText\s*=/);
    return runInNewContext(expression, { document });
  } });
  const result = await client.readSessionHistory(active);
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.deepEqual(JSON.parse(JSON.stringify(result.turns)), [
    { role: "user", text: "回一句：你很帅" },
    { role: "assistant", text: "你很帅" },
  ]);
});

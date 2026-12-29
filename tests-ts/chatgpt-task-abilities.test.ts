import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv/dist/2020";
import { runInNewContext } from "node:vm";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import type { ChatgptClient } from "../src-ts/plugins/chatgpt/cdp-client";
import type { ChatgptSession } from "../src-ts/plugins/chatgpt/session-store";
import type { PluginAbilityInvocation } from "../src-ts/plugin";

const logger = { info() {}, warn() {}, error() {} };
const sourceId = (host: string, id: string) => JSON.stringify([host, id]);

async function fixture(blank = false) {
  let active: ChatgptSession | undefined = { host: "h1", id: "same", title: "普通聊天" };
  let created = 0, pending = false, blankToken = "";
  const sessions = [active, { host: "h2", id: "same", title: "另一主机任务" }];
  const sent: Array<{ sessionId: string; task: string }> = [];
  let gate: Promise<void> | undefined;
  const client: ChatgptClient = {
    connect: async () => undefined, close() {}, connected: () => true,
    listSessions: async () => sessions.map(item => ({ ...item })),
    activeSession: async () => active,
    switchSession: async session => { blankToken = ""; active = sessions.find(item => item.host === session.host && item.id === session.id); if (!active) throw new Error("找不到目标会话"); },
    createSession: async () => {
      if (blank) { active = undefined; pending = true; blankToken = `blank-${++created}`; return; }
      active = { host: "h1", id: `new-${++created}`, title: "新任务" }; sessions.push(active); return active;
    },
    historyBusy: async () => false,
    blankTaskToken: async () => !active ? blankToken : undefined,
    readSessionHistory: async () => ({ supported: true, turns: [{ role: "user", text: "真实问题" }, { role: "assistant", text: "真实回复" }], complete: false, missingReasons: [] }),
    direct: async (task, _timeoutMs, _attachments, _signal, _preserveDraft, expected) => {
      if (pending) { pending = false; blankToken = ""; active = { host: "h1", id: `new-${created}`, title: "新任务" }; sessions.push(active); }
      assert.ok(active);
      sent.push({ sessionId: sourceId(active.host, active.id), task });
      await gate;
      return expected === null ? { text: "实际执行结果", sessionId: sourceId(active.host, active.id) } : "实际执行结果";
    },
  };
  const plugin = new ChatgptPlugin({ client });
  await plugin.activate({ config: {}, logger });
  return {
    plugin, client, sessions, sent, active: () => active, setActive: (value: ChatgptSession | undefined) => { active = value; },
    block: (value: Promise<void> | undefined) => { gate = value; },
    invalidateBlank: () => { blankToken = ""; },
    call: async (action: string, params: unknown = {}, callerAid: string | undefined = "peer.agentid.cn", providerAid = "chatgpt.agentid.cn", signal = new AbortController().signal) => {
      const ability = plugin.abilities.find(item => item.definition.path === `agent/task/${action}`);
      assert.ok(ability, `缺少 ${action} 能力`);
      const context = { callerAid, providerAid, path: ability.definition.path, signal } as PluginAbilityInvocation;
      const result = await ability.handler(params, context);
      const ajv = new Ajv({ strict: false });
      assert.equal(ajv.validate(ability.definition.result_schema, result), true, ajv.errorsText());
      return result as any;
    },
    close: () => plugin.deactivate(),
  };
}

test("ChatGPT 任务管理列举和读取保留主机身份，不切换也不发送", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.plugin.abilities.map(item => item.definition.path), ["agent/status/readiness", "agent/task/run", "agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/image/generate", "agent/document/generate"]);
    const recent = await f.call("recent", { limit: 2 });
    assert.deepEqual(recent.sessions.map((item: { id: string }) => item.id), [sourceId("h1", "same"), sourceId("h2", "same")]);
    assert.equal(recent.scope, "sidebar");
    assert.equal(recent.complete, false);
    const first = await f.call("read", { sessionId: sourceId("h1", "same"), limit: 1 });
    assert.equal(first.turns[0].text, "真实问题");
    assert.equal((await f.call("read", { sessionId: sourceId("h1", "same"), cursor: first.nextCursor })).turns[0].text, "真实回复");
    await assert.rejects(f.call("read", { sessionId: sourceId("h2", "same") }), /当前活动会话/);
    assert.equal(f.active()?.host, "h1");
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("ChatGPT 选择按 Provider 和 Peer 隔离，目标消失不新建兜底", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: sourceId("h2", "same") });
    assert.equal(f.sent.length, 0);
    await f.call("run", { task: "继续指定主机任务" });
    await f.call("run", { task: "另一 Peer 独立任务" }, "other.agentid.cn");
    await f.call("run", { task: "另一 Provider 独立任务" }, "peer.agentid.cn", "other.agentid.cn");
    await f.call("run", { task: "原 Peer 仍续聊" });
    const created = await f.call("new");
    await f.call("run", { task: "继续新任务" });
    assert.deepEqual(f.sent.map(item => item.sessionId), [sourceId("h2", "same"), sourceId("h1", "new-1"), sourceId("h1", "new-2"), sourceId("h2", "same"), created.sessionId]);
    const pair = JSON.parse(created.sessionId);
    f.sessions.splice(f.sessions.findIndex(item => item.host === pair[0] && item.id === pair[1]), 1);
    await assert.rejects(f.call("run", { task: "不能转到新任务" }), /消失|删除|不存在|侧栏/);
    assert.equal(f.sent.length, 5);
  } finally { await f.close(); }
});

test("ChatGPT 未选择时逐次新建，附件缺少宿主上传入口时明确失败", async () => {
  const f = await fixture();
  try {
    await f.call("run", { task: "最近任务" });
    await f.call("run", { task: "切换会话：不能作为快捷命令" });
    assert.notEqual(f.sent[0].sessionId, f.sent[1].sessionId);
    assert.deepEqual(f.sent.map(item => item.task), ["最近任务", "切换会话：不能作为快捷命令"]);
    for (const params of [{}, { task: " " }, { task: "任务", sessionId: "伪造" }, { task: "x".repeat(20_001) }]) await assert.rejects(f.call("run", params), /任务参数/);
    f.client.direct = async () => ({ text: "真实附件", attachments: [{ kind: "file", filename: "结果.txt", contentType: "text/plain", data: Buffer.from("结果") }] });
    await assert.rejects(f.call("run", { task: "产生附件" }), /附件上传/);
  } finally { await f.close(); }
});

test("ChatGPT 切换与执行后核对活动会话，失败不保存选择也不返回其他会话结果", async () => {
  const f = await fixture();
  try {
    f.client.switchSession = async () => undefined;
    await assert.rejects(f.call("switch", { sessionId: sourceId("h2", "same") }), /切换|身份/);
    await f.call("run", { task: "失败后仍独立执行" });
    assert.equal(f.sent[0].sessionId, sourceId("h1", "new-1"));
    f.client.direct = async () => { f.setActive(f.sessions[0]); return "其他会话内容"; };
    await assert.rejects(f.call("run", { task: "执行时身份发生变化" }), /身份|会话/);
  } finally { await f.close(); }
});

test("ChatGPT 空白任务首轮后确认真实 ID，临时选择失效时拒绝接管", async () => {
  const f = await fixture(true);
  try {
    const created = await f.call("new");
    assert.match(created.title, /临时|待确认/);
    assert.equal(f.sent.length, 0);
    const result = await f.call("run", { task: "首轮建立真实身份" });
    assert.equal(result.sessionId, sourceId("h1", "new-1"));
    await f.call("run", { task: "后续沿用真实身份" });
    assert.equal(f.sent.at(-1)?.sessionId, result.sessionId);
    await f.call("new");
    await assert.rejects(f.call("run", { task: "其他 Peer 不可接管空白页" }, "other.agentid.cn"), /空白.*绑定/);
    await assert.rejects(f.plugin.handle({ task: "普通聊天不可接管空白页" }), /空白.*绑定/);
    await assert.rejects(f.plugin.controlSession({ operation: "new", sessionId: "ordinary" }), /空白.*绑定/);
    await assert.rejects(f.plugin.modelProvider!.complete({ prompt: "模型不可接管空白页", sessionId: "model", timeoutMs: 1000, signal: new AbortController().signal }), /空白.*绑定/);
    f.invalidateBlank();
    await f.call("switch", { sessionId: sourceId("h2", "same") }, "other.agentid.cn");
    await assert.rejects(f.call("run", { task: "不能接管已失效空白页" }), /空白|临时|失效/);
  } finally { await f.close(); }
});

test("ChatGPT 独立空白任务发送前失败不会留下无主的选择", async () => {
  const f = await fixture(true);
  try {
    const direct = f.client.direct;
    f.client.direct = async () => { throw new Error("提交前失败"); };
    await assert.rejects(f.call("run", { task: "本次无法发送" }), /提交前失败/);
    f.client.direct = direct;
    assert.equal((await f.call("run", { task: "下一次独立执行" })).sessionId, sourceId("h1", "new-2"));
  } finally { await f.close(); }
});

test("ChatGPT 读取空白令牌期间取消不留下无人持有的占用", async () => {
  const f = await fixture(true);
  try {
    const controller = new AbortController();
    const blankTaskToken = f.client.blankTaskToken!;
    f.client.blankTaskToken = async () => { const token = await blankTaskToken(); controller.abort(new Error("取消新建")); return token; };
    await assert.rejects(f.call("new", {}, "peer.agentid.cn", "chatgpt.agentid.cn", controller.signal), /取消新建/);
    f.client.blankTaskToken = blankTaskToken;
    assert.equal((await f.call("run", { task: "取消后独立执行" })).sessionId, sourceId("h1", "new-2"));
  } finally { await f.close(); }
});

test("ChatGPT 空白首轮必须收到提交绑定的 ID，不能接收另一个本轮新任务", async () => {
  const f = await fixture(true);
  try {
    await f.call("new");
    f.client.direct = async () => {
      const unrelated = { host: "h1", id: "unrelated-new", title: "另一个新任务" };
      f.sessions.push(unrelated); f.setActive(unrelated);
      return "另一个任务的内容";
    };
    await assert.rejects(f.call("run", { task: "不得接受其他新任务" }), /身份|确认|提交/);
  } finally { await f.close(); }
});

test("ChatGPT CDP 在输入和发送时核对预期任务，不向已经切换的页面发送", async () => {
  const expected = { host: "h1", id: "same", title: "目标" };
  let selected = expected, clicks = 0, inputs = 0;
  const button = { disabled: false, click: () => { clicks++; } };
  const editor = { innerText: "", querySelectorAll: () => [button], parentElement: undefined, focus: () => { document.activeElement = editor; } };
  const document = {
    body: {}, activeElement: undefined as unknown,
    querySelector: (selector: string): unknown => selector.includes("contenteditable") ? editor : selector.includes("sidebar-thread-selected") ? { getAttribute: (name: string) => name.endsWith("host-id") ? selected.host : name.endsWith("thread-id") ? selected.id : selected.title } : null,
    querySelectorAll: () => [],
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    execCommand: (_command: string, _ui: boolean, text: string) => { inputs++; editor.innerText = text; selected = { ...expected, host: "h2" }; return true; },
  };
  const client = new ChatgptCdpClient() as any;
  client.waitFor = async () => true;
  client.evaluate = async (expression: string) => runInNewContext(expression, { document, window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) } });
  client.cdp = async () => { throw new Error("保留草稿模式应在页面内检查并输入"); };
  selected = { ...expected, host: "h2" };
  await assert.rejects(client.direct("不应输入", 100, undefined, undefined, true, expected), /任务.*身份.*变化/);
  assert.equal(inputs, 0);
  selected = expected;
  await assert.rejects(client.direct("输入后用户切换", 100, undefined, undefined, true, expected), /任务.*身份.*变化/);
  assert.equal(inputs, 1);
  assert.equal(clicks, 0);
});

test("ChatGPT 保留草稿模式原子检查后输入，发送前再次核对正文", async () => {
  for (const stage of ["before-insert", "before-send"] as const) {
    const expected = { host: "h1", id: "same", title: "任务" };
    let clicks = 0, edits = 0;
    const button = { disabled: false, click: () => { clicks++; throw new Error("不应发送用户草稿"); } };
    const editor = { innerText: "", querySelectorAll: () => [button], cloneNode: () => ({ innerText: editor.innerText, querySelectorAll: () => [] }), parentElement: undefined, focus: () => { document.activeElement = editor; } };
    const document = {
      body: {}, activeElement: undefined as unknown,
      querySelector: (selector: string): unknown => selector.includes("contenteditable") ? editor : selector.includes("sidebar-thread-selected") ? { getAttribute: (name: string) => name.endsWith("host-id") ? expected.host : name.endsWith("thread-id") ? expected.id : expected.title } : null,
      querySelectorAll: () => [],
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand: (_command: string, _ui: boolean, text: string) => { edits++; editor.innerText += text; return true; },
    };
    const client = new ChatgptCdpClient() as any;
    client.waitFor = async () => true;
    client.cdp = async (_method: string, params: { text: string }) => { edits++; editor.innerText += params.text; };
    client.evaluate = async (expression: string) => {
      if (stage === "before-insert" && expression.includes("document.execCommand('insertText'")) editor.innerText = "刚刚出现的用户草稿";
      const result = runInNewContext(expression, { document, window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) } });
      if (stage === "before-send" && expression.startsWith("document.querySelector") && expression.includes("?.innerText.trim() ===")) editor.innerText += " 用户补充";
      return result;
    };
    await assert.rejects(client.direct("远程任务", 100, undefined, undefined, true, expected), /草稿|输入.*变化|输入.*校验/);
    assert.equal(clicks, 0);
    assert.equal(edits, stage === "before-insert" ? 0 : 1);
    assert.equal(editor.innerText, stage === "before-insert" ? "刚刚出现的用户草稿" : "远程任务 用户补充");
  }
});

test("ChatGPT CDP 空白首轮只接受本轮用户和助理标记证明的身份，钉住后切换立即拒绝", async () => {
  for (const scenario of ["early", "late", "modern", "provisional", "provisional-switched", "provisional-foreign", "provisional-unrelated", "provisional-ambiguous"] as const) {
    const original = { host: "h1", id: "actual-created", title: "真正任务" };
    const provisional = { host: scenario === "provisional-foreign" ? "foreign" : "local", id: "local:client-new-thread:4d62ea19-41cd-4b26-a17e-520a18569779", title: "真正任务" };
    const canonical = "01a2c0d1-7f03-76d0-b4f4-ac5a8de69c8c";
    const unrelated = { host: "h1", id: "unrelated-new", title: "其他新任务" };
    let selected: ChatgptSession | undefined, sent = false, polls = 0;
    const listeners = new Set<() => void>();
    const user = { innerText: "首轮任务", querySelector: () => undefined, closest: () => null };
    const isProvisional = scenario.startsWith("provisional");
    const reply = { innerText: "真实回复", closest: (selector: string) => selector.includes("data-response-annotation") ? { getAttribute: (name: string) => name.endsWith("conversation") ? isProvisional ? canonical : selected?.id : "new-message" } : null, querySelector: () => null };
    const otherReply = { ...reply, closest: () => ({ getAttribute: (name: string) => name.endsWith("conversation") ? "11a2c0d1-7f03-76d0-b4f4-ac5a8de69c8c" : "other-message" }) };
    const assistants = scenario === "provisional-ambiguous" ? [reply, otherReply] : [reply];
    const nodes = <T>(items: T[]) => Object.assign(items, { item: (index: number) => items[index] });
    const modern = scenario === "modern" || isProvisional;
    const turn = { getAttribute: (name: string) => name === (modern ? "data-content-search-turn-key" : "data-chatgpt-conversation-turn-id") ? "new-turn" : null, querySelectorAll: (selector: string) => selector === "[data-user-message-bubble]" ? nodes([user]) : selector.includes("data-message-author-role") && scenario === "provisional" ? nodes([{ innerText: "ChatGPT 说：\n\n真实回复\n\n17:20" }]) : selector.includes("assistant") ? nodes(scenario === "provisional-unrelated" && selector.includes("assistant-message") ? [] : assistants) : nodes([]) };
    const button = { disabled: false, click: () => { for (const listener of [...listeners]) listener(); sent = true; selected = scenario === "early" ? unrelated : isProvisional ? provisional : original; editor.innerText = ""; } };
    let switches = 0;
    const sidebarItem = { getAttribute: (name: string) => name.endsWith("host-id") ? selected?.host : name.endsWith("thread-id") ? selected?.id : selected?.title, click: () => { switches++; } };
    const editor = { innerText: "", querySelectorAll: () => [button], parentElement: undefined, focus: () => { document.activeElement = editor; } };
    const document = {
      body: {}, activeElement: undefined as unknown,
      querySelector: (selector: string): unknown => selector.includes("contenteditable") ? editor : selector.includes("sidebar-thread-selected") && selected ? { getAttribute: (name: string) => name.endsWith("host-id") ? selected?.host : name.endsWith("thread-id") ? selected?.id : selected?.title } : null,
      querySelectorAll: (selector: string): unknown[] => !sent ? [] : selector.includes("sidebar-thread-id") ? [sidebarItem] : selector.includes("assistant-message") ? assistants : selector.includes("conversation-turn") && scenario === "late" || selector.includes("data-content-search-turn-key") && modern ? [turn] : [],
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand: (_command: string, _ui: boolean, text: string) => { editor.innerText = text; return true; },
      addEventListener: (_type: string, listener: () => void) => { listeners.add(listener); },
      removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener); },
    };
    const context = { document, window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) } };
    const client = new ChatgptCdpClient() as any;
    client.connected = () => true;
    client.waitFor = async () => true;
    client.evaluate = async (expression: string) => {
      if (expression.includes("const previous = new Set") && ++polls === 2 && (scenario === "late" || scenario === "provisional-switched")) selected = unrelated;
      return runInNewContext(expression, context);
    };
    client.cdp = async () => { throw new Error("保留草稿模式应在页面内检查并输入"); };
    const token = await client.blankTaskToken();
    const result = client.direct("首轮任务", 5000, undefined, undefined, true, null, token);
    if (scenario === "modern") assert.deepEqual(await result, { text: "真实回复", sessionId: sourceId(original.host, original.id) });
    else if (scenario === "provisional") {
      assert.deepEqual(await result, { text: "真实回复", sessionId: sourceId(provisional.host, `local:${canonical}`) });
      const active = await client.activeSession();
      assert.equal(active?.id, `local:${canonical}`);
      assert.equal((await client.listSessions())[0]?.id, active.id);
      await client.switchSession(active, true);
      assert.equal(switches, 1);
      const history = await client.readSessionHistory(active);
      assert.ok(history.turns.some((item: { role: string; text: string }) => item.role === "assistant" && item.text === "真实回复"));
      selected = { ...provisional, id: `local:${canonical}` };
      const restarted = new ChatgptCdpClient() as any;
      restarted.evaluate = client.evaluate;
      assert.equal((await restarted.activeSession())?.id, active.id);
      assert.equal((await restarted.listSessions())[0]?.id, active.id);
    }
    else await assert.rejects(result, /身份|归属|确认/, scenario);
  }
});

test("ChatGPT 空白占用令牌绑定输入节点，用户点击后失效", async () => {
  const editor = { innerText: "" };
  const listeners = new Set<() => void>();
  const document = {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
    querySelectorAll: () => [],
    addEventListener: (_type: string, listener: () => void) => { listeners.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener); },
  };
  const context = { document };
  const client = new ChatgptCdpClient() as any;
  client.evaluate = async (expression: string) => runInNewContext(expression, context);
  assert.equal(typeof client.blankTaskToken, "function", "缺少空白页身份校验");
  const token = await client.blankTaskToken();
  assert.ok(token);
  assert.equal(await client.blankTaskToken(), token);
  for (const listener of [...listeners]) listener();
  assert.notEqual(await client.blankTaskToken(), token);
});

test("ChatGPT 排队取消不切换，重载清除选择，普通聊天绑定不受远程选择改变", async () => {
  const f = await fixture();
  let release!: () => void;
  try {
    await f.plugin.handle({ sessionId: "ordinary", task: "普通聊天绑定" });
    await f.call("switch", { sessionId: sourceId("h2", "same") });
    await f.plugin.handle({ sessionId: "ordinary", task: "普通聊天续聊" });
    assert.equal(f.sent.at(-1)?.sessionId, sourceId("h1", "same"));
    f.block(new Promise<void>(resolve => { release = resolve; }));
    const running = f.call("run", { task: "占用队列" });
    while (f.sent.at(-1)?.task !== "占用队列") await new Promise(resolve => setImmediate(resolve));
    const controller = new AbortController();
    const queued = f.call("switch", { sessionId: sourceId("h1", "same") }, "other.agentid.cn", "chatgpt.agentid.cn", controller.signal);
    controller.abort(new Error("取消排队"));
    const rejected = assert.rejects(queued, /取消排队/);
    const history = await f.plugin.sessionHistory.readSession({ sessionId: sourceId("h2", "same"), limit: 1 });
    assert.equal(history.supported, false);
    release(); await running; await rejected;
    assert.equal(f.active()?.host, "h2");
    f.block(undefined);
    await f.plugin.deactivate("reload");
    await f.plugin.activate({ config: {}, logger });
    assert.equal((await f.call("run", { task: "重载后独立任务" })).sessionId, sourceId("h1", "new-1"));
  } finally { release?.(); await f.close(); }
});

test("ChatGPT 旧客户端明确拒绝管理能力，不把标题当作精确 ID", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.call("switch", { sessionId: "另一主机任务" }), /ID|标识/);
    f.client.listSessions = undefined;
    for (const [action, params] of [["recent", {}], ["read", { sessionId: sourceId("h1", "same") }], ["switch", { sessionId: sourceId("h1", "same") }], ["new", {}]] as const) await assert.rejects(f.call(action, params), /不支持/);
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

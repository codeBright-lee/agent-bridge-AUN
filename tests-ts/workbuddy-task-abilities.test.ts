import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRequest } from "../src-ts/agent";
import type { PluginAbilityInvocation } from "../src-ts/plugin";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";
import { runInNewContext } from "node:vm";

async function fixture(config: Record<string, unknown> = { transport: "cdp", dailyPoints: false }) {
  let active: string | undefined = "task-current", sequence = 0, blankToken = "", waiting = false, draft = false;
  const sessions = [{ id: active!, title: "原通道任务" }, { id: "task-old", title: "已有任务" }];
  const sent: Array<{ id: string; task: string; expert?: string }> = [];
  const changes: string[] = [];
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    conversationId: async () => active,
    listConversations: async () => sessions.map(item => ({ ...item })),
    historyAvailability: async () => ({ conversationId: active, waiting, draft }),
    pendingInteractionSessionId: () => undefined as string | undefined,
    readHistorySnapshot: async () => ({ conversationId: active, messages: [{ id: "u1", role: "user", text: "历史问题", complete: true }, { id: "a1", role: "assistant", text: "历史回复", complete: true }], missingReasons: [] }),
    activateConversation: async (id: string) => { if (!sessions.some(item => item.id === id)) throw new Error("任务不存在，未发送消息"); active = id; blankToken = ""; changes.push(id); },
    createTask: async () => { active = undefined; blankToken = `blank-${++sequence}`; changes.push("new"); },
    blankTaskToken: async () => !active && !waiting ? blankToken || undefined : undefined,
    complete: async (request: AgentRequest, expert?: string, _newTask?: boolean, expected?: string | null, expectedBlankToken?: string) => {
      request.signal?.throwIfAborted();
      if (expected !== undefined && expected !== (active ?? null)) throw new Error("任务身份不一致");
      if (expectedBlankToken && expectedBlankToken !== blankToken) throw new Error("空白任务绑定失效");
      if (!active) { active = `task-new-${sequence}`; sessions.push({ id: active, title: "新任务" }); blankToken = ""; }
      sent.push({ id: active, task: request.task, ...(expert ? { expert } : {}) });
      return { text: "实际回复" };
    },
    direct: async () => "不应走旧入口",
  };
  const plugin = new WorkbuddyPlugin({ client });
  const context = { config, logger: { info() {}, warn() {}, error() {} } };
  await plugin.activate(context);
  return { plugin, client, sessions, sent, changes, context, active: () => active,
    setActive: (id: string | undefined) => { active = id; blankToken = ""; },
    busy: (state: { waiting?: boolean; draft?: boolean }) => { waiting = state.waiting ?? false; draft = state.draft ?? false; },
    call: async (path: string, params: unknown = {}, callerAid = "peer.agentid.cn", providerAid = "workbuddy.agentid.cn", signal = new AbortController().signal) => {
      const ability = plugin.abilities.find(item => item.definition.path === `agent/task/${path}`);
      assert.ok(ability, `缺少 ${path} 能力`);
      return await ability.handler(params, { providerAid, callerAid, path: ability.definition.path, signal } as PluginAbilityInvocation) as any;
    },
    close: () => plugin.deactivate("stop"),
  };
}

test("WorkBuddy Ability 切换准备传递原取消信号，恢复取消后不再切换", async () => {
  const f = await fixture();
  const controller = new AbortController();
  f.client.activateConversation = async (_id: string, _busy?: boolean, request?: Pick<AgentRequest, "signal" | "onMessage">) => {
    assert.equal(request?.signal, controller.signal);
    controller.abort(new Error("验收取消准备恢复"));
    request.signal!.throwIfAborted();
  };
  try {
    await assert.rejects(f.call("switch", { sessionId: "task-old" }, undefined, undefined, controller.signal), /验收取消准备恢复/);
    assert.deepEqual(f.changes, []);
    assert.deepEqual(f.sent, []);
  } finally { await f.close(); }
});

test("WorkBuddy 注册任务管理能力，recent/read 只读且标明原生历史范围", async () => {
  const f = await fixture();
  try {
    for (const path of ["run", "recent", "read", "switch", "new"]) assert.ok(f.plugin.abilities.some(item => item.definition.path === `agent/task/${path}`));
    const recent = await f.call("recent", { limit: 1 });
    assert.equal(recent.sessions.length, 1);
    assert.equal(recent.complete, false);
    const read = await f.call("read", { sessionId: "task-current" });
    assert.equal(read.turns[0].text, "历史问题");
    assert.equal(read.complete, false);
    assert.equal(f.active(), "task-current");
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.changes, []);
  } finally { await f.close(); }
});

test("WorkBuddy switch/run 按 Provider 和 Peer 隔离，普通聊天保留原绑定", async () => {
  const f = await fixture();
  try {
    await f.plugin.handle({ sessionId: "chat-user", task: "普通聊天" });
    const chatId = f.active();
    await f.call("switch", { sessionId: "task-old" });
    assert.equal((await f.call("run", { task: "继续已有任务" })).sessionId, "task-old");
    await f.call("run", { task: "其他 Peer" }, "other.agentid.cn");
    await f.call("run", { task: "其他 Provider" }, "peer.agentid.cn", "other-provider.agentid.cn");
    await f.call("run", { task: "原 Peer" });
    await f.plugin.handle({ sessionId: "chat-user", task: "普通续聊" });
    assert.deepEqual(f.sent.map(item => item.id), [chatId, "task-old", "task-new-2", "task-new-3", "task-old", chatId]);
  } finally { await f.close(); }
});

test("WorkBuddy 空白 new 返回显式临时句柄，首次 run 落为真实任务并继续", async () => {
  const f = await fixture();
  try {
    const created = await f.call("new");
    assert.match(created.sessionId, /^workbuddy-pending:/);
    assert.match(created.title, /临时|尚未/);
    assert.equal(f.active(), undefined);
    assert.equal(f.sent.length, 0);
    await assert.rejects(f.call("run", { task: "另一 Peer 不能接管" }, "other.agentid.cn"), /空白|绑定/);
    await assert.rejects(f.plugin.handle({ sessionId: "chat-other", task: "普通通道不能接管" }), /空白|绑定/);
    await assert.rejects(f.plugin.controlSession({ operation: "new", sessionId: "chat-new" }), /空白|绑定/);
    await assert.rejects(f.plugin.modelProvider!.complete({ prompt: "模型不能接管", sessionId: "model-user", timeoutMs: 1000, signal: new AbortController().signal }), /空白|绑定/);
    const first = await f.call("run", { task: "新建任务首条" });
    assert.equal(first.sessionId, "task-new-1");
    assert.equal((await f.call("run", { task: "新任务续聊" })).sessionId, first.sessionId);
    assert.deepEqual(f.sent.map(item => item.id), ["task-new-1", "task-new-1"]);
  } finally { await f.close(); }
});

test("WorkBuddy 目标消失、身份变化和空白句柄失效均拒绝发送", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "task-old" });
    f.sessions.splice(f.sessions.findIndex(item => item.id === "task-old"), 1);
    f.setActive("task-current");
    await assert.rejects(f.call("run", { task: "目标消失" }), /不存在|可见/);
    assert.equal(f.sent.length, 0);
    await f.call("new");
    f.setActive(undefined);
    await assert.rejects(f.call("run", { task: "另一个空白页" }), /空白|绑定|失效/);
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("WorkBuddy 待确认与激活期间取消不发送，重载清除远程选择", async () => {
  const f = await fixture();
  try {
    for (const state of [{ waiting: true }]) {
      f.busy(state);
      await assert.rejects(f.call("switch", { sessionId: "task-old" }), /草稿|确认|选择|忙/);
      await assert.rejects(f.call("new"), /草稿|确认|选择|忙/);
    }
    f.busy({});
    await f.call("switch", { sessionId: "task-old" });
    f.setActive("task-current");
    const controller = new AbortController();
    const activate = f.client.activateConversation;
    f.client.activateConversation = async id => { await activate(id); controller.abort(new Error("取消激活")); };
    await assert.rejects(f.call("run", { task: "取消不发送" }, "peer.agentid.cn", "workbuddy.agentid.cn", controller.signal), /取消/);
    assert.equal(f.sent.length, 0);
    f.client.activateConversation = activate;
    await f.plugin.deactivate("reload");
    await f.plugin.activate(f.context);
    await f.call("run", { task: "重载后独立任务" });
    assert.equal(f.sent.at(-1)?.id, "task-new-1");
  } finally { await f.close(); }
});

test("WorkBuddy CLI 明确拒绝管理能力并保留原 run 的会话隔离限制", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-task-cli-"));
  try {
    const cliPath = join(root, "codebuddy.cjs");
    await writeFile(cliPath, "throw Error('不应调用 CLI');");
    const f = await fixture({ transport: "cli", cliPath });
    try {
      for (const path of ["recent", "read", "switch", "new"]) await assert.rejects(f.call(path, path === "read" || path === "switch" ? { sessionId: "task-old" } : {}), /CLI|不支持/);
      await assert.rejects(f.call("run", { task: "独立任务" }), /CLI.*隔离|隔离.*CLI/);
      assert.equal(f.sent.length, 0);
    } finally { await f.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("WorkBuddy 空白页令牌绑定编辑器，草稿不影响令牌但点击使其失效", async () => {
  const client = new WorkbuddyCdpClient() as any;
  assert.equal(typeof client.blankTaskToken, "function");
  let clicked: (() => void) | undefined, draft = "";
  const editor = { cloneNode: () => ({ textContent: draft, querySelectorAll: () => [] }) };
  const global = { document: {
    querySelectorAll: () => [],
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
    addEventListener: (_name: string, handler: () => void) => { clicked = handler; },
    removeEventListener() {},
  } };
  client.evaluate = async (expression: string) => runInNewContext(expression, global);
  const token = await client.blankTaskToken();
  assert.ok(token);
  assert.equal(await client.blankTaskToken(), token);
  clicked!();
  assert.notEqual(await client.blankTaskToken(), token);
  const nextToken = await client.blankTaskToken();
  draft = "用户草稿";
  assert.equal(await client.blankTaskToken(), nextToken);
});

test("WorkBuddy CDP 发送前再次核验空白令牌及编辑器，失效时不输入", async () => {
  for (const change of ["点击", "编辑器"] as const) {
    const client = new WorkbuddyCdpClient() as any;
    let clicked: (() => void) | undefined, inputs = 0;
    let editor = { cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
    const global = { document: {
      querySelectorAll: () => [],
      querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
      addEventListener: (_name: string, handler: () => void) => { clicked = handler; },
      removeEventListener() {},
    } };
    client.evaluate = async (expression: string) => runInNewContext(expression, global);
    client.cdp = async () => { inputs++; };
    const token = await client.blankTaskToken();
    if (change === "点击") clicked!();
    else editor = { cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
    await assert.rejects(client.complete({ task: "不应输入", sessionId: "logical" }, undefined, false, null, token), /预期会话|会话/);
    assert.equal(inputs, 0);
  }
});

test("WorkBuddy 原生任务回复后的身份不符时拒绝结果，自己绑定的待确认仍可续聊", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "task-old" });
    const complete = f.client.complete;
    let bindingId: string | undefined;
    f.client.complete = async (...args) => { bindingId = args[0].sessionId; return complete(...args); };
    await f.call("run", { task: "触发待确认" });
    f.busy({ waiting: true });
    f.client.pendingInteractionSessionId = () => bindingId;
    await f.call("run", { task: "继续待确认" });
    assert.equal(f.sent.at(-1)?.id, "task-old");
    f.busy({});
    f.client.pendingInteractionSessionId = () => undefined;
    f.client.complete = async (...args) => { const response = await complete(...args); f.setActive("task-current"); return response; };
    await assert.rejects(f.call("run", { task: "回复后切换" }), /回复后任务身份/);
  } finally { await f.close(); }
});

test("WorkBuddy 原生话题可由原调用者回复编号，待确认时不激活其他任务", async () => {
  const f = await fixture();
  let bindingId: string | undefined;
  f.client.pendingInteractionSessionId = () => bindingId;
  f.client.complete = async (request: AgentRequest) => {
    if (bindingId) {
      assert.equal(request.sessionId, bindingId);
      assert.equal(request.task, "2");
      bindingId = undefined;
      f.busy({});
      return { text: "音频转文字已继续" };
    }
    bindingId = request.sessionId;
    f.busy({ waiting: true });
    const prompt = "确认开始音频文件转文字？约 0.6 积分/分钟。";
    return { text: `${prompt}\n1. 确认\n2. 本次会话始终允许\n3. 拒绝`, interaction: {
      interactionId: "credit", revision: "r1", sessionId: "task-old", prompt,
      options: ["确认", "本次会话始终允许", "拒绝"].map((label, index) => ({ optionId: String(index + 1), label })),
    } };
  };
  try {
    await f.call("switch", { sessionId: "task-old" });
    assert.match((await f.call("run", { task: "转写音频" })).text, /0\.6 积分\/分钟/);
    await assert.rejects(f.call("switch", { sessionId: "task-old" }, "other.agentid.cn"), /原任务调用者/);
    await assert.rejects(f.call("switch", { sessionId: "task-current" }), /待确认/);
    assert.equal((await f.call("switch", { sessionId: "task-old" })).sessionId, "task-old");
    assert.equal((await f.call("run", { task: "2" })).text, "音频转文字已继续");
    assert.deepEqual(f.changes, ["task-old"]);
  } finally { await f.close(); }
});

test("WorkBuddy 续聊恢复任务时允许列表读取后出现的草稿", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "task-old" });
    f.setActive("task-current");
    const list = f.client.listConversations;
    f.client.listConversations = async () => { const rows = await list(); f.busy({ draft: true }); return rows; };
    await f.call("run", { task: "替换草稿并续聊" });
    assert.equal(f.active(), "task-old");
    assert.deepEqual(f.sent, [{ id: "task-old", task: "替换草稿并续聊" }]);
  } finally { await f.close(); }
});

test("WorkBuddy 同一任务出现草稿时继续发送新消息", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "task-old" });
    const original = f.client.listConversations;
    f.client.listConversations = async () => { const rows = await original(); f.busy({ draft: true }); return rows; };
    await f.call("run", { task: "替换竞态草稿" });
    assert.deepEqual(f.sent, [{ id: "task-old", task: "替换竞态草稿" }]);
  } finally { await f.close(); }
});

test("WorkBuddy CDP 远程输入替换读取或聚焦期间出现的草稿", async () => {
  for (const point of ["读取消息", "输入框聚焦"] as const) {
    const client = new WorkbuddyCdpClient() as any;
    let draft = "", inputs = 0, sent = 0, keyEvents = 0;
    const editor = {
      __reactFiberTest: { memoizedProps: { viewConversationId: "native", editor: { string: () => draft, start: () => ({ path: [0, 0], offset: 0 }), end: () => ({ path: [0, 0], offset: draft.length }), select() {}, insertText(value: string) { draft = value; inputs++; } } } },
      get innerText() { return draft; },
      cloneNode: () => ({ textContent: draft, querySelectorAll: () => [] }),
      focus: () => { if (point === "输入框聚焦") draft = "用户刚输入的草稿"; },
    };
    const document = {
      querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => "native" }] : [],
      querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('button[aria-label="发送"]') ? { disabled: false, click: () => { sent++; } } : null,
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand: (_command: string, _ui: boolean, text: string) => { draft += text; inputs++; return true; },
    };
    client.evaluate = async (expression: string) => {
      if (expression.startsWith("JSON.stringify") && point === "读取消息") draft = "用户刚输入的草稿";
      return runInNewContext(expression, { document, window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) } });
    };
    client.readInteraction = async () => undefined;
    client.waitForConversation = async () => undefined;
    client.waitFor = async () => true;
    client.cdp = async () => { keyEvents++; };
    client.waitForReply = async () => ({ text: "完成" });
    assert.deepEqual(await client.complete({ task: "远程任务", sessionId: "logical" }, undefined, false, "native", undefined, true), { text: "完成" });
    assert.equal(draft, "远程任务");
    assert.equal(inputs, 1);
    assert.equal(keyEvents, 0);
    assert.equal(sent, 1);
  }
});

test("WorkBuddy CDP 远程输入通过 Slate 原生接口替换已有正文", async () => {
  const client = new WorkbuddyCdpClient() as any;
  let text = "已有草稿", sent = 0;
  const editor = {
    __reactFiberTest: { memoizedProps: { viewConversationId: "native" }, return: { memoizedProps: { editor: { string: () => text, start: () => ({ path: [0, 0], offset: 0 }), end: () => ({ path: [0, 0], offset: text.length }), select(range: unknown) { assert.deepEqual(JSON.parse(JSON.stringify(range)), { anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 0], offset: text.length } }); }, insertText: (value: string) => { text = value; } } } } },
    get innerText() { return text; },
    cloneNode: () => ({ textContent: text, querySelectorAll: () => [] }),
    focus() {},
  };
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) }, document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => "native" }] : [],
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('button[aria-label="发送"]') ? { disabled: false, click: () => { sent++; } } : null,
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    execCommand: () => assert.fail("execCommand 只修改 Slate 的零宽占位 DOM，不能用于原生输入"),
  } });
  client.readInteraction = async () => undefined;
  client.waitForConversation = async () => undefined;
  client.waitFor = async () => true;
  client.cdp = async () => assert.fail("远程输入不能走清空或分离的 CDP 输入");
  client.waitForReply = async () => ({ text: "完成" });
  assert.deepEqual(await client.complete({ task: "远程任务", sessionId: "logical" }, undefined, false, "native", undefined, true), { text: "完成" });
  assert.equal(text, "远程任务");
  assert.equal(sent, 1);
});

test("WorkBuddy CDP 空白任务首轮发送前追加草稿时拒绝提交", async () => {
  for (const lateDraft of [true, false]) {
    const client = new WorkbuddyCdpClient() as any;
    let text = "", selected: string | null = null, sent = 0;
    const editor = {
      __reactFiberTest: { memoizedProps: { get viewConversationId() { return selected; }, editor: { string: () => text, start: () => ({ path: [0, 0], offset: 0 }), end: () => ({ path: [0, 0], offset: 0 }), select() {}, insertText: (value: string) => { text = value; } } } },
      get innerText() { return text; },
      cloneNode: () => ({ textContent: text, querySelectorAll: () => [] }),
      focus() {},
    };
    const global = {
      setTimeout, clearTimeout, setInterval, clearInterval,
      __agentBridgeWorkbuddyBlankTask: { token: "blank", editor },
      window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
      document: {
        querySelectorAll: (selector: string) => selector === "[data-conversation-id]" && selected ? [{ className: "_selected_", getAttribute: () => selected }] : [],
        querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('button[aria-label="发送"]') ? { disabled: false, click: () => { sent++; selected = "native-created"; } } : null,
        createRange: () => ({ selectNodeContents() {}, collapse() {} }),
        execCommand: (_command: string, _ui: boolean, value: string) => { text = value; return true; },
        addEventListener() {}, removeEventListener() {},
      },
    };
    client.evaluate = async (expression: string) => runInNewContext(expression, global);
    client.readInteraction = async () => undefined;
    client.waitFor = async (expression: string) => { if (lateDraft && expression.includes('button[aria-label="发送"]')) text += "用户刚追加的草稿"; return true; };
    client.cdp = async () => assert.fail("远程输入不能走清空或分离的 CDP 输入");
    client.waitForReply = async () => ({ text: "完成" });
    const result = client.complete({ task: "远程任务", sessionId: "logical" }, undefined, false, null, "blank", true);
    if (lateDraft) {
      await assert.rejects(result, /正文|草稿|未发送/);
      assert.equal(text, "远程任务用户刚追加的草稿");
      assert.equal(selected, null);
      assert.equal(sent, 0);
    } else {
      assert.deepEqual(await result, { text: "完成", sessionId: "native-created" });
      assert.equal(sent, 1);
    }
  }
});

test("WorkBuddy CDP 等待发送按钮期间取消后不点击提交", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const controller = new AbortController();
  let sent = 0;
  client.evaluate = async (expression: string) => {
    if (expression.startsWith("JSON.stringify")) return "[]";
    if (expression.includes("button.click(); return true")) sent++;
    return true;
  };
  client.readInteraction = async () => undefined;
  client.waitForConversation = async () => undefined;
  client.waitFor = async (expression: string) => { if (expression.includes('button[aria-label="发送"]')) controller.abort(new Error("等待发送时取消")); return true; };
  client.cdp = async () => undefined;
  client.waitForReply = async () => ({ text: "不应返回" });
  await assert.rejects(client.complete({ task: "不应发送", sessionId: "logical", signal: controller.signal }, undefined, false, "native"), /取消/);
  assert.equal(sent, 0);
});

test("WorkBuddy CDP 读取待确认选项期间取消后不点击选项", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const controller = new AbortController();
  let clicked = 0;
  client.pendingInteraction = { sessionId: "logical", prompt: "请选择", options: ["同意"] };
  client.waitForConversation = async () => undefined;
  client.evaluate = async (expression: string) => {
    if (expression.startsWith("JSON.stringify")) { controller.abort(new Error("读取选项时取消")); return "[]"; }
    if (expression.includes("option.click()")) clicked++;
    return true;
  };
  client.waitForReply = async () => ({ text: "不应返回" });
  await assert.rejects(client.complete({ task: "1", sessionId: "logical", signal: controller.signal }, undefined, false, "native"), /取消/);
  assert.equal(clicked, 0);
});

test("WorkBuddy CDP 待确认选项不受读取消息后出现的草稿阻拦", async () => {
  for (const nativeInput of [true, false]) {
    const client = new WorkbuddyCdpClient() as any;
    let draft = "", clicked = 0;
    const interaction = { sessionId: "logical", prompt: "请选择", options: ["同意"] };
    client.pendingInteraction = interaction;
    client.waitForConversation = async () => undefined;
    client.waitForReply = async () => ({ text: "已继续" });
    const editor = {
      __reactFiberTest: { memoizedProps: { viewConversationId: "native" } },
      cloneNode: () => ({ textContent: draft, querySelectorAll: () => [] }),
    };
    const dialog = { innerText: "请选择\n1. 同意" };
    const option = { innerText: "1. 同意", disabled: false, getAttribute: () => null,
      closest: (selector: string) => selector.includes('[role="dialog"]') ? dialog : null, click: () => { clicked++; } };
    client.evaluate = async (expression: string) => {
      if (expression.startsWith("JSON.stringify")) draft = "用户刚输入的草稿";
      return runInNewContext(expression, { document: {
        querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => "native" }] : selector.includes("pending-sandbox-panel") ? [option] : [],
        querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
      } });
    };
    const result = client.complete({ task: "1", sessionId: "logical" }, undefined, false, "native", undefined, nativeInput);
    assert.deepEqual(await result, { text: "已继续" });
    assert.equal(clicked, 1);
    assert.equal(draft, "用户刚输入的草稿");
  }
});

test("WorkBuddy 释放已失效的空白保留，旧 Peer 句柄不能发送且 new/switch 可恢复", async () => {
  const f = await fixture();
  try {
    await f.call("new");
    f.setActive(undefined);
    await assert.rejects(f.call("run", { task: "旧句柄不能发送" }), /绑定|失效/);
    await f.call("switch", { sessionId: "task-old" }, "other.agentid.cn");
    await assert.rejects(f.call("run", { task: "切换后旧句柄仍无效" }), /绑定|失效/);
    await f.call("new", {}, "other.agentid.cn");
    f.setActive("task-current");
    const created = await f.call("new");
    assert.match(created.sessionId, /^workbuddy-pending:/);
    assert.equal((await f.call("run", { task: "恢复后的新任务" })).sessionId, "task-new-3");
    assert.equal(f.sent.length, 1);
  } finally { await f.close(); }
});

test("WorkBuddy 新建读取空白令牌时取消不留下无人持有的保留", async () => {
  const f = await fixture();
  try {
    const controller = new AbortController();
    const token = f.client.blankTaskToken;
    f.client.blankTaskToken = async () => { const result = await token(); controller.abort(new Error("读取令牌时取消")); return result; };
    await assert.rejects(f.call("new", {}, "peer.agentid.cn", "workbuddy.agentid.cn", controller.signal), /取消/);
    f.client.blankTaskToken = token;
    assert.match((await f.call("new")).sessionId, /^workbuddy-pending:/);
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("WorkBuddy 未选择任务的独立 run 失败后撤销本轮空白保留", async () => {
  const f = await fixture();
  try {
    const complete = f.client.complete;
    f.client.complete = async () => { throw new Error("桌面暂时失败"); };
    await assert.rejects(f.call("run", { task: "独立执行失败" }), /桌面暂时失败/);
    f.client.complete = complete;
    assert.equal((await f.call("run", { task: "重新独立执行" })).sessionId, "task-new-2");
    assert.equal(f.sent.length, 1);
  } finally { await f.close(); }
});

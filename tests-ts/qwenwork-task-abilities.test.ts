import { qwenTestPage } from "./qwenwork-test-page";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv/dist/2020";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";
import type { PluginAbilityInvocation } from "../src-ts/plugin";

const now = "2026-11-10T01:00:00.000Z";
async function fixture(blankCreation = false) {
  let active: string | undefined = "user-chat", created = 0, blankToken: string | undefined, online = true;
  const sessions = [{ id: "user-chat", name: "普通任务", updatedAt: now }, { id: "old-chat", name: "已有任务", updatedAt: now }];
  const sent: Array<{ id: string; task: string }> = [];
  let gate: Promise<void> | undefined;
  const client = {
    connect: async () => { online = true; }, connected: () => online, close() {}, send: async () => undefined, direct: async () => "不用",
    currentSessionId: async () => active,
    blankTaskToken: async () => blankToken,
    createSession: async (_name?: string, forceNew = false, preserveDraft = false) => {
      if (!forceNew) { active = `control-${++created}`; sessions.push({ id: active, name: "控制新任务", updatedAt: now }); return active; }
      assert.equal(preserveDraft, true);
      if (blankCreation) { active = undefined; blankToken = `blank-${++created}`; return; }
      active = `new-${++created}`; sessions.push({ id: active, name: "新任务", updatedAt: now }); return active;
    },
    activateSession: async (id: string) => { if (!sessions.some(s => s.id === id)) throw new Error("任务不存在"); active = id; blankToken = undefined; },
    queryHistory: async (path: string, input: Record<string, unknown>) => {
      if (path === "chats.list") return sessions;
      if (path === "chats.listArchived" || path === "chats.listDeleted") return [];
      if (path === "chats.get") return sessions.some(s => s.id === input.id) ? { ...sessions.find(s => s.id === input.id), subChats: [{ id: `sub-${input.id}` }] } : undefined;
      return { messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "问题" }], createdAt: now }, { id: "m2", role: "assistant", parts: [{ type: "text", text: "回复" }], createdAt: now }], hasMoreBefore: false };
    },
    complete: async (task: string, _timeout?: number, _signal?: AbortSignal, _expected?: string, _attachments?: unknown, _onMessage?: unknown, preserveDraft?: boolean) => {
      assert.equal(preserveDraft, true);
      if (!active) { active = `native-${created}`; sessions.push({ id: active, name: "新任务", updatedAt: now }); blankToken = undefined; }
      sent.push({ id: active, task }); await gate; return { text: "实际回复", sessionId: active };
    },
  };
  const dataDir = await mkdtemp(join(tmpdir(), "qwen-task-abilities-"));
  const plugin = new QwenworkPlugin({ client, httpPort: 0, healthIntervalMs: 60_000 });
  const activate = () => plugin.activate({ config: {}, dataDir });
  await activate();
  const call = async (path: string, params: unknown = {}, callerAid: string | undefined = "peer.agentid.cn", providerAid = "qwen.agentid.cn", signal = new AbortController().signal) => {
    const ability = plugin.abilities.find(a => a.definition.path === `agent/task/${path}`);
    assert.ok(ability, `缺少 ${path} 能力`);
    const result = await ability.handler(params, { providerAid, callerAid, path: ability.definition.path, signal } as PluginAbilityInvocation);
    const ajv = new Ajv({ strict: false });
    assert.equal(ajv.validate(ability.definition.result_schema, result), true, ajv.errorsText());
    return result as any;
  };
  return { client, plugin, sessions, sent, call, activate, active: () => active, setActive: (id: string | undefined) => { active = id; blankToken = undefined; }, setOnline: (value: boolean) => { online = value; }, changeBlank: () => { blankToken = "other-blank"; }, block: (value: Promise<void>) => { gate = value; }, close: async () => { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); } };
}

test("千问原生任务能力注册完整，历史读取保持只读并复用正文游标", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.plugin.abilities.map(a => a.definition.path), ["agent/status/readiness", "agent/task/run", "agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", "agent/image/generate", "agent/document/generate", "agent/skill/open", "agent/session/interaction/respond"]);
    assert.equal(f.plugin.abilities[1].definition.contract_revision, "5");
    const recent = await f.call("recent", { limit: 1 });
    assert.equal(recent.sessions.length, 1); assert.ok(recent.nextCursor); assert.equal(recent.scope, "persisted");
    const first = await f.call("read", { sessionId: "old-chat", limit: 1 });
    assert.equal(first.turns[0].text, "问题"); assert.ok(first.nextCursor);
    const second = await f.call("read", { sessionId: "old-chat", limit: 1, cursor: first.nextCursor });
    assert.equal(second.turns[0].text, "回复"); assert.equal(f.active(), "user-chat"); assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("千问选择按 Provider 与 Peer 隔离，无选择的 run 独立新建且重载清除选择", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "old-chat" }); assert.equal(f.sent.length, 0);
    await f.call("run", { task: "继续" });
    await f.call("run", { task: "另一 Peer" }, "other.agentid.cn");
    await f.call("run", { task: "另一 Provider" }, "peer.agentid.cn", "other-provider.agentid.cn");
    await f.call("run", { task: "原选择" });
    const created = await f.call("new"); assert.equal(created.sessionId, "new-3");
    await f.call("run", { task: "继续新任务" });
    assert.deepEqual(f.sent.map(s => s.id), ["old-chat", "new-1", "new-2", "old-chat", "new-3"]);
    f.sessions.splice(f.sessions.findIndex(s => s.id === "new-3"), 1);
    await assert.rejects(f.call("run", { task: "消失不能新建兜底" }), /不存在|不可读取/); assert.equal(f.sent.length, 5);
    await f.plugin.deactivate("reload"); await f.activate();
    await f.call("run", { task: "重载独立任务" }); assert.equal(f.sent.at(-1)?.id, "new-4");
  } finally { await f.close(); }
});

test("千问待确认问题保护原任务，只允许原认证调用者回答一次并续跑", async () => {
  const f = await fixture();
  try {
    const client = f.client as any;
    let pending: string | undefined, replies = 0;
    const interaction = { interactionId: "question-one", revision: "version-one", sessionId: "old-chat", prompt: "红色如何处理？",
      options: [{ optionId: "input", label: "让用户可以输入", input: true }] };
    const complete = client.complete;
    client.pendingInteractionSessionId = () => pending;
    client.complete = async (...args: any[]) => {
      assert.equal(args[10], "task-bound");
      const result = await complete(...args); pending = result.sessionId;
      return { ...result, text: "", interaction };
    };
    client.respondInteraction = async (response: any) => {
      assert.equal(response.input, "仅订正字标红"); replies++; pending = undefined;
      return { text: "原任务继续完成", sessionId: "old-chat" };
    };
    await f.call("switch", { sessionId: "old-chat" });
    assert.deepEqual((await f.call("run", { task: "整理正文", interactionMode: "task-bound" })).interaction, interaction);
    for (const action of [() => f.call("new"), () => f.call("switch", { sessionId: "user-chat" }),
      () => f.call("run", { task: "不抢占" }), () => f.plugin.handle({ task: "不抢占" }),
      () => f.plugin.controlSession({ operation: "new", sessionId: "other" }),
      () => f.plugin.modelProvider!.complete({ prompt: "不抢占", sessionId: "model", signal: new AbortController().signal, timeoutMs: 1000 })]) {
      await assert.rejects(action(), /待确认|等待.*回答/);
      assert.equal(f.active(), "old-chat");
      assert.equal(f.sent.length, 1);
    }
    const ability = f.plugin.abilities.find(item => item.definition.path === "agent/session/interaction/respond")!;
    const response = { requestId: "original", interactionId: "question-one", revision: "version-one", sessionId: "old-chat", optionId: "input", input: "仅订正字标红", responseId: "answer-one" };
    const context = { providerAid: "qwen.agentid.cn", callerAid: "peer.agentid.cn", path: ability.definition.path, signal: new AbortController().signal };
    await assert.rejects(ability.handler(response, { ...context, callerAid: "other.agentid.cn" }), /认证|调用者/);
    await assert.rejects(ability.handler(response, { ...context, providerAid: "other.agentid.cn" }), /认证|调用者/);
    assert.equal(replies, 0);
    const result = await ability.handler(response, context);
    const ajv = new Ajv({ strict: false });
    assert.equal(ajv.validate(ability.definition.result_schema, result), true, ajv.errorsText());
    assert.deepEqual(result, { text: "原任务继续完成", sessionId: "old-chat" });
    await assert.rejects(ability.handler(response, context), /失效|认证/);
    assert.equal(replies, 1);
  } finally { await f.close(); }
});

test("千问新建空白页以临时句柄绑定，首轮返回原生 ID 后能够继续", async () => {
  const f = await fixture(true);
  try {
    const created = await f.call("new"); assert.match(created.sessionId, /^qwenwork-pending:/); assert.equal(f.sent.length, 0);
    let navigated = false;
    (f.client as any).openSkillRoute = async () => { navigated = true; };
    const skillOpen = f.plugin.abilities.find(ability => ability.definition.path === "agent/skill/open")!;
    await assert.rejects(skillOpen.handler({ intent: "打开股票技能" }, { providerAid: "qwen.agentid.cn", callerAid: "peer.agentid.cn", path: "agent/skill/open", signal: new AbortController().signal }), /空白.*绑定/);
    assert.equal(navigated, false);
    await assert.rejects(f.call("new", {}, "other.agentid.cn"), /空白.*绑定/);
    await assert.rejects(f.call("run", { task: "其他 Peer 不接管" }, "other.agentid.cn"), /空白.*绑定/);
    await assert.rejects(f.plugin.handle({ task: "普通通道不接管" }), /空白.*绑定/);
    await assert.rejects(f.plugin.controlSession({ operation: "new", sessionId: "normal-new" }), /空白.*绑定/);
    await assert.rejects(f.plugin.modelProvider!.complete({ prompt: "模型不接管", sessionId: "model-thread", timeoutMs: 1000, signal: new AbortController().signal }), /空白.*绑定/);
    f.setOnline(false);
    const connect = f.client.connect;
    let modelConnects = 0;
    f.client.connect = async () => { modelConnects++; await connect(); };
    await assert.rejects(f.plugin.modelProvider!.complete({ prompt: "离线模型不接管", sessionId: "model-thread", timeoutMs: 1000, signal: new AbortController().signal }), /空白.*绑定|未连接/);
    assert.equal(modelConnects, 0);
    f.client.connect = connect;
    f.setOnline(true);
    await assert.rejects(f.call("read", { sessionId: created.sessionId }), /临时|不存在/);
    assert.equal((await f.call("run", { task: "第一轮" })).sessionId, "native-1");
    assert.equal((await f.call("run", { task: "第二轮" })).sessionId, "native-1");
    assert.deepEqual(f.sent.map(s => s.id), ["native-1", "native-1"]);
  } finally { await f.close(); }
});

test("千问空白页凭据变化或切换身份不符时不发送任务", async () => {
  const f = await fixture(true);
  try {
    await f.call("new"); f.changeBlank();
    await assert.rejects(f.call("run", { task: "过期空白页不发送" }), /空白.*失效/); assert.equal(f.sent.length, 0);
    await f.call("switch", { sessionId: "old-chat" });
    await f.plugin.deactivate("reload"); await f.activate();
    const activate = f.client.activateSession;
    f.client.activateSession = async id => { await activate(id); f.setActive("user-chat"); };
    await assert.rejects(f.call("switch", { sessionId: "old-chat" }), /身份|校验/); assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("千问独立 run 失败释放临时选择，新建后页面失效也不锁住后续管理", async () => {
  const f = await fixture(true);
  try {
    const complete = f.client.complete;
    f.client.complete = async () => { throw new Error("发送前检查失败"); };
    await assert.rejects(f.call("run", { task: "失败独立任务" }), /发送前检查失败/);
    f.client.complete = complete;
    const created = await f.call("new");
    assert.match(created.sessionId, /^qwenwork-pending:/);
    f.changeBlank();
    await f.call("switch", { sessionId: "old-chat" });
    assert.equal(f.active(), "old-chat");
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("千问等待空白页凭据期间取消，不遗留没有选择者的占用", async () => {
  const f = await fixture(true);
  try {
    const controller = new AbortController();
    const token = f.client.blankTaskToken;
    f.client.blankTaskToken = async () => { controller.abort(new Error("获取凭据时取消")); return token(); };
    await assert.rejects(f.call("new", {}, "peer.agentid.cn", "qwen.agentid.cn", controller.signal), /取消/);
    f.client.blankTaskToken = token;
    await f.call("switch", { sessionId: "old-chat" });
    assert.equal(f.active(), "old-chat");
  } finally { await f.close(); }
});

test("千问独立 run 获取空白页凭据时断线，会释放已创建的临时绑定", async () => {
  const f = await fixture(true);
  try {
    const token = f.client.blankTaskToken;
    f.client.blankTaskToken = async () => { const value = await token(); f.setOnline(false); return value; };
    await assert.rejects(f.call("run", { task: "凭据返回后断线" }), /未连接|断开/);
    f.setOnline(true);
    f.client.blankTaskToken = token;
    const created = await f.call("new");
    assert.match(created.sessionId, /^qwenwork-pending:/);
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("千问待处理空白任务断线后同一 Peer run 先重连再继续，不接管其他页面", async () => {
  const f = await fixture(true);
  try {
    await f.call("new");
    f.setOnline(false);
    const result = await f.call("run", { task: "断线后继续" });
    assert.equal(result.sessionId, "native-1");
    assert.deepEqual(f.sent.map(item => item.id), ["native-1"]);
    f.setOnline(false);
    await f.call("switch", { sessionId: "old-chat" });
    assert.equal(f.active(), "old-chat");
  } finally { await f.close(); }
});

test("千问手动切换原生会话后，普通聊天、controlSession 和模型入口释放 stale pending", async () => {
  const f = await fixture(true);
  try {
    await f.call("new");
    f.setActive("old-chat");
    f.setOnline(false);
    const complete = f.client.complete;
    f.client.complete = async () => ({ text: "实际回复", sessionId: f.active() ?? "old-chat" });
    const ordinary = await f.plugin.handle({ task: "普通通道继续" });
    f.client.complete = complete;
    assert.equal(ordinary.text, "实际回复");
    assert.equal(f.active(), "old-chat");
    await f.call("new");
    f.setActive("old-chat");
    f.setOnline(false);
    await f.plugin.controlSession({ operation: "new", sessionId: "control-session" });
    await f.call("new");
    f.setActive("old-chat");
    f.setOnline(false);
    const model = (f.plugin as any).modelProvider;
    assert.ok(model);
    const connect = f.client.connect;
    let modelConnects = 0;
    f.client.connect = async () => { modelConnects++; await connect(); };
    await assert.rejects(model.complete({ prompt: "离线模型不能启动桌面", sessionId: "model-thread", timeoutMs: 1000, signal: new AbortController().signal }), /空白.*绑定|未连接|CDP.*断/);
    assert.equal(modelConnects, 0);
    f.setOnline(true);
    await model.complete({ prompt: "模型入口", sessionId: "model-thread", timeoutMs: 1000, signal: new AbortController().signal });
  } finally { await f.close(); }
});

test("千问任务排队取消不会切换，切换期间取消不会发送", async () => {
  const f = await fixture(); let finish!: () => void;
  try {
    await f.call("switch", { sessionId: "old-chat" });
    f.block(new Promise<void>(resolve => { finish = resolve; }));
    const running = f.call("run", { task: "占用" });
    while (!f.sent.length) await new Promise(resolve => setImmediate(resolve));
    const controller = new AbortController();
    const queued = f.call("switch", { sessionId: "user-chat" }, "other.agentid.cn", "qwen.agentid.cn", controller.signal);
    controller.abort(new Error("排队取消")); finish(); await running;
    await assert.rejects(queued, /取消/); assert.equal(f.active(), "old-chat");
    const cancelled = new AbortController();
    const activate = f.client.activateSession;
    f.client.activateSession = async id => { await activate(id); cancelled.abort(new Error("激活取消")); };
    await assert.rejects(f.call("run", { task: "不发" }, "peer.agentid.cn", "qwen.agentid.cn", cancelled.signal), /取消/); assert.equal(f.sent.length, 1);
  } finally { finish?.(); await f.close(); }
});

test("千问创建未变更身份或回复跨到其他任务时不接受结果", async () => {
  const f = await fixture();
  try {
    f.client.createSession = async () => f.active();
    await assert.rejects(f.call("new"), /身份未变化/);
    assert.equal(f.sent.length, 0);
    await f.call("switch", { sessionId: "old-chat" });
    f.client.complete = async () => ({ text: "其他任务结果", sessionId: "user-chat" });
    await assert.rejects(f.call("run", { task: "不能接受错误身份" }), /身份变化/);
  } finally { await f.close(); }
});

test("千问 relay 和 CLI 明确不提供本地任务管理，保留原 run 文字契约", async () => {
  for (const relay of [false, true]) {
    let localQueries = 0;
    const plugin = new QwenworkPlugin({ httpPort: 0, client: { connect: async () => undefined, close() {}, connected: () => true, send: async () => undefined, direct: async () => "实际回复", createSession: async () => undefined, queryHistory: async () => { localQueries++; return []; } } });
    await plugin.activate({ config: relay ? { relayTarget: "dsh" } : {}, dataDir: "", callPlugin: async () => ({ text: "中继回复", sessionId: "remote-chat" }), pluginStatus: () => "ready" });
    try {
      const context = { providerAid: "qwen.agentid.cn", callerAid: "peer.agentid.cn", path: "", signal: new AbortController().signal };
      for (const path of ["recent", "read", "switch", "new"]) {
        const ability = plugin.abilities.find(a => a.definition.path === `agent/task/${path}`)!; assert.ok(ability);
        await assert.rejects(ability.handler(path === "read" || path === "switch" ? { sessionId: "remote-chat" } : {}, context), relay ? /中继.*不支持/ : /CLI.*不支持|不支持.*任务管理/);
      }
      const run = plugin.abilities.find(a => a.definition.path === "agent/task/run")!;
      assert.equal(run.definition.contract_revision, "2");
      assert.deepEqual(await run.handler({ task: "独立任务" }, context), { text: relay ? "中继回复" : "实际回复" }); assert.equal(localQueries, 0);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("千问 CDP 空白页凭据绑定实际编辑器和页面点击，旧 URL 不冒充原生会话", async () => {
  const client = new QwenCdpClient() as QwenCdpClient & { blankTaskToken(): Promise<string | undefined> };
  let editor = { innerText: "" }; let blank = true; let click: (() => void) | undefined;
  const document = { querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector === ".new-task-model-selector" && blank ? {} : null, querySelectorAll: () => [], addEventListener: (_event: string, handler: () => void) => { click = handler; }, removeEventListener: () => undefined };
  const page = { document, location: { href: "file:///index.html?chat=old-chat" } };
  const context = { ...page, globalThis: {} };
  (client as any).evaluate = qwenTestPage(client, context);
  assert.equal(await client.currentSessionId(), undefined);
  const first = await client.blankTaskToken(); assert.ok(first); assert.equal(await client.blankTaskToken(), first);
  click!(); assert.notEqual(await client.blankTaskToken(), first);
  const beforeDraft = await client.blankTaskToken();
  editor.innerText = "用户草稿"; assert.equal(await client.blankTaskToken(), undefined); assert.equal(editor.innerText, "用户草稿");
  editor.innerText = ""; assert.notEqual(await client.blankTaskToken(), beforeDraft);
  editor = { innerText: "" }; const second = await client.blankTaskToken(); assert.notEqual(second, first);
  blank = false; assert.equal(await client.currentSessionId(), "old-chat"); assert.equal(await client.blankTaskToken(), undefined);
});

test("千问 Ability 提交保留草稿，空白页凭据失效时不插入文字", async () => {
  const client = new QwenCdpClient() as any;
  let cleaned = 0, inserted = 0;
  client.ensureVisible = client.waitForInputReady = async () => undefined;
  client.recoverDraft = async () => { cleaned++; };
  client.cdp = async () => { inserted++; };
  client.blankTaskToken = async () => "新凭据";
  await assert.rejects(client.complete("不得发送", 0, undefined, undefined, undefined, undefined, true, "旧凭据"), /空白.*失效/);
  client.currentSessionId = async () => "other-chat";
  await assert.rejects(client.complete("不得发送", 0, undefined, undefined, undefined, undefined, true, undefined, "old-chat"), /身份不一致/);
  assert.equal(cleaned, 0); assert.equal(inserted, 0);
});

test("千问等待发送按钮期间取消后不点击提交", async () => {
  const client = new QwenCdpClient() as any;
  const controller = new AbortController();
  let clicks = 0;
  client.ensureVisible = client.waitForInputReady = client.recoverDraft = async () => undefined;
  client.readTaskState = async () => ({ url: "file:///index.html?chat=old-chat", editor: 1, chatId: "old-chat", subChatId: "old-chat-sub" });
  client.cdp = async () => undefined;
  client.waitFor = async () => { controller.abort(new Error("等待发送期间取消")); };
  client.evaluate = async (expression: string) => {
    if (expression === "location.href") return "file:///index.html?chat=old-chat";
    if (expression.includes("JSON.stringify([...document.querySelectorAll")) return "[]";
    if (expression.includes(".click()")) { clicks++; throw new Error("不得点击"); }
    return true;
  };
  await assert.rejects(client.complete("不得提交", 0, controller.signal, undefined, undefined, undefined, true), /取消/);
  assert.equal(clicks, 0);
});

function cdpPage() {
  const client = new QwenCdpClient({ timeoutMs: 10 }) as any;
  let active = "old-chat", blank = true, sent = false;
  const listeners = new Set<() => void>();
  const editor = { innerText: "", focus() {} };
  const message = { innerText: "本轮原生回复", getAttribute: () => "reply-new" };
  const send = { getAttribute: () => null, click() { for (const listener of listeners) listener(); if (blank) active = "native-chat"; blank = false; sent = true; editor.innerText = ""; } };
  const document = {
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector === ".new-task-model-selector" ? blank && {} : selector.includes('aria-label="发送消息"') ? send : null,
    querySelectorAll: () => sent ? [message] : [],
    addEventListener: (_event: string, handler: () => void) => listeners.add(handler), removeEventListener: (_event: string, handler: () => void) => listeners.delete(handler),
  };
  const context = { document, window: {}, location: { href: "file:///index.html#windowId=main" }, globalThis: {}, URL, qwenTaskIdentity: () => blank ? undefined : active };
  client.evaluate = qwenTestPage(client, context);
  client.cdp = async (_method: string, params: { text: string }) => { editor.innerText = params.text; };
  client.readArtifacts = async () => [];
  return { client, send, native: () => { blank = false; }, blank: () => { blank = true; }, switch: () => { for (const listener of listeners) listener(); active = "other-chat"; blank = false; } };
}

test("千问临时任务提交后绑定原生 ID，等待回复时切页不转发其他任务正文", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = cdpPage();
  const token = await page.client.blankTaskToken();
  const forwarded: string[] = [];
  const running = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, async (text: string) => { forwarded.push(text); }, true, token);
  const observed = running.then(() => undefined, (error: Error) => error);
  await new Promise<void>(resolve => setImmediate(resolve));
  page.switch();
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  const error = await observed;
  assert.ok(error); assert.match(error.message, /会话.*切换|身份.*变化|原生任务上下文缺失/);
  assert.deepEqual(forwarded, []);
});

test("千问临时任务返回实际分配的原生 ID，首轮身份不明不返回成功", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const uncertain of [false, true]) {
    const page = cdpPage();
    const token = await page.client.blankTaskToken();
    if (uncertain) page.client.queryHistory = async () => ({});
    const running = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token);
    const observed = running.then((value: unknown) => ({ value }), (error: Error) => ({ error }));
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    const result = await observed;
    if (uncertain) { assert.ok("error" in result); assert.match(result.error.message, /原生|身份/); }
    else assert.deepEqual(result, { value: { text: "本轮原生回复", sessionId: "native-chat" } });
  }
});

test("千问首轮原生 ID 绑定前页面切换，不接受另一新任务作为本轮结果", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = cdpPage();
  const token = await page.client.blankTaskToken();
  const click = page.send.click;
  page.send.click = () => { click(); queueMicrotask(page.switch); };
  const observed = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token).then(() => undefined, (error: Error) => error);
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  const error = await observed;
  assert.ok(error); assert.match(error.message, /绑定.*失效|身份.*确认|会话.*切换/);
});

test("千问原生续聊实际提交复查拒绝旧 URL 下的新任务空白页", async () => {
  const page = cdpPage(); page.native();
  let clicks = 0;
  const click = page.send.click;
  page.send.click = () => { clicks++; click(); };
  const waitFor = page.client.waitFor.bind(page.client);
  page.client.waitFor = async (expression: string, message: string) => {
    await waitFor(expression, message);
    page.blank();
  };
  await assert.rejects(page.client.complete("继续原生任务", 0, undefined, undefined, undefined, undefined, true, undefined, "old-chat"), /未发送|空白|身份/);
  assert.equal(clicks, 0);
});

test("千问原生续聊等待回复时进入旧 URL 空白页，不接收其他页面结果", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = cdpPage(); page.native();
  const observed = page.client.complete("继续原生任务", 30_000, undefined, undefined, undefined, undefined, true, undefined, "old-chat").then(() => undefined, (error: Error) => error);
  await new Promise<void>(resolve => setImmediate(resolve));
  page.blank();
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  const error = await observed;
  assert.ok(error); assert.match(error.message, /会话.*切换|身份.*变化|原生任务上下文缺失/);
});

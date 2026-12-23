import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QwenCdpClient, inputSelector } from "../src-ts/plugins/qwenwork/cdp-client";

class HangingQwenSocket {
  readyState = 1;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  sent: string[] = [];
  closeCalls = 0;
  send(raw: string): void { this.sent.push(raw); }
  close(): void { this.closeCalls++; this.readyState = 3; this.onclose?.(); }
}

test("千问 CDP 求值超时丢弃旧连接，下一次请求不会复用失效 WebSocket", async () => {
  const client = new QwenCdpClient({ timeoutMs: 10 }) as any;
  const socket = new HangingQwenSocket();
  client.socket = socket;
  await assert.rejects(client.cdp("Runtime.evaluate", { expression: "true" }), /CDP Runtime.evaluate 超时/);
  assert.equal(client.socket, undefined);
  assert.equal(socket.closeCalls, 1);
  await assert.rejects(client.cdp("Runtime.evaluate", { expression: "true" }), /CDP 尚未连接/);
});

test("千问问题卡可用唯一隐藏原生编辑器核验任务，普通隐藏编辑器仍拒绝", async () => {
  const page = nativeTaskPage();
  const hiddenEditor = { ...page.editor, getClientRects: () => [] };
  let questions: unknown[] = [{ getClientRects: () => [1], closest: () => null }];
  page.document.querySelectorAll = (selector: string) => selector.includes("session-question") ? questions : selector.includes("contenteditable") ? [hiddenEditor] : [];
  const state = await page.client.readTaskState();
  assert.equal(state.chatId, "native-chat");
  assert.equal(state.subChatId, "native-sub");
  questions = [];
  await assert.rejects(page.client.readTaskState(), /可见编辑器不唯一/);
  questions = [{ getClientRects: () => [1], closest: () => null }, { getClientRects: () => [1], closest: () => null }];
  await assert.rejects(page.client.readTaskState(), /可见编辑器不唯一/);
});

function questionPage() {
  const page = nativeTaskPage(), queryAll = page.document.querySelectorAll;
  let active = true, submitted = 0, selected = -1, value = "";
  const question = { question: "文档里红色部分你想怎么处理？", options: [{ label: "保留批注", description: "红色显示" }, { label: "只保留正文", description: "黑色显示" }], allowCustomInput: true };
  const source = { requestId: "native-question-one", questions: [question] };
  const native = { memoizedProps: { question }, return: { memoizedProps: { item: source }, return: { memoizedProps: { parentChatId: "native-chat", subChatId: "native-sub" }, return: null } } };
  const submit = { innerText: "提交", get disabled() { return selected < 0 && !value.trim(); }, getAttribute: () => null, click() { submitted++; active = false; page.setReplyParts(["提问前正文\n后续完成"]); } };
  const buttons = question.options.map((option, index) => ({ __reactFiberQuestion: native, disabled: false,
    querySelector: (selector: string) => ({ innerText: selector.includes("option-label") ? option.label : option.description }),
    getAttribute: (name: string) => name === "aria-pressed" ? String(selected === index) : null,
    click() { selected = index; submit.click(); },
  }));
  class CustomInput {
    __reactFiberQuestion = native;
    get value() { return value; }
    set value(text: string) { value = text; }
    getAttribute() { return "其他（请填写）"; }
    focus() {}
    dispatchEvent() { selected = -1; }
  }
  const custom = new CustomInput();
  const card = { isConnected: true, getClientRects: () => active ? [1] : [], closest: (selector: string) => selector.includes("dock-panel") ? { querySelector: () => ({ innerText: "红色批注处理" }) } : null,
    querySelector: (selector: string) => selector.includes("question-title") ? { innerText: question.question } : selector.includes("question-custom") ? custom : null,
    querySelectorAll: (selector: string) => selector.includes("question-option") ? buttons : selector.includes("question-actions") ? [submit] : [],
  };
  page.document.querySelectorAll = (selector: string): any => selector === '[data-slot="session-question"]' ? [card] : queryAll(selector);
  page.editor.getClientRects = () => active ? [] : [1];
  Object.assign(page.context, { requestAnimationFrame: (work: () => void) => work(), Event: class {} });
  const originalTrpc = page.client.trpc;
  page.client.trpc = async (path: string, type: string, input: any) => path === "agent.getAllStreamingStates"
    ? { result: { data: { json: [{ parentChatId: "native-chat", subChatId: "native-sub", isStreaming: true }] } } }
    : originalTrpc(path, type, input);
  page.client.restoreVisible = async () => {};
  page.send.click(); page.setReplyParts(["提问前正文"]);
  return { ...page, question, native, custom, buttons, submit, get submitted() { return submitted; }, get selected() { return selected; } };
}

test("千问从原问题卡及其会话上下文读取选择和自由输入，不依赖流式接口字段", async () => {
  const page = questionPage();
  const session = await page.client.readTaskState();
  page.client.trpc = async () => { throw new Error("本用例不允许查询流式状态"); };
  const interaction = await page.client.readPendingInteraction(session);
  assert.ok(interaction, "原生问题卡没有回传");
  assert.equal(interaction.options.at(-1).input, true);
  assert.equal(page.submitted, 0);
});

test("千问同名不同说明选项仍按用户选择提交原卡片", async () => {
  const page = questionPage();
  page.question.options[1]!.label = page.question.options[0]!.label;
  const session = await page.client.readTaskState();
  const interaction = await page.client.readPendingInteraction(session);
  assert.deepEqual(interaction.options.slice(0, 2).map((option: any) => option.label), ["保留批注\n红色显示", "保留批注\n黑色显示"]);
  page.client.waitForReply = async () => ({ text: "原任务已完成" });
  await page.client.respondInteraction({ requestId: "original", responseId: "answer", interactionId: interaction.interactionId,
    revision: interaction.revision, sessionId: interaction.sessionId, optionId: interaction.options[1].optionId }, "native-chat");
  assert.equal(page.selected, 1);
  assert.equal(page.submitted, 1);
});

for (const input of [false, true]) test(`千问问题${input ? "自由输入" : "选择"}只提交原卡片一次并续跑同一任务`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = questionPage(), signal = new AbortController().signal;
  const session = await page.client.readTaskState();
  const messages: string[] = [];
  const first = page.client.waitForReply(session, new Set(), 30_000, signal, undefined, async (text: string) => { messages.push(text); }, "task-bound");
  await new Promise<void>(resolve => setImmediate(resolve)); t.mock.timers.tick(2000);
  const result = await first;
  assert.equal(result.text, "提问前正文");
  assert.equal(result.sessionId, "native-chat");
  assert.equal(result.interaction.prompt, "红色批注处理\n文档里红色部分你想怎么处理？");
  assert.deepEqual(result.interaction.options.map((option: any) => option.label), ["保留批注\n红色显示", "只保留正文\n黑色显示", "让用户可以输入"]);
  assert.equal(page.submitted, 0);
  assert.equal(page.client.pendingInteractionSessionId(), "native-chat");
  const option = result.interaction.options[input ? 2 : 1];
  const response = { requestId: "original-task", responseId: "answer-one", ...result.interaction, optionId: option.optionId, ...(input ? { input: "只把订正字标红" } : {}) };
  delete response.prompt; delete response.options;
  const resumed = page.client.respondInteraction(response, "native-chat", async (text: string) => { messages.push(text); }, signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 6; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.equal((await resumed).text, "\n后续完成");
  assert.equal(page.submitted, 1);
  assert.equal(page.selected, input ? -1 : 1);
  assert.equal(page.custom.value, input ? "只把订正字标红" : "");
  assert.deepEqual(messages, ["提问前正文", "\n后续完成"]);
  await assert.rejects(page.client.respondInteraction(response, "native-chat"), /不存在|已处理/);
  assert.equal(page.submitted, 1);
});

test("千问问题等待期间原生会话或问题来源变化后不提交回答", async () => {
  for (const change of ["session", "question", "scope", "draft"] as const) {
    const page = questionPage();
    const session = await page.client.readTaskState();
    const interaction = await page.client.readPendingInteraction(session);
    const response = { requestId: "original", responseId: "answer", interactionId: interaction.interactionId, revision: interaction.revision,
      sessionId: interaction.sessionId, optionId: interaction.options[0].optionId };
    if (change === "session") page.update("other-chat", "other-sub");
    else if (change === "question") page.native.return.memoizedProps.item = { requestId: "native-question-two", questions: [page.question] };
    else if (change === "scope") page.native.return.return.memoizedProps.subChatId = "other-sub";
    else page.custom.value = "用户正在编辑的回答";
    await assert.rejects(page.client.respondInteraction(response, "native-chat"), /变化|过期|身份|内容|编辑/);
    assert.equal(page.submitted, 0);
    assert.equal(page.selected, -1);
  }
});

function nativeTaskPage(modernEditor = false, appearance = "hero") {
  const client = new QwenCdpClient({ timeoutMs: 10 }) as any;
  let active: string | undefined = "native-chat", sub = "native-sub", sent = false;
  let onQuery: (() => void) | undefined;
  const listeners = new Set<() => void>();
  let composer: { querySelector(selector: string): object | null };
  const visible = { getClientRects: () => [1], closest: (selector?: string): object | null => selector?.split(",").some(value => value === '[data-slot="composer"]' || value === `[data-slot="composer"][data-appearance="${appearance}"]`) ? composer : null };
  const editor = { ...visible, innerText: "", focus() {}, __reactFiberTest: {} as any };
  const update = (id?: string, subId = "native-sub") => {
    active = id; sub = subId;
    editor.__reactFiberTest = { memoizedProps: id ? { chatId: id, subChatId: subId } : {}, return: null };
  };
  update(active);
  const message = { ...visible, innerText: "本轮原生回复", getAttribute: () => "reply-new" };
  const send = { disabled: false, getAttribute: () => null, click() {
    for (const listener of listeners) listener();
    if (!active) update("created-chat", "created-sub");
    sent = true; editor.innerText = "";
  } };
  composer = { querySelector: selector => selector.includes('aria-label="发送消息"') ? send : null };
  let globalSend: object = send;
  let editors = [editor], messages: any[] = [], rows: any[] = [], replyParts = [message];
  const editorMatches = (selector: string) => selector.split(",").map(value => value.trim()).includes(modernEditor
    ? '[data-voice-input-target="chat-input"][role="textbox"][contenteditable="true"]'
    : '.chat-input-editor-text[contenteditable="true"]');
  const document = {
    hidden: false,
    querySelector: (selector: string) => editorMatches(selector) ? editor : selector === ".new-task-model-selector" ? {} : selector.includes('aria-label="发送消息"') ? globalSend : null,
    querySelectorAll: (selector: string) => editorMatches(selector) ? editors : selector.includes("data-message-id") ? sent ? replyParts : messages : selector === "[data-chat-id]" ? rows : [],
    addEventListener: (_event: string, handler: () => void) => listeners.add(handler),
    removeEventListener: (_event: string, handler: () => void) => listeners.delete(handler),
  };
  const context = { document, window: {}, location: { href: "file:///index.html#windowId=main" }, globalThis: {} as Record<string, unknown>, URL, URLSearchParams, getComputedStyle: () => ({ visibility: "visible" }) };
  client.evaluate = async (expression: string) => runInNewContext(expression, context);
  const queries: Array<{ path: string; input: any }> = [];
  client.trpc = async (path: string, _type: string, input: any) => {
    queries.push({ path, input });
    let data: unknown;
    if (path === "auth.getLocalIdentityStatus") data = { state: "active", validUntil: Date.now() + 60_000, scope: { identityKey: "identity", identityVersion: 1, activationId: "activation" } };
    else if (path === "auth.checkLocalIdentityScope") data = { valid: true };
    else if (path === "chats.get") {
      data = { id: input.id, subChats: [{ id: sub, chatId: input.id }] };
      onQuery?.();
    } else throw new Error(`未预期的原生查询：${path}`);
    return { result: { type: "data", data: { json: data } } };
  };
  client.cdp = async (_method: string, params: { text: string }) => { editor.innerText = params.text; };
  client.readArtifacts = async () => [];
  return { client, editor, document, context, send, queries, update, listeners,
    setGlobalSend: (value: object) => { globalSend = value; },
    setEditors: (value: typeof editors) => { editors = value; }, setMessages: (value: any[]) => { messages = value; },
    setReplyParts: (texts: string[]) => { replyParts = texts.map(text => ({ ...message, innerText: text })); },
    setRows: (value: any[]) => { rows = value; },
    onQuery: (value: () => void) => { onQuery = value; } };
}

function collaborationCreatedTaskPage() {
  const page = nativeTaskPage(), client = page.client;
  const address = "file:///C:/Users/test/AppData/Local/Programs/QwenWorkCN/2.4.3-26120204/resources/app.asar/out/renderer/index.html#windowId=window-2&windowStorageId=fixture-window";
  const moduleUrl = new URL("./assets/http-feedback-adapter-2pnxPZkj.js", address).href;
  const execution = { providerAid: "qwen.agentid.cn", requestId: "本次原请求", chain: { version: 1 } };
  const bound: any[] = [], navigated: any[] = [], imported: string[] = [];
  let created = 0, validScope = true, onImport: (() => void) | undefined, onNavigate: (() => void) | undefined;
  let result: any = { status: "applied", chatId: "created-chat", subChatId: "created-sub" };
  let nativeNavigation: ((options: any) => Promise<any>) | undefined;
  let generating = false;
  const context = page.context as any;
  context.location.href = address;
  context.navigator = { userAgent: "Windows NT QwenWorkCN/2.4.3" };
  context.performance = { getEntriesByType: () => [{ name: moduleUrl }] };
  context.AbortController = AbortController;
  context.setTimeout = setTimeout; context.clearTimeout = clearTimeout;
  const querySelector = page.document.querySelector;
  page.document.querySelector = (selector: string): any => selector.includes("停止") && generating ? {} : querySelector(selector);
  async function navigateToChat(chatId: string, options: any) {
    navigated.push({ chatId, ...options });
    onNavigate?.();
    if (nativeNavigation) return nativeNavigation(options);
    if (result.status === "applied") page.update(result.chatId, result.subChatId);
    return result;
  }
  function getCurrentView() { return { type: "chat", ...page.editor.__reactFiberTest.memoizedProps }; }
  context.nativeImport = async (url: string) => { imported.push(url); onImport?.(); return { iR: navigateToChat, hE: getCurrentView }; };
  // VM 不加载 Windows 安装目录，模块加载作为 I/O 边界；其余导航表达式原样执行。
  client.evaluate = async (expression: string) => runInNewContext(expression.replace("import(moduleUrl.href)", "nativeImport(moduleUrl.href)"), context);
  client.socket = { readyState: 1 };
  client.collaborationHost = { bind: async (...args: any[]) => { bound.push(args); }, invalidate() {} };
  const trpc = client.trpc;
  client.trpc = async (path: string, type: string, input: any) => {
    let data: any;
    if (path === "projects.getOrCreateDefaultWorkspace") data = { id: "project" };
    else if (path === "chats.create") { created++; data = { id: "created-chat", subChats: [{ id: "created-sub", chatId: "created-chat" }] }; }
    else if (path === "auth.checkLocalIdentityScope") data = { valid: validScope };
    else if (path === "chats.get" && input.id === "created-chat") data = { id: "created-chat", subChats: [{ id: "created-sub", chatId: "created-chat" }] };
    else return trpc(path, type, input);
    page.queries.push({ path, input });
    return { result: { type: "data", data: { json: data } } };
  };
  return { ...page, context, execution, bound, navigated, imported, moduleUrl, get created() { return created; },
    setGenerating: (value: boolean) => { generating = value; }, setScopeValid: (value: boolean) => { validScope = value; },
    onImport: (value: () => void) => { onImport = value; }, onNavigate: (value: () => void) => { onNavigate = value; },
    setNavigation: (value: (options: any) => Promise<any>) => { nativeNavigation = value; },
    setResult: (value: any) => { result = value; } };
}

test("千问协作创建后侧栏零行也用当前窗口原生导航激活唯一任务", async () => {
  const page = collaborationCreatedTaskPage(), before = page.context.location.href;
  assert.deepEqual(page.document.querySelectorAll("[data-chat-id]"), []);
  assert.equal(await page.client.createCollaborationSession(page.execution), "created-chat");
  assert.equal(page.created, 1);
  assert.deepEqual(page.imported, [page.moduleUrl]);
  assert.equal(page.navigated.length, 1);
  assert.equal(page.navigated[0].chatId, "created-chat");
  assert.equal(page.navigated[0].subChatId, "created-sub");
  assert.equal(page.navigated[0].waitForPresentation, true);
  assert.equal(page.context.location.href, before);
  assert.equal(page.bound[0][0], "created-sub");
  assert.equal(page.bound[0][1], page.execution);
});

test("千问协作导航模块按已核验静态导入定位，不依赖 performance 资源历史", async () => {
  const page = collaborationCreatedTaskPage(), before = page.context.location.href;
  page.context.performance.getEntriesByType = () => [];
  assert.equal(await page.client.createCollaborationSession(page.execution), "created-chat");
  assert.equal(page.created, 1);
  assert.deepEqual(page.imported, [page.moduleUrl]);
  assert.equal(page.navigated.length, 1);
  assert.equal(page.context.location.href, before);
  assert.equal(page.bound[0][0], "created-sub");
  assert.equal(page.bound[0][1], page.execution);
});

test("千问协作创建前保留草稿和生成中任务，异步模块加载后重新核验空闲", async () => {
  for (const generating of [false, true]) {
    const page = collaborationCreatedTaskPage();
    if (generating) page.setGenerating(true); else page.editor.innerText = "用户草稿";
    await assert.rejects(page.client.createCollaborationSession(page.execution), /未发送内容|正在生成/);
    assert.equal(page.created, 0);
    const changed = collaborationCreatedTaskPage();
    changed.onImport(() => { if (generating) changed.setGenerating(true); else changed.editor.innerText = "稍后输入的草稿"; });
    await assert.rejects(changed.client.createCollaborationSession(changed.execution), /已创建（created-chat）.*未发送消息/);
    assert.equal(changed.created, 1);
    assert.equal(changed.navigated.length, 0);
    assert.equal(changed.bound.length, 0);
  }
});

test("千问协作原生导航拒绝或目标不符时保留原创建ID且不绑定", async () => {
  for (const result of [{ status: "not-applied", reason: "close-cancelled" }, { status: "applied", chatId: "wrong-chat", subChatId: "wrong-sub" }]) {
    const page = collaborationCreatedTaskPage(); page.setResult(result);
    await assert.rejects(page.client.createCollaborationSession(page.execution), /已创建（created-chat）.*未发送消息/);
    assert.equal(page.created, 1);
    assert.equal(page.bound.length, 0);
  }
});

test("千问协作模块导入及导航期间身份scope或CDP实例变化时不绑定", async () => {
  for (const change of [
    (page: ReturnType<typeof collaborationCreatedTaskPage>) => page.setScopeValid(false),
    (page: ReturnType<typeof collaborationCreatedTaskPage>) => { page.client.socket = { readyState: 1 }; },
  ]) {
    const importing = collaborationCreatedTaskPage(); importing.onImport(() => change(importing));
    await assert.rejects(importing.client.createCollaborationSession(importing.execution), /已创建（created-chat）.*未发送消息/);
    assert.equal(importing.created, 1);
    assert.equal(importing.navigated.length, 0);
    assert.equal(importing.bound.length, 0);
    const page = collaborationCreatedTaskPage(); page.onNavigate(() => change(page));
    await assert.rejects(page.client.createCollaborationSession(page.execution), /已创建（created-chat）.*未发送消息/);
    assert.equal(page.created, 1);
    assert.equal(page.navigated.length, 1);
    assert.equal(page.bound.length, 0);
  }
});

test("千问协作模块加载期间切换任务或窗口时不导航，未知构建和模块拒绝使用", async () => {
  const cases: Array<{ duringImport?: boolean; change(page: ReturnType<typeof collaborationCreatedTaskPage>): void }> = [
    { duringImport: true, change: page => page.update("other-chat", "other-sub") },
    { duringImport: true, change: page => { page.context.location.href += "&changed=1"; } },
    { change: page => { page.context.navigator.userAgent = "QwenWorkCN/2.4.4"; } },
    { change: page => {
      page.context.location.href = page.context.location.href.replace("/QwenWorkCN/", "/UnverifiedClient/");
      page.context.navigator.userAgent = "QwenWorkCN/2.4.3-26120204";
      page.context.performance.getEntriesByType = () => [{ name: new URL("./assets/http-feedback-adapter-2pnxPZkj.js", page.context.location.href).href }];
    } },
    { change: page => { page.context.nativeImport = async () => ({ iR: () => undefined }); } },
  ];
  for (const { change, duringImport } of cases) {
    const page = collaborationCreatedTaskPage();
    if (duringImport) page.onImport(() => change(page)); else change(page);
    await assert.rejects(page.client.createCollaborationSession(page.execution), /已创建（created-chat）.*未发送消息/);
    assert.equal(page.created, 1);
    assert.equal(page.navigated.length, 0);
    assert.equal(page.bound.length, 0);
  }
});

test("千问协作原生导航保护允许本次旧任务到目标任务，拒绝第三任务", async () => {
  const page = collaborationCreatedTaskPage();
  page.setNavigation(async options => {
    assert.equal(options.isCurrent(), true);
    page.update("created-chat", "created-sub");
    assert.equal(options.isCurrent(), true);
    page.update("unrelated-chat", "unrelated-sub");
    assert.equal(options.isCurrent(), false);
    return { status: "not-applied", reason: "source-unavailable" };
  });
  await assert.rejects(page.client.createCollaborationSession(page.execution), /已创建（created-chat）.*未发送消息/);
  assert.equal(page.created, 1);
  assert.equal(page.bound.length, 0);
});

test("千问协作取消和导航超时终止原等待，不创建第二次任务", async () => {
  for (const cancel of [true, false]) {
    const page = collaborationCreatedTaskPage(), controller = new AbortController();
    page.setNavigation(options => new Promise(resolve => {
      assert.equal(options.waitForPresentation, true);
      if (cancel) {
        options.signal.addEventListener("abort", () => resolve({ status: "not-applied", reason: "cancelled" }), { once: true });
        controller.abort(new Error("取消本轮"));
      } else setTimeout(() => resolve({ status: "not-applied", reason: "timeout" }), options.timeoutMs);
    }));
    await assert.rejects(page.client.createCollaborationSession(page.execution, controller.signal), /已创建（created-chat）.*未发送消息/);
    assert.equal(page.created, 1);
    assert.equal(page.navigated.length, 1);
    assert.equal(page.bound.length, 0);
  }
});

test("千问协作模块导入等待可取消或超时收束，完成后也不会导航", async () => {
  for (const cancel of [true, false]) {
    const page = collaborationCreatedTaskPage(), controller = new AbortController();
    let finishImport: (() => void) | undefined;
    page.context.nativeImport = () => new Promise<void>(resolve => {
      finishImport = resolve;
      if (cancel) controller.abort(new Error("取消模块导入"));
    });
    await assert.rejects(page.client.createCollaborationSession(page.execution, controller.signal), /已创建（created-chat）.*未发送消息/);
    finishImport?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(page.created, 1);
    assert.equal(page.navigated.length, 0);
    assert.equal(page.bound.length, 0);
    assert.equal(Object.keys(page.context.globalThis).some(key => key.startsWith("__agentBridgeQwenNavigation_")), false);
  }
});

function collaborationSubmitPage() {
  const page = nativeTaskPage(true), execution = { providerAid: "qwen.agentid.cn", requestId: "协作发送原请求", chain: { version: 1 } };
  const bound: any[] = [];
  let value: unknown = "", inserts = 0, clicks = 0;
  const controller = { getValue: () => value, getParts: () => [], setValue: (next: string) => { value = next; }, clear() { value = ""; page.editor.innerText = ""; } };
  const editorRef = { current: controller };
  const inputFiber = { memoizedProps: { ref: editorRef }, ref: editorRef, return: { memoizedProps: { chatId: "native-chat", subChatId: "native-sub", editorRef }, return: null } };
  page.editor.__reactFiberTest = { memoizedProps: {}, return: inputFiber };
  page.client.socket = { readyState: 1 };
  page.client.collaborationHost = { bind: async (...args: any[]) => { bound.push(args); }, invalidate() {} };
  page.client.cdp = async (_method: string, params: { text: string }) => { inserts++; value = params.text; page.editor.innerText = params.text; };
  const click = page.send.click;
  page.send.click = () => { clicks++; value = ""; click(); };
  const complete = (text: string, signal?: AbortSignal) => page.client.complete(text, 30_000, signal, undefined, undefined, undefined, true, undefined, "native-chat", execution)
    .then((response: any) => ({ response }), (error: Error) => ({ error }));
  return { ...page, execution, bound, controller, editorRef, inputFiber, complete, setValue: (next: unknown) => { value = next; },
    get inserts() { return inserts; }, get clicks() { return clicks; } };
}

test("千问协作富文本列表按官方提交值逐字核验，DOM展示差异不阻断发送", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const lostReceipt of [false, true]) {
    const page = collaborationSubmitPage(), text = "任务说明\n\n5. 保留列表标记和空白";
    let connects = 0;
    const insert = page.client.cdp;
    page.client.cdp = async (method: string, params: { text: string }) => {
      await insert(method, params);
      page.editor.innerText = "任务说明\n\n\n保留列表标记和空白";
      if (lostReceipt) throw new Error("CDP Input.insertText 超时");
    };
    page.client.connect = async () => { connects++; page.client.socket = { readyState: 1 }; };
    const pending = page.complete(text);
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    const actual = await pending;
    assert.equal(actual.error, undefined);
    assert.equal(actual.response.text, "本轮原生回复");
    assert.equal(page.inserts, 1);
    assert.equal(page.clicks, 1);
    assert.equal(connects, Number(lostReceipt));
    assert.equal(page.bound[0][1], page.execution);
    assert.equal(page.bound[0][1].requestId, "协作发送原请求");
  }
});

test("千问协作官方提交值的正文或空白变化均不发送，不能由DOM相同替代", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const changed of ["任务正文不同", " 任务正文", "任务正文 ", "任务\n正文", 1]) {
    const page = collaborationSubmitPage();
    const insert = page.client.cdp;
    page.client.cdp = async (method: string, params: { text: string }) => { await insert(method, params); page.setValue(changed); };
    const pending = page.complete("任务正文");
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    assert.ok((await pending).error);
    assert.equal(page.clicks, 0);
    assert.equal(page.inserts, 1);
  }
});

for (const changed of ["5. 任务正文", "任务正文 "]) {
  test(`千问协作发送失败保留${changed.endsWith(" ") ? "空白" : "正文"}不同而DOM相同的原生草稿`, async () => {
    const page = collaborationSubmitPage(), text = "任务正文";
    const dataDir = await mkdtemp(join(tmpdir(), "qwen-collaboration-draft-"));
    page.client.options.dataDir = dataDir;
    (page.document as any).URL = page.context.location.href;
    let clears = 0;
    const clear = page.controller.clear, insert = page.client.cdp;
    page.controller.clear = () => { clears++; clear(); };
    page.client.cdp = async (method: string, params: { text: string }) => { await insert(method, params); page.setValue(changed); };
    try {
      assert.match((await page.complete(text)).error?.message ?? "", /输入校验失败/);
      assert.equal(page.inserts, 1);
      assert.equal(page.clicks, 0);
      assert.equal(page.controller.getValue(), changed);
      assert.equal(page.editor.innerText, text);
      assert.equal(clears, 0);
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  });
}

test("千问普通任务发送失败仍清理本次插入的原生草稿", async () => {
  const page = collaborationSubmitPage();
  const dataDir = await mkdtemp(join(tmpdir(), "qwen-normal-draft-"));
  page.client.options.dataDir = dataDir;
  (page.document as any).URL = page.context.location.href;
  let clears = 0;
  const clear = page.controller.clear;
  page.controller.clear = () => { clears++; clear(); };
  page.client.waitFor = async () => { throw new Error("千问发送按钮不可用"); };
  try {
    await assert.rejects(page.client.complete("任务正文", 30_000, undefined, undefined, undefined, undefined, true, undefined, "native-chat"), /发送按钮不可用/);
    assert.equal(page.inserts, 1);
    assert.equal(page.clicks, 0);
    assert.equal(clears, 1);
    assert.equal(page.controller.getValue(), "");
    assert.equal(page.editor.innerText, "");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("千问协作官方controller缺失或关联歧义时不回退DOM发送", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const change of [
    (page: ReturnType<typeof collaborationSubmitPage>) => { delete (page.controller as any).getValue; },
    (page: ReturnType<typeof collaborationSubmitPage>) => { page.inputFiber.return.memoizedProps.editorRef = { current: { ...page.controller } }; },
    (page: ReturnType<typeof collaborationSubmitPage>) => { delete (page.inputFiber.return.memoizedProps as any).editorRef; },
    (page: ReturnType<typeof collaborationSubmitPage>) => { (page.inputFiber.return as any).return = { memoizedProps: { editorRef: { current: {} } }, return: null }; },
  ]) {
    const page = collaborationSubmitPage(); change(page);
    const pending = page.complete("任务正文");
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    assert.ok((await pending).error);
    assert.equal(page.clicks, 0);
  }
});

test("千问协作原生仍有草稿而DOM为空时保留草稿，不插入或发送", async () => {
  const page = collaborationSubmitPage();
  page.setValue("5. 用户未发送的列表");
  assert.ok((await page.complete("任务正文")).error);
  assert.equal(page.controller.getValue(), "5. 用户未发送的列表");
  assert.equal(page.inserts, 0);
  assert.equal(page.clicks, 0);
});

test("千问协作getValue读取期间controller关联失效时不发送", async () => {
  const page = collaborationSubmitPage(), read = page.controller.getValue;
  page.controller.getValue = () => {
    const value = read();
    if (value) page.inputFiber.return.memoizedProps.editorRef = { current: { ...page.controller } };
    return value;
  };
  assert.ok((await page.complete("任务正文")).error);
  assert.equal(page.clicks, 0);
});

test("千问协作输入回执丢失后原生值改变时不重放输入或发送", async () => {
  const page = collaborationSubmitPage(), insert = page.client.cdp;
  page.client.cdp = async (method: string, params: { text: string }) => { await insert(method, params); throw new Error("CDP Input.insertText 超时"); };
  page.client.connect = async () => { page.setValue("任务正文 "); page.client.socket = { readyState: 1 }; };
  assert.match((await page.complete("任务正文")).error?.message ?? "", /草稿内容未确认/);
  assert.equal(page.inserts, 1);
  assert.equal(page.clicks, 0);
  assert.equal(page.bound[0][1], page.execution);
});

test("千问协作读取官方值时任务变化、连接变化或取消均不发送", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const change of [
    (page: ReturnType<typeof collaborationSubmitPage>, _signal: AbortController) => page.update("other-chat", "other-sub"),
    (page: ReturnType<typeof collaborationSubmitPage>, _signal: AbortController) => { page.client.socket = { readyState: 1 }; },
    (_page: ReturnType<typeof collaborationSubmitPage>, signal: AbortController) => signal.abort(new Error("取消协作提交")),
  ]) {
    const page = collaborationSubmitPage(), signal = new AbortController();
    const insert = page.client.cdp;
    page.client.cdp = async (method: string, params: { text: string }) => { await insert(method, params); change(page, signal); };
    const pending = page.complete("任务正文", signal.signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    assert.ok((await pending).error);
    assert.equal(page.clicks, 0);
    assert.equal(page.inserts, 1);
  }
});

test("千问协作点击回执未知不重发，保留原执行引用", async () => {
  const page = collaborationSubmitPage(), evaluate = page.client.evaluate;
  page.client.evaluate = async (expression: string) => {
    const result = await evaluate(expression);
    if (expression.includes("?.click()")) throw new Error("发送点击回执丢失");
    return result;
  };
  assert.match((await page.complete("任务正文")).error?.message ?? "", /回执丢失/);
  assert.equal(page.inserts, 1);
  assert.equal(page.clicks, 1);
  assert.equal(page.bound[0][1], page.execution);
});

test("千问普通多行输入按官方提交值核验，回执丢失也不重复插入", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const lostReceipt of [false, true]) {
    const page = collaborationSubmitPage(), text = "任务说明\n\n5. 保留列表和空白";
    const insert = page.client.cdp;
    page.client.cdp = async (method: string, params: { text: string }) => {
      await insert(method, params);
      page.editor.innerText = "任务说明\n\n\n保留列表和空白";
      if (lostReceipt) throw new Error("CDP Input.insertText 超时");
    };
    page.client.connect = async () => {};
    const pending = page.client.complete(text, 30_000, undefined, undefined, undefined, undefined, true)
      .then((response: any) => ({ response }), (error: Error) => ({ error }));
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 10; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    const actual = await pending;
    assert.equal(actual.error, undefined);
    assert.equal(actual.response.text, "本轮原生回复");
    assert.equal(page.inserts, 1);
    assert.equal(page.clicks, 1);
  }
});

test("千问普通多行发送失败只清理本次官方值对应的草稿", async () => {
  for (const changed of [false, true]) {
    const page = collaborationSubmitPage(), text = "任务正文\n\n5. 保留列表";
    const dataDir = await mkdtemp(join(tmpdir(), "qwen-multiline-draft-"));
    page.client.options.dataDir = dataDir;
    (page.document as any).URL = page.context.location.href;
    const insert = page.client.cdp;
    page.client.cdp = async (method: string, params: { text: string }) => {
      await insert(method, params);
      page.editor.innerText = "任务正文\n\n\n保留列表";
    };
    page.client.waitFor = async () => { if (changed) page.setValue("用户修改后的新草稿"); throw new Error("发送按钮不可用"); };
    try {
      await assert.rejects(page.client.complete(text, 30_000, undefined, undefined, undefined, undefined, true), /发送按钮不可用/);
      assert.equal(page.clicks, 0);
      assert.equal(page.controller.getValue(), changed ? "用户修改后的新草稿" : "");
      assert.equal(page.editor.innerText, changed ? "任务正文\n\n\n保留列表" : "");
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  }
});

test("千问普通任务保留原DOM核验，不采用协作controller提交值", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = collaborationSubmitPage();
  page.controller.getValue = () => "普通任务不使用此值";
  const pending = page.client.complete("普通任务", 30_000, undefined, undefined, undefined, undefined, true);
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.equal((await pending).text, "本轮原生回复");
  assert.equal(page.inserts, 1);
  assert.equal(page.clicks, 1);
});

test("千问只点击当前可见编辑器所在编辑区的发送按钮", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage();
  let staleClicks = 0, currentClicks = 0;
  page.setGlobalSend({ disabled: false, getAttribute: () => null, click() { staleClicks++; } });
  const click = page.send.click;
  page.send.click = () => { currentClicks++; click(); };
  const pending = page.client.complete("只发送到当前编辑区", 30_000, undefined, undefined, undefined, undefined, true)
    .then((value: unknown) => ({ value }), (error: Error) => ({ error }));
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await pending, { value: { text: "本轮原生回复", sessionId: "native-chat" } });
  assert.equal(staleClicks, 0);
  assert.equal(currentClicks, 1);
});

test("千问续聊的 compact 编辑区也能发送，不受首页 hero 定位限制", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage(true, "compact");
  const pending = page.client.complete("继续当前任务", 30_000, undefined, undefined, undefined, undefined, true)
    .then((value: unknown) => ({ value }), (error: Error) => ({ error: error.message }));
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 10; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await pending, { value: { text: "本轮原生回复", sessionId: "native-chat" } });
});

test("千问当前任务读取唯一可见编辑器的原生身份，忽略 URL 与外观类名", async () => {
  const page = nativeTaskPage();
  assert.equal(await page.client.currentSessionId(), "native-chat");
  assert.equal(page.queries.find(query => query.path === "chats.get")?.input.id, "native-chat");
  assert.deepEqual(page.queries.find(query => query.path === "chats.get")?.input.expectedScope, { identityKey: "identity", identityVersion: 1, activationId: "activation" });
  assert.ok(page.queries.some(query => query.path === "auth.checkLocalIdentityScope"));
});

test("千问完整发送流程合并同一消息的正文片段，不返回最后一小段", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage();
  page.setReplyParts(["第一段\n\n", "第二段", "完整结束。"]);
  const pending = page.client.complete("验证多段回复", 30_000, undefined, undefined, undefined, undefined, true);
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.equal((await pending).text, "第一段\n\n第二段完整结束。");
});

test("千问输入成功但回执超时后只读核对，再点击一次发送", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage();
  let inserts = 0, connects = 0, clicks = 0;
  const click = page.send.click;
  page.send.click = () => { clicks++; click(); };
  page.client.cdp = async (_method: string, params: { text: string }) => {
    inserts++;
    page.editor.innerText = params.text;
    throw new Error("CDP Input.insertText 超时");
  };
  page.client.connect = async () => { connects++; };
  const pending = page.client.complete("输入已生效", 30_000, undefined, undefined, undefined, undefined, true);
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.equal((await pending).text, "本轮原生回复");
  assert.equal(inserts, 1);
  assert.equal(connects, 1);
  assert.equal(clicks, 1);
});

test("千问输入回执丢失后草稿不符或任务切换时不点击发送", async () => {
  for (const change of [
    (page: ReturnType<typeof nativeTaskPage>) => { page.editor.innerText = "部分文字"; },
    (page: ReturnType<typeof nativeTaskPage>) => { page.update("other-chat", "other-sub"); },
  ]) {
    const page = nativeTaskPage();
    let clicks = 0;
    page.send.click = () => { clicks++; };
    page.client.cdp = async (_method: string, params: { text: string }) => {
      page.editor.innerText = params.text;
      throw new Error("CDP Input.insertText 超时");
    };
    page.client.connect = async () => { change(page); };
    await assert.rejects(page.client.complete("不得误发", 1000, undefined, undefined, undefined, undefined, true), /回执丢失/);
    assert.equal(clicks, 0);
  }
});

test("千问原生共享模式可从空白页提交首轮并返回真实任务及回复", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage(true);
  page.update(undefined);
  page.context.globalThis.__localIdentityStartup = { version: 2, mode: "shared" };
  const result = page.client.complete("共享模式首轮", 30_000, undefined, undefined, undefined, undefined, true)
    .then((value: unknown) => ({ value }), (error: Error) => ({ error }));
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await result, { value: { text: "本轮原生回复", sessionId: "created-chat" } });
  assert.ok(page.queries.some(query => query.path === "chats.get"));
  assert.ok(page.queries.every(query => !query.path.startsWith("auth.") && !Object.hasOwn(query.input, "expectedScope")));
});

for (const before of ["#windowId=main&windowStorageId=main", "?windowId=main&windowStorageId=main"]) {
  test(`千问首轮兼容窗口参数${before.startsWith("#") ? "从 hash 迁移到 query" : "保持 query"}后绑定新增 chat，仍只发送一次`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const page = nativeTaskPage(true); page.update(undefined);
    page.context.location.href = `file:///index.html${before}`;
    const token = await page.client.blankTaskToken();
    const query = page.document.querySelectorAll;
    page.document.querySelectorAll = selector => selector.includes('[data-role="user"] [data-slot="session-user-text"]')
      ? [{ innerText: "首次发送" }] as any : query(selector);
    const click = page.send.click; let clicks = 0;
    page.send.click = () => { clicks++; click(); page.context.location.href = "file:///index.html?windowId=main&windowStorageId=main&chat=created-chat"; };
    const pending = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token)
      .then((value: unknown) => ({ value }), (error: Error) => ({ error }));
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 6; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    assert.deepEqual(await pending, { value: { text: "本轮原生回复", sessionId: "created-chat" } });
    assert.equal(clicks, 1);
    assert.ok(page.queries.some(query => query.path === "chats.get" && query.input.id === "created-chat"));
  });
}

for (const scenario of ["原文延迟挂载", "原生身份延迟挂载", "原文不符", "核对时切换任务"] as const) {
  test(`千问首轮地址迁移后${scenario}仍核对原生归属且不重发`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const page = nativeTaskPage(true); page.update(undefined); page.client.options.timeoutMs = 1000;
    page.context.location.href = "file:///index.html#windowId=main&windowStorageId=main";
    const token = await page.client.blankTaskToken();
    const query = page.document.querySelectorAll;
    let rendered = scenario !== "原文延迟挂载", clicks = 0;
    page.document.querySelectorAll = selector => selector.includes('[data-role="user"] [data-slot="session-user-text"]')
      ? (rendered ? [{ innerText: scenario === "原文不符" ? "其它原文" : "首次发送" }] : []) as any : query(selector);
    const click = page.send.click;
    page.send.click = () => { clicks++; click(); page.context.location.href = "file:///index.html?windowId=main&windowStorageId=main&chat=created-chat"; if (scenario === "原生身份延迟挂载") page.update(undefined); };
    if (scenario === "核对时切换任务") page.onQuery(() => page.update("other-chat", "other-sub"));
    let settled = false;
    const pending = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token)
      .then((value: unknown) => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }))
      .finally(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    if (scenario === "原文延迟挂载" || scenario === "原生身份延迟挂载") {
      assert.equal(settled, false);
      assert.equal(page.queries.some(query => query.path === "chats.get"), false);
      rendered = true;
      if (scenario === "原生身份延迟挂载") page.update("created-chat", "created-sub");
    }
    t.mock.timers.tick(100); await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 6; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    const actual = await pending;
    if (scenario === "原文延迟挂载" || scenario === "原生身份延迟挂载") assert.deepEqual(actual.value, { text: "本轮原生回复", sessionId: "created-chat" });
    else assert.match(actual.error?.message ?? "", /QWEN_SESSION_BIND_FAILED.*已点击发送/);
    assert.equal(clicks, 1);
  });
}

for (const [scenario, after] of [
  ["任务参数不符", "file:///index.html?windowId=main&windowStorageId=main&chat=other-chat"],
  ["页面路径变化", "file:///other.html?windowId=main&windowStorageId=main&chat=created-chat"],
  ["窗口变化", "file:///index.html?windowId=other&windowStorageId=main&chat=created-chat"],
  ["窗口存储变化", "file:///index.html?windowId=main&windowStorageId=other&chat=created-chat"],
  ["额外参数", "file:///index.html?windowId=main&windowStorageId=main&chat=created-chat&view=other"],
  ["残留 hash", "file:///index.html?windowId=main&windowStorageId=main&chat=created-chat#other"],
] as const) {
  test(`千问首轮地址兼容仍拒绝${scenario}，提交后不重发`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const page = nativeTaskPage(true); page.update(undefined);
    page.context.location.href = "file:///index.html#windowId=main&windowStorageId=main";
    const token = await page.client.blankTaskToken();
    const query = page.document.querySelectorAll;
    page.document.querySelectorAll = selector => selector.includes('[data-role="user"] [data-slot="session-user-text"]')
      ? [{ innerText: "首次发送" }] as any : query(selector);
    const click = page.send.click; let clicks = 0;
    page.send.click = () => { clicks++; click(); page.context.location.href = after; };
    await assert.rejects(page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token), /QWEN_SESSION_BIND_FAILED.*页面地址已变化/);
    assert.equal(clicks, 1);
  });
}

test("千问共享模式仍拒绝编辑器与原生任务子会话关联不符", async () => {
  const page = nativeTaskPage();
  page.context.globalThis.__localIdentityStartup = { version: 2, mode: "shared" };
  const trpc = page.client.trpc;
  page.client.trpc = async (path: string, type: string, input: any) => path === "chats.get"
    ? { result: { type: "data", data: { json: { id: input.id, subChats: [{ id: "native-sub", chatId: "其他任务" }] } } } }
    : trpc(path, type, input);
  let inserted = 0;
  page.client.cdp = async () => { inserted++; };
  await assert.rejects(page.client.complete("不得发送", 0, undefined, undefined, undefined, undefined, true), /关联不符/);
  assert.equal(inserted, 0);
});

test("千问共享空白页绑定后切换隔离模式时不插入文字或提交", async () => {
  const page = nativeTaskPage();
  page.update(undefined);
  page.context.globalThis.__localIdentityStartup = { version: 2, mode: "shared" };
  assert.equal(await page.client.currentSessionId(), undefined);
  const token = await page.client.blankTaskToken();
  page.context.globalThis.__localIdentityStartup = { version: 2, mode: "identity" };
  let inserted = 0;
  page.client.cdp = async () => { inserted++; };
  await assert.rejects(page.client.complete("不得发送", 0, undefined, undefined, undefined, undefined, true, token), /启动模式已变化/);
  assert.equal(inserted, 0);
});

test("千问新版输入框移除旧类名后仍按原生任务身份准备会话", async () => {
  const page = nativeTaskPage(true);
  await page.client.waitForInputReady();
  assert.equal(await page.client.currentSessionId(), "native-chat");
  assert.equal(page.queries.find(query => query.path === "chats.get")?.input.id, "native-chat");
  page.setEditors([page.editor, { ...page.editor }]);
  await assert.rejects(page.client.currentSessionId(), /编辑器|唯一/);
});

test("千问新版首页预分配标识不当成旧任务，仍检查当前身份", async () => {
  const page = nativeTaskPage(true);
  const query = page.editor.closest;
  page.editor.closest = (selector?: string) => selector === '[data-slot="composer"][data-appearance="hero"]' ? {} : query();
  page.editor.__reactFiberTest.return = { memoizedProps: { homepage: true, artifactNewTask: true }, return: null };
  assert.equal(await page.client.currentSessionId(), undefined);
  assert.equal(page.queries.some(query => query.path === "chats.get"), false);
  assert.ok(page.queries.some(query => query.path === "auth.checkLocalIdentityScope"));
  assert.ok(await page.client.blankTaskToken());
});

test("千问首页标记不足或已有消息时不跳过旧任务身份检查", async () => {
  for (const flags of [{ homepage: true }, { artifactNewTask: true }, { homepage: true, artifactNewTask: true }]) {
    const page = nativeTaskPage(true);
    page.editor.closest = (selector?: string) => selector === '[data-slot="composer"][data-appearance="hero"]' ? {} : null;
    page.editor.__reactFiberTest.return = { memoizedProps: flags, return: null };
    if (flags.homepage && flags.artifactNewTask) page.setMessages([{}]);
    page.client.queryHistory = async () => { throw new Error("IDENTITY_OWNER_MISMATCH"); };
    await assert.rejects(page.client.currentSessionId(), /IDENTITY_OWNER_MISMATCH/);
  }
});

const layoutSamples = JSON.parse(readFileSync(join(process.cwd(), "tests-ts/fixtures/desktop-layouts.json"), "utf8")) as {
  samples: Array<{ agent: string; desktopVersion?: string; userAgent?: string; nativeHomeContext?: { homepage: boolean; artifactNewTask: boolean }; controls: Array<{ selector: string }> }>;
};
for (const sample of layoutSamples.samples.filter(sample => sample.agent === "qwenwork")) {
  test(`千问已保存布局回归：${sample.desktopVersion ?? sample.userAgent ?? "旧版类名"}`, async () => {
    const modern = sample.controls.some(control => control.selector.includes("data-voice-input-target"));
    const page = nativeTaskPage(modern);
    if (sample.nativeHomeContext) {
      page.editor.closest = selector => selector === '[data-slot="composer"][data-appearance="hero"]' ? {} : null;
      page.editor.__reactFiberTest.return = { memoizedProps: sample.nativeHomeContext, return: null };
    }
    await page.client.waitForInputReady();
    assert.equal(await page.client.currentSessionId(), sample.nativeHomeContext ? undefined : "native-chat");
  });
}

test("千问 inert 的旧编辑器不参与当前布局选择", async () => {
  const page = nativeTaskPage(true);
  page.setEditors([{ ...page.editor, closest: selector => selector === "[inert]" ? {} : null }, page.editor]);
  assert.equal(await page.client.currentSessionId(), "native-chat");
});

test("千问任务上下文必须与原生子会话匹配，查询期间切换时拒绝身份", async () => {
  const page = nativeTaskPage();
  page.onQuery(() => page.update("other-chat", "other-sub"));
  await assert.rejects(page.client.currentSessionId(), /身份|切换|上下文/);
});

test("千问深层 React 上下文仍能读取真机任务身份", async () => {
  const page = nativeTaskPage();
  let fiber = page.editor.__reactFiberTest;
  for (let depth = 0; depth < 138; depth++) fiber.return = fiber = { memoizedProps: {}, return: null };
  fiber.return = { memoizedProps: { chatId: "native-chat", subChatId: "native-sub" }, return: null };
  assert.equal(await page.client.currentSessionId(), "native-chat");
});

test("千问超过 React 上下文遍历上限时拒绝猜测任务身份", async () => {
  const page = nativeTaskPage();
  let fiber = page.editor.__reactFiberTest;
  for (let depth = 0; depth < 256; depth++) fiber = fiber.return = { memoizedProps: {}, return: null };
  await assert.rejects(page.client.currentSessionId(), /上下文存在歧义/);
});

test("千问新建任务等待期间可见编辑器短暂重叠时继续等待", async () => {
  const page = nativeTaskPage();
  let attempts = 0;
  page.client.options.timeoutMs = 1_000;
  page.client.evaluate = async () => {
    if (attempts++ === 0) throw new Error("千问页面 JS 异常：Error: 千问可见编辑器不唯一，不能确认任务身份");
    return true;
  };
  await page.client.waitFor("true", "未恢复唯一编辑器");
  assert.equal(attempts, 3);
});

test("千问原生子会话归属不符时不返回任务身份", async () => {
  const page = nativeTaskPage();
  page.client.queryHistory = async () => ({ id: "native-chat", subChats: [{ id: "native-sub", chatId: "other-chat" }] });
  await assert.rejects(page.client.currentSessionId(), /关联不符/);
});

test("千问隐藏的旧编辑器不参与当前任务读取或发送", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage();
  const hidden = { ...page.editor, innerText: "隐藏的旧草稿", getClientRects: () => [] };
  page.setEditors([hidden, page.editor]);
  const query = page.document.querySelector;
  page.document.querySelector = selector => selector === inputSelector ? hidden : query(selector);
  const result = page.client.complete("继续任务", 30_000, undefined, undefined, undefined, undefined, true, undefined, "native-chat").then((value: unknown) => ({ value }), (error: Error) => ({ error }));
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await result, { value: { text: "本轮原生回复", sessionId: "native-chat" } });
  assert.equal(hidden.innerText, "隐藏的旧草稿");
});

test("千问空白任务提交前校验固定身份上下文，失效时不插入文字", async () => {
  const page = nativeTaskPage(); page.update(undefined);
  const token = await page.client.blankTaskToken();
  const trpc = page.client.trpc;
  page.client.trpc = async (path: string, type: string, input: any) => path === "auth.checkLocalIdentityScope"
    ? { result: { type: "data", data: { json: { valid: false } } } } : trpc(path, type, input);
  let inserted = 0;
  page.client.cdp = async () => { inserted++; };
  await assert.rejects(page.client.complete("不得发送", 0, undefined, undefined, undefined, undefined, true, token), /身份/);
  assert.equal(inserted, 0);
});

test("千问任务上下文出现多个可见编辑器或冲突时拒绝使用", async () => {
  const page = nativeTaskPage();
  page.setEditors([page.editor, { ...page.editor }]);
  await assert.rejects(page.client.currentSessionId(), /编辑器|歧义|唯一/);
  page.setEditors([page.editor]);
  page.editor.__reactFiberTest.return = { memoizedProps: { chatId: "other-chat", subChatId: "other-sub" }, return: null };
  await assert.rejects(page.client.currentSessionId(), /歧义|上下文|冲突/);
});

test("千问零消息既有任务不能取得空白凭据，无原生任务时才允许空白", async () => {
  const page = nativeTaskPage();
  assert.equal(await page.client.blankTaskToken(), undefined);
  page.update(undefined);
  const token = await page.client.blankTaskToken();
  assert.ok(token);
  assert.equal(await page.client.blankTaskToken(), token);
  page.editor.innerText = "用户草稿";
  assert.equal(await page.client.blankTaskToken(), undefined);
  assert.equal(page.editor.innerText, "用户草稿");
});

test("千问有消息但无原生上下文时不接受 URL 任务身份", async () => {
  const page = nativeTaskPage(); page.update(undefined); page.setMessages([{}]);
  page.context.location.href = "file:///index.html?chat=stale-chat";
  await assert.rejects(page.client.currentSessionId(), /身份|上下文/);
  assert.equal(await page.client.blankTaskToken(), undefined);
});

test("千问精确任务入口缺失时拒绝切换，不改写 URL", async () => {
  const page = nativeTaskPage();
  const before = page.context.location.href;
  await assert.rejects(page.client.activateSession("other-chat"), /入口|切换/);
  assert.equal(page.context.location.href, before);
});

test("千问使用唯一原生任务行恢复会话，重复入口时不点击", async () => {
  const page = nativeTaskPage(); let clicks = 0;
  const button = { getClientRects: () => [1], closest: () => null, getAttribute: () => null, click() { clicks++; page.update("original-chat", "original-sub"); } };
  const row = { getClientRects: () => [1], closest: () => null, getAttribute: () => "original-chat", querySelectorAll: () => [button] };
  page.setRows([row]);
  await page.client.activateSession("original-chat");
  assert.equal(await page.client.currentSessionId(), "original-chat");
  assert.equal(clicks, 1);
  page.update("native-chat"); page.setRows([row, row]);
  await assert.rejects(page.client.activateSession("original-chat"), /入口.*不唯一/);
  assert.equal(clicks, 1);
  assert.equal(page.context.location.href, "file:///index.html#windowId=main");
});

test("千问附件上传改变焦点后在准确任务编辑器重新聚焦再插入", async () => {
  const page = nativeTaskPage(); let focused = false;
  page.editor.focus = () => { focused = true; };
  page.client.injectAttachments = async () => { focused = false; return []; };
  page.client.cdp = async () => { assert.equal(focused, true, "插入前必须重新聚焦已验证编辑器"); throw new Error("已确认准确插入入口"); };
  await assert.rejects(page.client.complete("继续任务", 0, undefined, undefined, [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: Buffer.from("内容") }], undefined, true, undefined, "native-chat"), /已确认准确插入入口/);
});

test("千问提交瞬间子会话变化时不点击，也不清理其他任务草稿", async () => {
  const page = nativeTaskPage(); let clicks = 0, cleaned = 0;
  page.client.cdp = async (_method: string, params: { text: string }) => { page.editor.innerText = params.text; };
  page.send.click = () => { clicks++; };
  const waitFor = page.client.waitFor.bind(page.client);
  page.client.waitFor = async (expression: string, message: string) => { await waitFor(expression, message); page.update("native-chat", "other-sub"); };
  page.client.recoverDraft = async () => { cleaned++; };
  await assert.rejects(page.client.complete("继续任务", 0, undefined, undefined, undefined, undefined, true, undefined, "native-chat"), /身份.*变化/);
  assert.equal(clicks, 0); assert.equal(cleaned, 0);
});

test("千问相同 URL 和主任务下切换子会话时停止读取和转发", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage(); const forwarded: string[] = [];
  const result = page.client.complete("继续任务", 30_000, undefined, undefined, undefined, (text: string) => { forwarded.push(text); }, true, undefined, "native-chat").then(() => undefined, (error: Error) => error);
  await new Promise<void>(resolve => setImmediate(resolve));
  page.update("native-chat", "other-sub");
  t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve));
  const error = await result;
  assert.ok(error); assert.match(error.message, /会话.*切换|身份.*变化/); assert.deepEqual(forwarded, []);
});

test("千问无 URL ID 的原生续聊成功返回实际任务身份", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage();
  const observed = page.client.complete("继续任务", 30_000, undefined, undefined, undefined, undefined, true, undefined, "native-chat");
  const result = observed.then((value: unknown) => ({ value }), (error: Error) => ({ error }));
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await result, { value: { text: "本轮原生回复", sessionId: "native-chat" } });
});

test("千问桌面回复生成中逐段回调差量，不等完整回复结束", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage();
  const chunks: Array<{ text: string; delta?: boolean }> = [];
  let generating = false;
  const querySelector = page.document.querySelector;
  page.document.querySelector = (selector: string) => selector.includes("停止") && generating ? {} : querySelector(selector);
  const click = page.send.click;
  page.send.click = () => { click(); generating = true; page.setReplyParts(["流"]); };
  const result = page.client.complete("继续任务", 30_000, undefined, undefined, undefined, async (text: string, options?: { delta?: boolean }) => {
    chunks.push({ text, ...(options?.delta === undefined ? {} : { delta: options.delta }) });
    if (chunks.length === 1) page.setReplyParts(["流式"]);
    else if (chunks.length === 2) page.setReplyParts(["流式回复"]);
    else if (chunks.length === 3) generating = false;
  }, true, undefined, "native-chat").then((value: unknown) => ({ value }), (error: Error) => ({ error }));
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(2000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(chunks, [{ text: "流", delta: true }]);
  for (let index = 0; index < 20; index++) {
    t.mock.timers.tick(2000);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.deepEqual(chunks, [
    { text: "流", delta: true },
    { text: "式", delta: true },
    { text: "回复", delta: true },
  ]);
  assert.deepEqual(await result, { value: { text: "流式回复", sessionId: "native-chat" } });
});

for (const rewrites of [false, true]) test(`千问流式${rewrites ? "正文改写" : "回传失败"}后等待原任务结束再报告，不释放执行中的队列`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage();
  let generating = false, settled = false, calls = 0;
  const querySelector = page.document.querySelector;
  page.document.querySelector = (selector: string) => selector.includes("停止") && generating ? {} : querySelector(selector);
  const click = page.send.click;
  page.send.click = () => { click(); generating = true; };
  page.setReplyParts(["原正文"]);
  const result = page.client.complete("继续任务", 30_000, undefined, undefined, undefined, async () => {
    calls++;
    if (!rewrites) throw new Error("原话题回传失败");
  }, true, undefined, "native-chat").then(() => { settled = true; }, (error: Error) => { settled = true; return error; });
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 20; index++) {
    t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve));
    if (rewrites) page.setReplyParts(["已改写正文"]);
  }
  assert.equal(settled, false);
  assert.equal(calls, 1);
  generating = false;
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  const error = await result;
  assert.ok(error instanceof Error);
  assert.match(error.message, rewrites ? /流式正文发生改写/ : /原话题回传失败/);
  assert.equal(calls, 1);
});

test("千问首轮无 URL 变化也必须绑定原生分配的真实任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage(); page.update(undefined);
  const token = await page.client.blankTaskToken();
  const result = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token).then((value: unknown) => ({ value }), (error: Error) => ({ error }));
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await result, { value: { text: "本轮原生回复", sessionId: "created-chat" } });
});

for (const scenario of ["正常替换", "消息不符", "原输入框仍可见", "用户已切换"] as const) {
  test(`千问首轮替换输入框：${scenario}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const page = nativeTaskPage(true); page.update(undefined);
    const token = await page.client.blankTaskToken();
    const query = page.document.querySelectorAll;
    page.document.querySelectorAll = (selector: string) => selector.includes('[data-role="user"] [data-slot="session-user-text"]')
      ? [{ innerText: scenario === "消息不符" ? "另一条任务" : "首次发送" }] as any : query(selector);
    let clicks = 0;
    const click = page.send.click;
    page.send.click = () => {
      clicks++; click();
      const replacement = { ...page.editor };
      if (scenario !== "原输入框仍可见") page.editor.getClientRects = () => [];
      page.setEditors([replacement]);
      if (scenario === "用户已切换") queueMicrotask(() => { for (const listener of page.listeners) listener(); });
    };
    const result = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token)
      .then((value: unknown) => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 5; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    const actual = await result;
    if (scenario === "正常替换") assert.deepEqual(actual.value, { text: "本轮原生回复", sessionId: "created-chat" });
    else assert.match(actual.error?.message ?? "", /失效|编辑器|唯一/);
    assert.equal(clicks, 1);
  });
}

test("千问首轮输入清空后原生身份延迟出现时只提交一次", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativeTaskPage(); page.update(undefined); page.client.options.timeoutMs = 1000;
  const token = await page.client.blankTaskToken(); let clicks = 0;
  const click = page.send.click;
  page.send.click = () => { clicks++; click(); page.update(undefined); };
  const result = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token).then((value: unknown) => ({ value }), (error: Error) => ({ error }));
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(100); await new Promise<void>(resolve => setImmediate(resolve));
  page.update("created-chat", "created-sub");
  t.mock.timers.tick(100); await new Promise<void>(resolve => setImmediate(resolve));
  for (let index = 0; index < 6; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.deepEqual(await result, { value: { text: "本轮原生回复", sessionId: "created-chat" } });
  assert.equal(clicks, 1);
});

for (const scenario of ["延迟挂载", "空白占位后挂载", "一直未挂载", "等待时切换任务", "等待时用户操作"] as const) {
  test(`千问首轮替换输入框后用户消息${scenario}，不会重复提交`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const page = nativeTaskPage(true); page.update(undefined); page.client.options.timeoutMs = 1000;
    const token = await page.client.blankTaskToken();
    const query = page.document.querySelectorAll;
    let rendered = false, clicks = 0;
    page.document.querySelectorAll = (selector: string) => selector.includes('[data-role="user"] [data-slot="session-user-text"]')
      ? (rendered ? [{ innerText: "首次发送" }] : scenario === "空白占位后挂载" ? [{ innerText: "  " }] : []) as any : query(selector);
    const click = page.send.click;
    let replacement: typeof page.editor;
    page.send.click = () => {
      clicks++; click();
      replacement = { ...page.editor };
      page.editor.getClientRects = () => [];
      page.setEditors([replacement]);
    };
    const result = page.client.complete("首次发送", 30_000, undefined, undefined, undefined, undefined, true, token)
      .then((value: unknown) => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));
    await new Promise<void>(resolve => setImmediate(resolve));
    if (scenario !== "一直未挂载") rendered = true;
    if (scenario === "等待时切换任务") replacement!.__reactFiberTest = { memoizedProps: { chatId: "other-chat", subChatId: "other-sub" }, return: null };
    if (scenario === "等待时用户操作") for (const listener of page.listeners) listener();
    t.mock.timers.tick(100); await new Promise<void>(resolve => setImmediate(resolve));
    for (let index = 0; index < 6; index++) { t.mock.timers.tick(2000); await new Promise<void>(resolve => setImmediate(resolve)); }
    const actual = await result;
    if (scenario === "延迟挂载" || scenario === "空白占位后挂载") assert.deepEqual(actual.value, { text: "本轮原生回复", sessionId: "created-chat" });
    else {
      assert.match(actual.error?.message ?? "", /失效|切换|尚未确认/);
      assert.match(actual.error?.message ?? "", /QWEN_SESSION_BIND_FAILED.*已点击发送/);
    }
    assert.equal(clicks, 1);
  });
}

test("千问权限详情使用已验证的原生任务身份，兼容无任务参数的 URL", async () => {
  const page = nativeTaskPage();
  page.client.evaluate = async () => true;
  page.client.trpc = async () => ({ result: { data: { json: [{ chatId: "native-chat", pendingInteractions: [{ kind: "permission", toolName: "原生工具", toolInput: { operation: "读取" } }] }] } } });
  assert.match(await page.client.permissionStatus(page.context.location.href, "native-chat"), /QWEN_PERMISSION_REQUIRED.*原生工具/);
});

test("千问取消提交后异步恢复草稿前切换同编辑器任务，不清理新任务", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const page = nativeTaskPage();
  const dataDir = await mkdtemp(join(tmpdir(), "qwen-task-guard-"));
  page.client.options.dataDir = dataDir;
  (page.context.document as any).URL = page.context.location.href;
  let clearedTask: string | undefined;
  const controller = { clear() { clearedTask = (page.context as any).editorTask ?? "other-chat"; page.editor.innerText = ""; } };
  page.editor.__reactFiberTest.memoizedProps = { chatId: "native-chat", subChatId: "native-sub", ref: { current: controller } };
  page.client.cdp = async (_method: string, params: { text: string }) => { page.editor.innerText = params.text; };
  page.client.waitFor = async () => { throw new Error("千问发送按钮不可用"); };
  const evaluate = page.client.evaluate.bind(page.client);
  page.client.evaluate = async (expression: string) => {
    const result = await evaluate(expression);
    if (expression.includes("text:") && expression.includes("document.URL")) {
      page.update("other-chat", "other-sub");
      (page.context as any).editorTask = "other-chat";
    }
    return result;
  };
  try {
    await assert.rejects(page.client.complete("相同草稿", 0, undefined, undefined, undefined, undefined, true, undefined, "native-chat"), /发送按钮不可用/);
    assert.equal(clearedTask, undefined);
    assert.equal(page.editor.innerText, "相同草稿");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

for (const operation of ["create", "complete"] as const) test(`千问${operation === "create" ? "新建" : "提交"}前备份期间切换同编辑器任务，不删除相同文本的新草稿`, async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const page = nativeTaskPage();
  const dataDir = await mkdtemp(join(tmpdir(), "qwen-initial-draft-guard-"));
  page.client.options.dataDir = dataDir;
  (page.context.document as any).URL = page.context.location.href;
  page.editor.innerText = "相同的用户草稿";
  let switched = false, cleared = false, inserted = false;
  const controller = { clear() { cleared = true; page.editor.innerText = ""; } };
  const bindController = () => { page.editor.__reactFiberTest.return = { memoizedProps: { ref: { current: controller } }, return: null }; };
  bindController();
  const evaluate = page.client.evaluate.bind(page.client);
  page.client.evaluate = async (expression: string) => {
    const result = await evaluate(expression);
    if (expression.includes("text:") && expression.includes("document.URL")) {
      page.update("other-chat", "other-sub"); bindController(); switched = true;
    }
    return result;
  };
  page.client.cdp = async () => { inserted = true; };
  try {
    const running = operation === "create" ? page.client.createSession() : page.client.complete("不得发送", 0);
    await assert.rejects(running, /草稿恢复期间任务身份已变化/);
    assert.equal(switched, true); assert.equal(cleared, false); assert.equal(inserted, false);
    assert.equal(page.editor.innerText, "相同的用户草稿");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

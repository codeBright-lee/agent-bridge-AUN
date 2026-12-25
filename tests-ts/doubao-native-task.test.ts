import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { buildLocalComputerInjection, DoubaoCdpClient, requestBody } from "../src-ts/plugins/doubao/cdp-client";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";

function nativePage(options: { ready?: boolean; mode?: boolean; authorization?: boolean; failure?: boolean; runtime?: "old" | "new"; factoryMarkers?: Record<string, string>; onEnvironmentQuery?: () => void; cancel?: () => void | Promise<void>; messages?: (value: any) => AsyncGenerator<any>; historyMessages?: any[] } = {}) {
  const sent: any[] = [];
  const navigations: string[] = [];
  const interactions: any[] = [];
  let onInteraction: (() => void) | undefined;
  const modules: Record<string, any> = {
    enums: { AgentMode: { MOA: 17, Chat: 21 } },
    environment: { sandboxEnvironmentController: { query: async () => { options.onEnvironmentQuery?.(); return { isReady: options.ready !== false, environmentId: "native-env" }; } } },
    task: { GeneralAgentRuntimeType: { LocalPC: 27 }, buildGeneralAgentCompletionTaskParam: async (chatId: string) => ({ sandbox_id: "native-env", workspace: `workspace:${chatId}`, client_env_id: "native-client" }) },
    store: { get: function get() { /* it is async store */ return { getState: () => ({ modeSelectConfigs: { menu_item_list: options.mode === false ? [] : [{ agent_mode: 17, menu_type: 9, model_item_key: "native-model", default_mode: "native-mode" }] } }) }; } },
    auth: { snapshot: () => options.authorization === false ? undefined : ({ mode: "ask-risky", sandboxAuthType: 41 }) },
    modify: { build: async (value: any) => ({ agent_task_param: { runtime_type: value.runtimeType, workspace: value.completionTaskParam.workspace, sandbox_auth_type: value.sandboxAuthType }, need_modify_conversation: true }) },
    connector: { getFeishuConnectorEnabledForConversation: async () => ({ enabled: true, id: "native-lark" }) },
    connectorInfo: { build: function build(enabled: boolean, id: string) { return { connector_id: id, switch: enabled ? 2 : 1, connector_vendor: 2 }; } },
    message: { createSendMessage: (value: any) => ({ ...value.message, ...value.conversationContext, local_message_id: value.message.unique_id, user_type: 1, create_from: "sse-stream" }) },
    interaction: { submit: async (value: any) => { interactions.push(value); onInteraction?.(); return { accepted: true }; } },
    interactionApi: { officeToolLocalhubFacadeApiService: { AGWUploadAskHumanResult: async () => {} } },
    actions: { actions: [{ type: 1010, execute: async (context: any) => { interactions.push(context); onInteraction?.(); return { completed: true }; } }, { type: 1011, execute: async () => false }, { type: 1013, Content: () => undefined }] },
    service: { get: async function get(name: string) {
      if (name === "chatNavigateService") return { navigateToChatDetailPage: ({ conversationId }: { conversationId: string }) => { navigations.push(conversationId); } };
      return { getMessageService: async () => ({ sendMessage(value: any) {
        sent.push(value);
        return { cancel: () => options.cancel?.(), subscribe: () => options.messages ? options.messages(value) : (async function* () {
          yield { ...value.messages[0], message_id: "question", conversation_id: "real-conversation" };
          yield { message_id: "answer", conversation_id: "real-conversation", reply_id: "question", content_blocks_v2: [{ content: { text_block: { text: "命令已执行" } } }], ...(options.failure ? { error_details: { has_error: true, error_msg: "执行失败" } } : {}) };
        })() };
      }, fetchAndUpdateMessageList: async (request: any) => {
        assert.equal(typeof request.conversationId, "string");
        assert.equal(request.options.limit, 50);
        return { messages: options.historyMessages || [] };
      } }) };
    } },
  };
  const markers: Record<string, string> = {
    interaction: "Interaction submit receipt timed out", interactionApi: "officeToolLocalhubFacadeApiService:()=>",
    actions: "cua_file_permission_elevation_action_submit_failed",
    enums: "AgentMode:()=>", environment: "sandboxEnvironmentController:()=>", task: "buildGeneralAgentCompletionTaskParam:()=>", store: "chat-ioc-manager: cannot bind empty store", auth: "new WeakMap sandboxAuthType:", modify: "general_agent_conversation_modify_params", connector: "getFeishuConnectorEnabledForConversation:()=>", connectorInfo: "connector_info_list connector_vendor wrapped:!0", message: "createSendMessage:()=>", service: "chat-ioc-manager: cannot bind empty service", ...options.factoryMarkers,
  };
  const factories = Object.fromEntries(Object.keys(modules).map(id => {
    const factory = () => {};
    factory.toString = () => markers[id];
    return [id, factory];
  }));
  const requireNative = Object.assign((id: string) => modules[id], { m: { ...factories } });
  const chunks: any = [[[], factories]];
  chunks.push = (chunk: any) => { chunk[2](requireNative); return 1; };
  const window: any = { [options.runtime === "new" ? "chunk_@flow-web/desktop" : "@flow-web/desktop:stable"]: chunks };
  const document: any = { querySelector: () => ({ innerText: "" }), querySelectorAll: () => [] };
  return { sent, navigations, interactions, setOnInteraction: (callback: () => void) => { onInteraction = callback; }, window, document, modules, factories, requireNative };
}

for (const selected of [0, 1]) test(`豆包新任务先展示原生会话，再提交${selected ? "允许" : "拒绝"}动作`, async () => {
  const items = [1024, 1023].map((action_type, index) => ({ text: index ? "允许" : "拒绝", action_type,
    schema_payload: JSON.stringify({ tool_call_id: "new-task-call", client_option: { params: { authorization_id: "new-task-auth" } } }) }));
  const block = { block_id: "new-task-permission", content: { quick_reply_block: { scene: 10, status: 1, decision_context: { title: "允许使用当前桌面吗？" }, items } } };
  const submitted: number[] = [];
  const page = nativePage({ messages: async function* (value) {
    yield { ...value.messages[0], message_id: "question", conversation_id: "new-chat" };
    yield { message_id: "permission", conversation_id: "new-chat", content_blocks_v2: [block] };
    yield { message_id: "done", conversation_id: "new-chat", content_blocks_v2: [{ content: { text_block: { text: "已处理选择" } } }] };
  } });
  const onAction = async (item: typeof items[number]) => { submitted.push(item.action_type); return { handled: true, settleCard: true }; };
  page.document.querySelectorAll = () => page.navigations.includes("new-chat") ? items.map(item => ({ innerText: item.text,
    "__reactFiber$permission": { memoizedProps: { items, onAction, onResolved: () => {} },
      return: { memoizedProps: { snapshot: { target: { chatId: "new-chat" } } }, return: null } },
  })) : [];
  start(page, "", "读取任务栏时间", { mode: "task-bound" });
  await new Promise(setImmediate);
  const waiting = JSON.parse(page.window.__mab_doubao_result);
  assert.equal(waiting.waitingForInput, true);
  assert.deepEqual(page.navigations, ["new-chat"], "后台发送也必须让原生授权组件渲染在正确会话");
  const interaction = waiting.interaction;
  start(page, "new-chat", "授权回答", { mode: "task-bound", response: {
    requestId: "original", interactionId: interaction.interactionId, revision: interaction.revision,
    sessionId: interaction.sessionId, optionId: interaction.options[selected].optionId, responseId: "choice-one",
  } });
  await new Promise(setImmediate);
  assert.deepEqual(submitted, [items[selected].action_type]);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "已处理选择");
  assert.equal(page.window.__mab_doubao_question, undefined);
  assert.equal(page.sent.length, 1);
  assert.deepEqual(page.navigations, ["new-chat"]);
});

test("豆包原生中断核对当前请求，保留已生成正文和真实会话，且不再次取消", async () => {
  let markStarted!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const stopped = new Promise<void>(resolve => { release = resolve; });
  let cancelled = 0;
  const page = nativePage({ cancel: () => { cancelled++; release(); }, messages: async function* (value) {
    yield { ...value.messages[0], message_id: "question", conversation_id: "123" };
    yield { message_id: "answer", conversation_id: "123", reply_id: "question", content_blocks_v2: [{ content: { text_block: { text: "中断前正文" } } }] };
    markStarted();
    await stopped;
  } });
  start(page, "123");
  await started;
  try {
    assert.equal(typeof page.window.__mab_doubao_interrupt, "function", "原生任务必须提供限定原请求的中断入口");
    await assert.rejects(page.window.__mab_doubao_interrupt("other-request"), /请求|变化/);
    assert.equal(cancelled, 0);
    const result = await page.window.__mab_doubao_interrupt(page.window.__mab_doubao_request_id);
    assert.equal(result.sessionId, "123");
    const final = JSON.parse(page.window.__mab_doubao_result);
    assert.equal(final.interrupted, true);
    assert.equal(final.conversationId, "123");
    assert.match(final.reply, /中断前正文/);
    assert.equal(cancelled, 1);
  } finally { release(); }
});

test("豆包 2.32 本地电脑使用新版 webpack runtime 名称", async () => {
  const page = nativePage({ runtime: "new" });
  start(page, "runtime-chat");
  for (let i = 0; i < 100 && (!page.sent.length || !JSON.parse(page.window.__mab_doubao_result || "null")); i++) await new Promise(setImmediate);
  assert.equal(page.sent.length, 1);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).ok, true);
});

test("豆包客户端默认使用本地电脑，纯聊天需要显式选择", () => {
  assert.equal((new DoubaoCdpClient() as any).options.mode, "local-computer");
  assert.equal((new DoubaoCdpClient({ mode: "chat" }) as any).options.mode, "chat");
});

test("豆包本地电脑生成图片持续输出时可跨过三分钟等待并返回图片附件", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const imageUrl = "https://p1-flow-imagex-sign.byteimg.com/long-image.png";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=", "base64");
  const page = nativePage({ messages: async function* (value) {
    yield { ...value.messages[0], message_id: "question", conversation_id: "123" };
    for (let i = 1; i <= 4; i++) {
      await new Promise(resolve => setTimeout(resolve, 60_000));
      yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: `正在生成第 ${i} 步` } } }] };
    }
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [
      { content: { text_block: { text: "图片已生成" } } },
      { block_type: 10084, is_finish: true, content: { rich_media_layout_block: { media: [{ type: 6, creation: { type: 1, image: { status: 2, image_ori: { url: imageUrl } } } }] } } },
    ] };
  } });
  const client = new DoubaoCdpClient({ fetchImpl: async input => {
    assert.equal(String(input), imageUrl);
    return new Response(png, { headers: { "content-type": "image/png" } });
  } }) as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const running = client.complete("生成图片", undefined, undefined, "");
  void running.catch(() => undefined);
  for (let i = 0; i < 242; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(1_000);
  }
  const result = await running;
  assert.equal(result.text, "图片已生成");
  assert.equal(result.images.length, 1);
  assert.deepEqual(Buffer.from(result.images[0].data), png);
  assert.equal(page.sent.length, 1, "持续等待不能重新提交生成任务");
});

function start(page: ReturnType<typeof nativePage>, conversationId: string, text = "请执行命令", interaction?: unknown) {
  const body = JSON.parse(requestBody(text, conversationId, "bot", ["feishu"], [], "local-computer"));
  if (interaction) body.bridge_interaction = interaction;
  runInNewContext(buildLocalComputerInjection(JSON.stringify(body)), { window: page.window, document: page.document, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
}

test("豆包授权以结构化选项回传，拒绝正文、过期凭证和重复确认且只恢复原任务", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "quick-ask", conversation_id: "123", content_blocks_v2: [{ block_id: "virtual-desktop", content: { quick_reply_block: {
      scene: 6, status: 0, decision_context: { title: "创建豆包虚拟桌面", content: "需要你的授权" },
      items: [{ text: "允许本次", action_type: 1010 }, { text: "拒绝", action_type: 1011 }],
    } } }] };
    yield { message_id: "done", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "原任务已继续" } } }] };
  } });
  start(page, "123", "原任务", { mode: "task-bound" });
  await new Promise(setImmediate);
  const interaction = JSON.parse(page.window.__mab_doubao_result).interaction;
  assert.ok(interaction, "不能把授权只作为普通文字回传");
  assert.equal(interaction.sessionId, "123");
  assert.match(interaction.prompt, /创建豆包虚拟桌面.*\n.*需要你的授权/);
  assert.deepEqual(interaction.options.map((option: any) => option.label), ["允许本次", "拒绝"]);
  assert.equal(page.interactions.length, 0);
  start(page, "123", "1");
  await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /结构化/);
  const response = { requestId: "original", interactionId: interaction.interactionId, revision: interaction.revision,
    sessionId: interaction.sessionId, optionId: interaction.options[0].optionId, responseId: "choice-one" };
  for (const changed of [{ revision: "stale" }, { sessionId: "456" }, { optionId: "unknown" }]) {
    start(page, "123", "原任务确认", { mode: "task-bound", response: { ...response, ...changed } });
    await new Promise(setImmediate);
    assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /失效|不一致|不存在/);
    assert.equal(page.interactions.length, 0);
  }
  start(page, "123", "原任务确认", { mode: "task-bound", response });
  await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "原任务已继续");
  assert.equal(page.interactions.length, 1);
  start(page, "123", "原任务确认", { mode: "task-bound", response });
  await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /失效|不存在|已处理/);
  assert.equal(page.interactions.length, 1);
  assert.equal(page.sent.length, 1);
  assert.equal(page.window.__mab_doubao_controller.signal.aborted, false);
});

test("豆包客户端保持授权等待并校验凭证，确认后的正文继续流回原会话", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "ask", conversation_id: "123", content_blocks_v2: [{ content: { interaction_ask_block: {
      clarify_id: "authorize", status: 1, questions: [{ question_id: "where", title: "允许创建虚拟桌面吗？", options: [{ option_id: "allow", label: "允许本次" }] }],
    } } }] };
    yield { message_id: "done", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "继续后的正文" } } }] };
  } });
  const client: any = new DoubaoCdpClient();
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const first = client.complete("原任务", undefined, undefined, "123", undefined, undefined, { mode: "task-bound" });
  await new Promise(setImmediate); t.mock.timers.tick(1000);
  const result = await first;
  assert.ok(result.interaction);
  assert.equal(client.pendingInteractionSessionId(), "123");
  await assert.rejects(client.complete("1", undefined, undefined, "123"), /结构化/);
  const response = { requestId: "original", ...Object.fromEntries(["interactionId", "revision", "sessionId"].map(key => [key, result.interaction[key]])), optionId: result.interaction.options[0].optionId, responseId: "choice-one" };
  await assert.rejects(client.respondInteraction({ ...response, revision: "stale" }), /失效|不一致/);
  await assert.rejects(client.respondInteraction({ ...response, optionId: "unknown" }), /选项/);
  const chunks: string[] = [];
  const continued = client.respondInteraction(response, async (text: string) => { chunks.push(text); });
  await new Promise(setImmediate); t.mock.timers.tick(1000);
  assert.equal((await continued).text, "继续后的正文");
  assert.equal(chunks.join(""), "继续后的正文");
  assert.equal(client.pendingInteractionSessionId(), undefined);
  await assert.rejects(client.respondInteraction(response), /失效|不存在|已处理/);
  assert.equal(page.sent.length, 1);
  assert.equal(page.interactions.length, 1);
});

test("豆包原生授权提交失败按交互错误回传，不误报为流断开", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "ask", conversation_id: "123", content_blocks_v2: [{ block_id: "sandbox-auth", content: { quick_reply_block: {
      scene: 6, status: 1, decision_context: { title: "允许本次操作吗？" }, items: [{ text: "允许本次", action_type: 1010, schema_payload: '{"tool_call_id":"sandbox-call"}' }],
    } } }] };
  } });
  page.modules.actions.actions[0].execute = async () => { throw new Error("本地交互回执未收到"); };
  const client: any = new DoubaoCdpClient();
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, document: page.document, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const first = client.complete("原任务", undefined, undefined, "123", undefined, undefined, { mode: "task-bound" });
  await new Promise(setImmediate); t.mock.timers.tick(1000);
  const waiting = await first;
  const response = { requestId: "original", ...Object.fromEntries(["interactionId", "revision", "sessionId"].map(key => [key, waiting.interaction[key]])), optionId: waiting.interaction.options[0].optionId, responseId: "choice-one" };
  const resumed = client.respondInteraction(response);
  const rejected = assert.rejects(resumed, (error: any) => error.code === "DOUBAO_INTERACTION_SUBMIT_UNKNOWN" && error.stage === "处理豆包原生授权" && !error.message.includes("DOUBAO_STREAM_FAILED"));
  await new Promise(setImmediate); t.mock.timers.tick(1000);
  await rejected;
  assert.equal(page.sent.length, 1);
});

test("豆包多题授权逐项生成新快照，旧答案不能越过下一题", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "ask", conversation_id: "123", content_blocks_v2: [{ content: { interaction_ask_block: {
      clarify_id: "two-questions", status: 1, questions: ["first", "second"].map(id => ({ question_id: id, title: id, options: [{ option_id: id, label: "允许本次" }] })),
    } } }] };
    yield { message_id: "done", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "两题已回答" } } }] };
  } });
  start(page, "123", "原任务", { mode: "task-bound" });
  await new Promise(setImmediate);
  const first = JSON.parse(page.window.__mab_doubao_result).interaction;
  const response = (snapshot: any) => ({ requestId: "original", interactionId: snapshot.interactionId, revision: snapshot.revision, sessionId: "123", optionId: snapshot.options[0].optionId, responseId: snapshot.interactionId });
  start(page, "123", "确认", { mode: "task-bound", response: response(first) });
  await new Promise(setImmediate);
  const second = JSON.parse(page.window.__mab_doubao_result).interaction;
  assert.notEqual(second.revision, first.revision);
  assert.equal(second.prompt, "second");
  assert.equal(page.interactions.length, 0, "全部问题回答前不提交原生授权");
  start(page, "123", "确认", { mode: "task-bound", response: response(first) });
  await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /失效/);
  start(page, "123", "确认", { mode: "task-bound", response: response(second) });
  await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "两题已回答");
  assert.equal(page.interactions.length, 1);
  assert.equal(page.sent.length, 1);
});

test("豆包无法映射的授权拒绝伪装完成并保留原桌面任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "ask", conversation_id: "123", content_blocks_v2: [{ content: { interaction_ask_block: {
      clarify_id: "unmapped", status: 1, questions: [{ question_id: "text", title: "请输入路径", type: 3, options: [] }],
    } } }] };
  } });
  const client = new DoubaoCdpClient() as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const running = client.complete("原任务", undefined, undefined, "123", undefined, undefined, { mode: "task-bound" });
  const rejected = assert.rejects(running, /原生授权无法安全映射/);
  await new Promise(setImmediate); t.mock.timers.tick(1000);
  await rejected;
  assert.equal(page.window.__mab_doubao_controller.signal.aborted, false);
  assert.ok(page.window.__mab_doubao_question);
  assert.equal(page.interactions.length, 0);
  assert.equal(page.sent.length, 1);
});

test("豆包订阅在问题后立即结束也不能覆盖待答选项，回答后继续读取原任务", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "ask", conversation_id: "question-chat", content_blocks_v2: [{ content: { interaction_ask_block: {
      clarify_id: "close-after-question", status: 1, questions: [{ question_id: "where", title: "请选择保存位置", options: [{ option_id: "local", label: "本地电脑" }] }],
    } } }] };
    yield { message_id: "done", conversation_id: "question-chat", content_blocks_v2: [{ content: { text_block: { text: "已继续原任务" } } }] };
  } });
  start(page, "question-chat");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  const waiting = JSON.parse(page.window.__mab_doubao_result);
  assert.equal(waiting.waitingForInput, true, "订阅结束或尾部快照不能抢先清除交互问题");
  assert.match(waiting.reply, /请选择保存位置/);
  start(page, "question-chat", "1");
  for (let i = 0; i < 100 && !JSON.parse(page.window.__mab_doubao_result || "null")?.reply?.includes("已继续"); i++) await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "已继续原任务");
  assert.equal(page.sent.length, 1);
  assert.equal(page.window.__mab_doubao_controller.signal.aborted, false);
});

test("豆包快速回复授权面板先返回题干选项，明确选择后复用原生动作继续原任务", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "quick-ask", conversation_id: "quick-chat", content_blocks_v2: [{ block_type: 10080, block_id: "quick-block", content: { quick_reply_block: {
      scene: 6, status: 0, decision_context: { title: "允许访问文件夹吗？", content: "需要读取指定目录后生成文档" },
      items: [{ text: "允许本次", action_type: 1010, schema_payload: JSON.stringify({ tool_call_id: "folder-call", server_option: { path: "C:\\文档" } }) }, { text: "拒绝", action_type: 1011 }],
    } } }] };
    yield { message_id: "quick-done", conversation_id: "quick-chat", content_blocks_v2: [{ content: { text_block: { text: "已完成文件任务" } } }] };
  } });
  start(page, "quick-chat");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  const question = JSON.parse(page.window.__mab_doubao_result);
  assert.equal(question.waitingForInput, true);
  assert.match(question.reply, /允许访问文件夹/);
  assert.match(question.reply, /1\. 允许本次/);
  assert.match(question.reply, /2\. 拒绝/);
  assert.equal(page.interactions.length, 0, "不能替用户自动批准");
  start(page, "another-chat", "1");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /另一会话/);
  start(page, "quick-chat", "99");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reply, /允许访问文件夹/);
  assert.equal(page.interactions.length, 0);
  start(page, "quick-chat", "允许本次");
  for (let i = 0; i < 100 && !JSON.parse(page.window.__mab_doubao_result || "null")?.reply?.includes("已完成"); i++) await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "已完成文件任务");
  assert.equal(page.interactions.length, 1);
  assert.equal(page.interactions[0].schemaPayload.parsed.tool_call_id, "folder-call");
  assert.equal(page.interactions[0].block.block_id, "quick-block");
  assert.equal(page.interactions[0].message.message_id, "quick-ask");
  assert.equal(page.sent.length, 1);
  assert.equal(page.window.__mab_doubao_controller.signal.aborted, false);
});

for (const [portal, actionType] of [[false, 1015], [false, 1016], [false, 1023], [false, 1024], [true, 1015], [true, 1023], [true, 1024]] as const) test(`豆包 ${actionType} 授权通过${portal ? "浮层" : "消息卡片"}继续原任务`, async () => {
  const block: any = { block_type: 10080, block_id: "pip-init", content: { quick_reply_block: {
    scene: actionType === 1016 ? 6 : 10, status: 1, decision_context: { title: "允许使用桌面吗？" },
    items: (actionType === 1016 ? [1016] : actionType === 1015 ? [1009, 1015] : [1024, 1023]).map(type => ({ text: type === 1009 ? "跳过" : type === 1024 ? "拒绝" : "允许", action_type: type, schema_payload: JSON.stringify({
      client_option: { scene: 6, params: { authorization_id: "authorization-1" } }, tool_call_id: "pip-call",
      server_option: { scene: 6, callback_id: "callback-1", params: { approve: type === 1023 } },
    }) })),
  } } };
  const nativeItems = block.content.quick_reply_block.items.map((item: any) => ({ ...item }));
  let submitted = 0, begun = 0, resolved = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "pip-question", conversation_id: "pip-chat", content_blocks_v2: [block] };
    await gate;
    yield { message_id: "pip-done", conversation_id: "pip-chat", content_blocks_v2: [{ content: { text_block: { text: "虚拟桌面已初始化，原任务继续" } } }] };
  } });
  const button: any = {};
  let wrapped = 0;
  button["__reactFiber$native-action"] = {
    memoizedProps: { items: nativeItems, onAction: async () => { wrapped++; } },
    return: {
      memoizedProps: { items: nativeItems, onAction: async (item: any) => {
        submitted++;
        assert.equal(item.action_type, actionType);
        assert.equal(JSON.parse(item.schema_payload).client_option.params.authorization_id, "authorization-1");
        release();
        return actionType === 1015 ? true : { handled: true, settleCard: true };
      }, onBeginOperation: async (item: any) => {
        begun++;
        assert.equal(item.action_type, 1015);
        assert.equal(JSON.parse(item.schema_payload).client_option.params.authorization_id, "authorization-1");
        return true;
      }, onResolved: () => { resolved++; } },
      return: { memoizedProps: actionType === 1015 ? { items: nativeItems, onAction: async () => { wrapped++; return true; }, onResolved: () => { wrapped++; } } : {},
        return: { memoizedProps: portal ? { snapshot: { target: { chatId: "pip-chat" } } } : { block }, return: null } },
    },
  };
  page.document.querySelectorAll = (selector: string) => { assert.equal(selector, "button"); return [button]; };
  start(page, "pip-chat", "原任务", { mode: "task-bound" });
  for (let i = 0; i < 100 && !JSON.parse(page.window.__mab_doubao_result || "null")?.waitingForInput; i++) await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).waitingForInput, true);
  const interaction = JSON.parse(page.window.__mab_doubao_result).interaction;
  start(page, "pip-chat", "确认", { mode: "task-bound", response: {
    requestId: "original", interactionId: interaction.interactionId, revision: interaction.revision,
    sessionId: interaction.sessionId, optionId: interaction.options[block.content.quick_reply_block.items.findIndex((item: any) => item.action_type === actionType)].optionId, responseId: "choice-one",
  } });
  if (actionType === 1015) {
    await new Promise(setImmediate);
    const next = JSON.parse(page.window.__mab_doubao_result);
    assert.equal(next.waitingForInput, true, "打开接管窗口不能当成操作已完成：" + JSON.stringify(next));
    assert.notEqual(next.interaction.revision, interaction.revision);
    assert.equal(next.interaction.options[0].label, "已操作完成");
    assert.equal(next.interaction.options[1].label, "跳过");
    assert.equal(begun, 1);
    assert.equal(submitted, 0);
    assert.equal(resolved, 0);
    start(page, "pip-chat", "确认完成", { mode: "task-bound", response: {
      requestId: "original", interactionId: next.interaction.interactionId, revision: next.interaction.revision,
      sessionId: next.interaction.sessionId, optionId: next.interaction.options[0].optionId, responseId: "choice-two",
    } });
  }
  for (let i = 0; i < 100 && !JSON.parse(page.window.__mab_doubao_result || "null")?.reply?.includes("已初始化"); i++) await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "虚拟桌面已初始化，原任务继续");
  assert.equal(submitted, 1);
  assert.equal(begun, actionType === 1015 ? 1 : 0);
  assert.equal(resolved, 1);
  assert.equal(wrapped, 0, "选择返回原生处理回执的上层动作，不调用吞掉回执的按钮包装器");
  assert.equal(page.sent.length, 1);
});

for (const actionType of [1016, 1023, 1024]) for (const receipt of [undefined, { handled: true, settleCard: false }, { handled: false, settleCard: true }]) test(`豆包 ${actionType} 原生授权回执 ${JSON.stringify(receipt)} 不被视作完成且不重复执行`, async () => {
  const block: any = { block_type: 10080, block_id: "pip-init", content: { quick_reply_block: {
    scene: 6, status: 1, decision_context: { title: "允许初始化虚拟桌面吗？" },
    items: [{ text: "允许本次", action_type: actionType, schema_payload: '{"tool_call_id":"pip-call","client_option":{"params":{"authorization_id":"auth-1"}}}' }],
  } } };
  let submitted = 0;
  const page = nativePage({ messages: async function* () { yield { message_id: "pip-question", conversation_id: "pip-chat", content_blocks_v2: [block] }; } });
  const button: any = {};
  button["__reactFiber$native-action"] = {
    memoizedProps: { items: block.content.quick_reply_block.items, onAction: async () => { submitted++; return receipt; }, onResolved: () => {} },
    return: { memoizedProps: { block }, return: null },
  };
  page.document.querySelectorAll = () => [button];
  start(page, "pip-chat"); await new Promise(setImmediate);
  start(page, "pip-chat", "1"); await new Promise(setImmediate);
  const result = JSON.parse(page.window.__mab_doubao_result);
  assert.equal(result.errorCode, "DOUBAO_INTERACTION_SUBMIT_UNKNOWN");
  assert.equal(result.failed, true);
  assert.ok(page.window.__mab_doubao_question);
  start(page, "pip-chat", "1"); await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).errorCode, "DOUBAO_INTERACTION_RESULT_UNKNOWN");
  assert.equal(submitted, 1);
  assert.equal(page.sent.length, 1);
});

for (const [name, blockIds] of [["卡片不匹配", ["other-block"]], ["候选不唯一", ["pip-init", "pip-init"]]] as const) test(`豆包 1016 授权${name}时不调用原生动作并返回明确错误`, async () => {
  const block: any = { block_type: 10080, block_id: "pip-init", content: { quick_reply_block: {
    scene: 6, status: 1, decision_context: { title: "允许初始化虚拟桌面吗？" },
    items: [{ text: "允许本次", action_type: 1016, schema_payload: '{"tool_call_id":"pip-call"}' }],
  } } };
  let submitted = 0;
  const page = nativePage({ messages: async function* () { yield { message_id: "pip-question", conversation_id: "pip-chat", content_blocks_v2: [block] }; } });
  page.document.querySelectorAll = () => blockIds.map(id => {
    const button: any = {};
    button["__reactFiber$native-action"] = {
      memoizedProps: { items: block.content.quick_reply_block.items, onAction: async () => { submitted++; }, onResolved: () => {} },
      return: { memoizedProps: { block: { ...block, block_id: id } }, return: null },
    };
    return button;
  });
  start(page, "pip-chat"); await new Promise(setImmediate);
  const interaction = JSON.parse(page.window.__mab_doubao_result).interaction;
  const response = { requestId: "original", interactionId: interaction.interactionId, revision: interaction.revision,
    sessionId: interaction.sessionId, optionId: interaction.options[0].optionId, responseId: "choice-one" };
  start(page, "pip-chat", "确认", { mode: "task-bound", response }); await new Promise(setImmediate);
  const result = JSON.parse(page.window.__mab_doubao_result);
  assert.equal(result.errorCode, "DOUBAO_INTERACTION_NATIVE_ACTION_UNAVAILABLE");
  assert.match(result.reason, /未能唯一定位/);
  assert.equal(submitted, 0);
  assert.equal(page.sent.length, 1);
});
for (const afterBegin of [false, true]) test(`豆包接管${afterBegin ? "开始后" : "开始前"}可跳过并继续原任务`, async () => {
  const items = [1009, 1015].map(action_type => ({ text: action_type === 1009 ? "跳过" : "去接管", action_type, schema_payload: '{"tool_call_id":"pip-call","client_option":{"params":{"authorization_id":"auth-1"}}}' }));
  const block = { block_id: "pip-operation", content: { quick_reply_block: { scene: 10, status: 1, decision_context: { title: "请接管" }, items } } };
  let begun = 0, resolved = 0;
  const submitted: number[] = [];
  const page = nativePage({ messages: async function* () {
    yield { message_id: "pip-question", conversation_id: "pip-chat", content_blocks_v2: [block] };
    yield { message_id: "done", conversation_id: "pip-chat", content_blocks_v2: [{ content: { text_block: { text: "接管已跳过" } } }] };
  } });
  page.document.querySelectorAll = () => [{ "__reactFiber$operation": {
    memoizedProps: { items, onBeginOperation: async () => { begun++; return true; }, onAction: async (item: any) => { submitted.push(item.action_type); return true; }, onResolved: () => { resolved++; } },
    return: { memoizedProps: { snapshot: { target: { chatId: "pip-chat" } } }, return: null },
  } }];
  start(page, "pip-chat"); await new Promise(setImmediate);
  if (afterBegin) { start(page, "pip-chat", "去接管"); await new Promise(setImmediate); }
  start(page, "pip-chat", "跳过"); await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "接管已跳过");
  assert.deepEqual(submitted, [1009]);
  assert.equal(begun, Number(afterBegin));
  assert.equal(resolved, 1);
  assert.equal(page.sent.length, 1);
});

for (const begin of [true, false, undefined, "throw"] as const) test(`豆包接管窗口返回 ${begin} 时保留原任务，不误报完成`, async () => {
  const item = { text: "去接管", action_type: 1015, schema_payload: '{"tool_call_id":"pip-call","client_option":{"params":{"authorization_id":"auth-1"}}}' };
  const block = { block_id: "pip-operation", content: { quick_reply_block: { scene: 10, status: 1, decision_context: { title: "请接管" }, items: [item] } } };
  let begun = 0, submitted = 0, resolved = 0;
  const page = nativePage({ messages: async function* () { yield { message_id: "pip-question", conversation_id: "pip-chat", content_blocks_v2: [block] }; } });
  page.document.querySelectorAll = () => [{ "__reactFiber$operation": {
    memoizedProps: { items: [item], onBeginOperation: async () => { begun++; if (begin === "throw") throw Error("超时"); return begin; }, onAction: async () => { submitted++; return true; }, onResolved: () => { resolved++; } },
    return: { memoizedProps: { snapshot: { target: { chatId: "pip-chat" } } }, return: null },
  } }];
  start(page, "pip-chat"); await new Promise(setImmediate);
  start(page, "pip-chat", "1"); await new Promise(setImmediate);
  const result = JSON.parse(page.window.__mab_doubao_result);
  assert.equal(begun, 1);
  assert.equal(submitted, 0);
  assert.equal(resolved, 0);
  if (begin === true) assert.equal(result.waitingForInput, true);
  else assert.equal(result.errorCode, begin === "throw" ? "DOUBAO_INTERACTION_SUBMIT_UNKNOWN" : "DOUBAO_INTERACTION_REJECTED");
  assert.ok(page.window.__mab_doubao_question);
  assert.equal(page.sent.length, 1);
});

for (const actionType of [1015, 1023, 1024]) for (const [name, chatId, schema, count] of [
  ["会话不同", "other-chat", '{"tool_call_id":"pip-call","client_option":{"params":{"authorization_id":"auth-1"}}}', 1],
  ["凭证不同", "pip-chat", '{"tool_call_id":"other-call","client_option":{"params":{"authorization_id":"auth-1"}}}', 1],
  ["缺少授权凭证", "pip-chat", '{"tool_call_id":"pip-call"}', 1],
  ["浮层候选不唯一", "pip-chat", '{"tool_call_id":"pip-call","client_option":{"params":{"authorization_id":"auth-1"}}}', 2],
] as const) test(`豆包 ${actionType} 授权浮层${name}不执行动作`, async () => {
  const item = { text: "允许", action_type: actionType, schema_payload: schema };
  const sourceItem = { ...item, schema_payload: name === "缺少授权凭证" ? schema : '{"tool_call_id":"pip-call","client_option":{"params":{"authorization_id":"auth-1"}}}' };
  const block = { block_id: "pip-operation", content: { quick_reply_block: { scene: 10, status: 1, decision_context: { title: "请接管" }, items: [sourceItem] } } };
  let called = 0;
  const page = nativePage({ messages: async function* () { yield { message_id: "pip-question", conversation_id: "pip-chat", content_blocks_v2: [block] }; } });
  page.document.querySelectorAll = () => Array.from({ length: count }, () => ({
    "__reactFiber$operation": {
      memoizedProps: { items: [item], onBeginOperation: async () => { called++; return true; }, onAction: async () => { called++; return true; }, onResolved: () => {} },
      return: { memoizedProps: { snapshot: { target: { chatId } } }, return: null },
    },
  }));
  start(page, "pip-chat"); await new Promise(setImmediate);
  start(page, "pip-chat", "1"); await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).errorCode, "DOUBAO_INTERACTION_NATIVE_ACTION_UNAVAILABLE");
  assert.equal(called, 0);
  assert.equal(page.sent.length, 1);
});

test("豆包重复渲染授权卡片时优先使用完整原生动作入口", async () => {
  const items = [
    { text: "跳过", action_type: 1009, schema_payload: '{"tool_call_id":"pip-call"}' },
    { text: "去接管", action_type: 1015, schema_payload: '{"tool_call_id":"pip-call","client_option":{"params":{"authorization_id":"auth-1"}}}' },
  ];
  const block: any = { block_id: "pip-operation", content: { quick_reply_block: { scene: 10, status: 1, decision_context: { title: "请确认" }, items } } };
  const page = nativePage({ messages: async function* () { yield { message_id: "pip-question", conversation_id: "pip-chat", content_blocks_v2: [block] }; } });
  let began = 0;
  page.document.querySelectorAll = () => items.map(item => {
    const onAction = async () => ({ handled: true, settleCard: true });
    const button: any = { innerText: item.text };
    button["__reactFiber$native-action"] = {
      memoizedProps: { items, onAction, onBeginOperation: async () => { began++; return true; }, onResolved: () => {} },
      return: { memoizedProps: { items, onAction }, return: { memoizedProps: { snapshot: { target: { chatId: "pip-chat" } } }, return: null } },
    };
    return button;
  });
  start(page, "pip-chat", "原任务", { mode: "task-bound" });
  for (let i = 0; i < 20 && !JSON.parse(page.window.__mab_doubao_result || "null")?.waitingForInput; i++) await new Promise(setImmediate);
  const waiting = JSON.parse(page.window.__mab_doubao_result || "null");
  assert.equal(waiting?.waitingForInput, true, JSON.stringify(waiting));
  assert.ok(waiting.interaction, JSON.stringify(waiting));
  const first = waiting.interaction;
  start(page, "pip-chat", "授权回答", { mode: "task-bound", response: {
    requestId: "original", interactionId: first.interactionId, revision: first.revision,
    sessionId: first.sessionId, optionId: first.options[1].optionId, responseId: "choice-one",
  } });
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  const result = JSON.parse(page.window.__mab_doubao_result);
  assert.equal(result.failed, undefined, JSON.stringify(result));
  assert.equal(result.waitingForInput, true, JSON.stringify(result));
  assert.equal(began, 1);
  assert.equal(result.interaction.options[0].label, "已操作完成");
});

test("豆包隐藏快速回复与普通推荐选项不会被误认为待答交互", async () => {
  const page = nativePage({ messages: async function* () {
    for (const [scene, status] of [[6, 2], [3, 1]]) yield { message_id: "suggestion", conversation_id: "question-chat", content_blocks_v2: [{ content: { quick_reply_block: { scene, status, items: [{ text: "旧选项", action_type: 1010 }] } } }] };
    yield { message_id: "done", conversation_id: "question-chat", content_blocks_v2: [{ content: { text_block: { text: "正常完成" } } }] };
  } });
  const result = await execute(page, "question-chat");
  assert.equal(result.reply, "正常完成");
  assert.equal(page.window.__mab_doubao_question, undefined);
  assert.equal(page.interactions.length, 0);
});

test("豆包插件完整调用先返回快速回复题目，下一条回答在同一绑定会话完成任务", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "quick-ask", conversation_id: "123", content_blocks_v2: [{ block_id: "binding-quick", content: { quickReplyBlock: {
      scene: "6", status: "1", decisionContext: { title: "是否继续生成 Word？" },
      items: [{ text: "继续", actionType: "1010", schemaPayload: '{"tool_call_id":"binding-call"}' }],
    } } }] };
    yield { message_id: "done", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "文档已完成" } } }] };
  } });
  const warnings: string[] = [];
  const client = new DoubaoCdpClient({ logger: { warn: message => warnings.push(message) } });
  client.connect = async () => {};
  (client as any).evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, document: { querySelector: () => ({ innerText: "" }) }, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const plugin = new DoubaoPlugin(client);
  await plugin.activate({ config: {} });
  const question = await plugin.handle({ task: "生成 Word", sessionId: "bridge-session" });
  assert.match(question.text, /是否继续生成 Word/);
  assert.match(question.text, /1\. 继续/);
  assert.equal(question.sessionId, "bridge-session");
  assert.ok(warnings.some(message => message.includes("等待用户选择") && message.includes("binding-quick")));
  const result = await plugin.handle({ task: "1", sessionId: question.sessionId });
  assert.equal(result.text, "文档已完成");
  assert.equal(result.sessionId, question.sessionId);
  assert.equal(page.sent.length, 1);
  assert.equal(page.interactions.length, 1);
});

test("豆包原生拒绝选择或需要桌面选择文件时返回具体原因并保留题目", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "quick-ask", conversation_id: "quick-chat", content_blocks_v2: [{ block_id: "reject-quick", content: { quick_reply_block: {
      scene: 6, status: 1, guide_text: "请选择目录", items: [{ text: "选择文件夹", action_type: 1013 }, { text: "继续", action_type: 1011 }],
    } } }] };
  } });
  start(page, "quick-chat");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  start(page, "quick-chat", "1");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /DOUBAO_INTERACTION_DESKTOP_REQUIRED.*选择文件夹.*1013/);
  assert.equal(page.window.__mab_doubao_question.id, "reject-quick");
  start(page, "quick-chat", "2");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /DOUBAO_INTERACTION_REJECTED/);
  assert.equal(page.window.__mab_doubao_controller.signal.aborted, false);
  assert.equal(page.sent.length, 1);
  page.window.__mab_doubao_controller.abort();
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.equal(page.window.__mab_doubao_question, undefined, "取消应释放等待订阅");
});

test("豆包快速回复提交异常包含阶段和交互编号，状态未知时不重复执行", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "quick-ask", conversation_id: "quick-chat", content_blocks_v2: [{ block_id: "unknown-quick", content: { quick_reply_block: {
      scene: 6, status: 1, items: [{ text: "允许", action_type: 1010 }],
    } } }] };
  } });
  let submissions = 0;
  page.modules.actions.actions[0].execute = async () => { submissions++; throw new Error("本地交互收据未收到"); };
  start(page, "quick-chat");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  start(page, "quick-chat", "1");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /DOUBAO_INTERACTION_SUBMIT_UNKNOWN.*unknown-quick.*1010.*本地交互收据未收到/);
  start(page, "quick-chat", "1");
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /DOUBAO_INTERACTION_RESULT_UNKNOWN/);
  assert.equal(submissions, 1);
  assert.equal(page.sent.length, 1);
  page.window.__mab_doubao_controller.abort();
});

test("豆包把原生选择题回传后，用户回答续原任务，不重发也不取消", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "ask", conversation_id: "question-chat", content_blocks_v2: [{ block_type: 10082, block_id: "q-block", content: { interaction_ask_block: {
      clarify_id: "clarify-1", status: 1, questions: [{ question_id: "where", title: "文件夹建在哪里？", type: 1, options: [{ option_id: "local", label: "本地电脑上", description: "Windows 本地" }, { option_id: "cloud", label: "云工作区" }] }],
    } } }] };
    await gate;
    yield { message_id: "done", conversation_id: "question-chat", content_blocks_v2: [{ content: { text_block: { text: "已按本地电脑选项继续原任务" } } }] };
  } });
  page.setOnInteraction(release);
  start(page, "question-chat");
  for (let i = 0; i < 100 && !page.window.__mab_doubao_result; i++) await new Promise(setImmediate);
  assert.ok(page.window.__mab_doubao_result, "不能等用户作答后才回传问题");
  const question = JSON.parse(page.window.__mab_doubao_result);
  assert.match(question.reply, /文件夹建在哪里/);
  assert.match(question.reply, /1.*本地电脑上/);
  assert.match(question.reply, /2.*云工作区/);
  const controller = page.window.__mab_doubao_controller;
  start(page, "another-chat", "1");
  for (let i = 0; i < 100 && !page.window.__mab_doubao_result; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /另一会话/);
  assert.equal(page.interactions.length, 0);
  start(page, "question-chat", "99");
  for (let i = 0; i < 100 && !page.window.__mab_doubao_result; i++) await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reply, /文件夹建在哪里/);
  assert.equal(page.interactions.length, 0);
  start(page, "question-chat", "1");
  for (let i = 0; i < 100 && !JSON.parse(page.window.__mab_doubao_result || "null")?.reply?.includes("已按"); i++) await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "已按本地电脑选项继续原任务");
  assert.equal(controller.signal.aborted, false);
  assert.equal(page.sent.length, 1);
  assert.equal(page.interactions.length, 1);
  assert.equal(page.interactions[0].interactionId, "clarify-1");
  const answer = JSON.parse(page.interactions[0].payload.interactionAskBlockJson);
  assert.equal(answer.status, 2);
  assert.deepEqual(answer.questions[0].answer.selected_option_ids, ["local"]);
  await page.window.__mab_doubao_read_artifacts(page.window.__mab_doubao_request_id);
});

async function execute(page: ReturnType<typeof nativePage>, conversationId = "peer-conversation") {
  start(page, conversationId);
  for (let i = 0; i < 100 && !page.window.__mab_doubao_result; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(page.window.__mab_doubao_result, "原生任务必须结束并返回结果");
  return JSON.parse(page.window.__mab_doubao_result);
}

function shortenAgentModeExports(page: ReturnType<typeof nativePage>, values = [{ Unknown: 0, MOA: 17, Chat: 21 }]) {
  for (const [index, mode] of values.entries()) {
    const id = index === 0 ? "enums" : "enums" + index;
    page.modules[id] = { xy: { ...mode, [mode.Unknown]: "Unknown", [mode.MOA]: "MOA", [mode.Chat]: "Chat" } };
    const factory = () => {};
    factory.toString = () => `(e={})[e.Unknown=${mode.Unknown}]="Unknown",e[e.MOA=${mode.MOA}]="MOA",e[e.Chat=${mode.Chat}]="Chat"`;
    page.factories[id] = factory;
    page.requireNative.m[id] = factory;
  }
}

test("豆包新版 AgentMode 改名后复用原生枚举，允许多个同值候选", async () => {
  const page = nativePage({ runtime: "new" });
  shortenAgentModeExports(page, [{ Unknown: 0, MOA: 17, Chat: 21 }, { Unknown: 0, MOA: 17, Chat: 21 }]);
  assert.equal((await execute(page)).ok, true);
  assert.equal(page.sent.length, 1);
  assert.equal(page.sent[0].messages[0].ext.agent_mode, "17");
});

test("豆包新版 AgentMode 候选值冲突时拒绝发送", async () => {
  for (const conflict of [{ Unknown: 0, MOA: 18, Chat: 21 }, { Unknown: 0, MOA: 17, Chat: 22 }]) {
    const page = nativePage({ runtime: "new" });
    shortenAgentModeExports(page, [{ Unknown: 0, MOA: 17, Chat: 21 }, conflict]);
    const result = await execute(page);
    assert.equal(result.failed, true);
    assert.match(result.reason, /AgentMode.*冲突/);
    assert.equal(page.sent.length, 0);
  }
});

test("豆包新版 AgentMode 结构不完整时拒绝发送", async () => {
  const page = nativePage({ runtime: "new" });
  shortenAgentModeExports(page);
  delete page.modules.enums.xy[17];
  const result = await execute(page);
  assert.equal(result.failed, true);
  assert.match(result.reason, /AgentMode/);
  assert.equal(page.sent.length, 0);
});

for (const [apiShape, label] of [["legacy", "旧版具名"], ["short", "新版缩短"], ["ambiguous", "多实例歧义"], ["incomplete", "方法不完整"], ["unrelated", "无关端点"]] as const) {
  test(`豆包${label}交互服务导出只在用户明确选择且收到原生收据后同步`, async () => {
    const uploads: any[] = [];
    const page = nativePage({ messages: async function* () {
      yield { message_id: "ask", conversation_id: "question-chat", content_blocks_v2: [{ content: { interaction_ask_block: {
        clarify_id: "short-service-question", status: 1, questions: [{ question_id: "where", title: "请选择保存位置", options: [{ option_id: "local", label: "本地电脑" }] }],
      } } }] };
      yield { message_id: "done", conversation_id: "question-chat", content_blocks_v2: [{ content: { text_block: { text: "已继续原任务" } } }] };
    } });
    const api: Record<string, unknown> = {
      AGWUploadAskHumanResult: async (value: any) => { assert.equal(page.interactions.length, 1, "本地原生收据必须先于服务端同步"); uploads.push(value); },
      AGWUploadAskHumanWarnResult: async () => {}, AGWUploadToolCallResult: async () => {},
    };
    if (apiShape === "legacy") page.modules.interactionApi.officeToolLocalhubFacadeApiService = api;
    else {
      page.factories.interactionApi.toString = () => apiShape === "unrelated" ? 'initApiService("otherFacade",g.A)' : '(0,i.initApiService)("officeToolLocalhubFacade",g.A)';
      page.modules.interactionApi = apiShape === "ambiguous" ? { Go: api, other: { ...api } } : { Go: api };
      if (apiShape === "incomplete") delete api.AGWUploadAskHumanWarnResult;
    }
    const waiting = await execute(page, "question-chat");
    assert.equal(waiting.waitingForInput, true);
    assert.equal(page.interactions.length, 0, "不能替用户自动选择");
    assert.equal(uploads.length, 0, "不能在用户选择前同步答案");
    start(page, "question-chat", "99");
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.equal(page.interactions.length, 0);
    assert.equal(uploads.length, 0);
    start(page, "question-chat", "1");
    for (let i = 0; i < 100 && !JSON.parse(page.window.__mab_doubao_result || "null")?.reply?.includes("已继续"); i++) await new Promise(setImmediate);
    assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "已继续原任务");
    assert.equal(page.interactions.length, 1);
    assert.equal(page.sent.length, 1);
    assert.equal(uploads.length, apiShape === "legacy" || apiShape === "short" ? 1 : 0);
    if (uploads.length) {
      assert.equal(uploads[0].ask_human_result.tool_call_id, "short-service-question");
      const answer = JSON.parse(uploads[0].ask_human_result.InteractionAsk.interaction_ask_block_json);
      assert.deepEqual(answer.questions[0].answer.selected_option_ids, ["local"]);
    }
  });
}

test("豆包本地电脑请求使用原生模式、工作区、授权和伙伴，并通过原生发送链返回结果", async () => {
  const page = nativePage();
  const result = await execute(page);
  assert.equal(result.ok, true);
  assert.equal(result.reply, "命令已执行");
  assert.equal(result.conversationId, "real-conversation");
  assert.equal(page.window.__mab_doubao_progress.requestId, result.requestId);
  assert.equal(page.window.__mab_doubao_progress.sequence, 2);
  assert.equal(new URL(page.window.__mab_doubao_request_url).origin, "https://www.doubao.com");
  assert.equal(page.window.__mab_doubao_controller.signal.aborted, false);
  assert.equal(page.sent.length, 1);
  const message = page.sent[0].messages[0];
  assert.equal(message.conversation_id, "peer-conversation");
  assert.equal(message.ext.agent_mode, "17");
  assert.equal(message.ext.use_deep_think, "9");
  const general = JSON.parse(message.ext.general_task_param);
  assert.equal(general.runtime_type, 27);
  assert.equal(general.client_option.workspace, "workspace:peer-conversation");
  assert.equal(general.client_option.sandbox_env_id, "native-env");
  assert.equal(general.client_option.sandbox_auth_type, 41);
  assert.equal(general.agent_task_param.workspace, "workspace:peer-conversation");
  assert.equal(JSON.parse(message.ext.connector_info_list)[0].connector_id, "native-lark");
  assert.deepEqual(JSON.parse(message.ext.mention_plugin_list), ["feishu"]);
});

test("豆包本地电脑支持混淆后的消息构造器导出", async () => {
  const page = nativePage({ factoryMarkers: { message: "local_message_id unique_id user_type create_time content_blocks_v2 create_from sse-stream" } });
  page.modules.message.cW = page.modules.message.createSendMessage;
  delete page.modules.message.createSendMessage;

  const result = await execute(page);
  assert.equal(result.ok, true);
  assert.equal(page.sent.length, 1);
  assert.equal(page.sent[0].messages[0].conversation_id, "peer-conversation");
});

test("豆包本地电脑按导出成员识别发送函数，不依赖打包器函数格式", async () => {
  for (const messageFactoryMarker of [
    '"createSendMessage":()=>',
    "createSendMessage: () =>",
    "createSendMessage:function(e){return e}",
    "createSendMessage(e){return e}",
    "exports.createSendMessage=function(e){return e}",
  ]) {
    const page = nativePage({ factoryMarkers: { message: messageFactoryMarker } });
    const result = await execute(page);
    assert.equal(result.ok, true, messageFactoryMarker);
    assert.equal(page.sent.length, 1, messageFactoryMarker);
  }
});

test("豆包具名原生接口兼容引号、空白和不同导出语法", async () => {
  const page = nativePage({ factoryMarkers: {
    environment: 'return { "sandboxEnvironmentController" : () => environment}',
    enums: "'AgentMode': function(){return mode}",
    task: "exports.buildGeneralAgentCompletionTaskParam = function(){}",
    connector: "return { getFeishuConnectorEnabledForConversation(scope){return scope}}",
  } });
  const result = await execute(page);
  assert.equal(result.ok, true);
  assert.equal(page.sent.length, 1);
  assert.equal(page.sent[0].messages[0].ext.agent_mode, "17");
});

test("豆包初始化期间延迟注册的消息模块可以被发现", async () => {
  let page: ReturnType<typeof nativePage>;
  page = nativePage({ onEnvironmentQuery: () => {
    const factory = () => {};
    factory.toString = () => '"createSendMessage": (value) => value';
    page.factories.message = factory;
    page.requireNative.m.message = factory;
  } });
  delete page.factories.message;
  delete page.requireNative.m.message;
  assert.equal((await execute(page)).ok, true);
  assert.equal(page.sent.length, 1);
});

test("豆包消息模块仅登记在运行时模块表中时仍可发送", async () => {
  const page = nativePage();
  delete page.factories.message;
  assert.equal((await execute(page)).ok, true);
  assert.equal(page.sent.length, 1);
});

test("豆包消息工厂缺失或导出不是函数时拒绝发送", async () => {
  for (const missing of [true, false]) {
    const page = nativePage();
    if (missing) { delete page.factories.message; delete page.requireNative.m.message; }
    else page.modules.message.createSendMessage = {};
    const result = await execute(page);
    assert.equal(result.failed, true);
    assert.match(result.reason, /createSendMessage/);
    assert.equal(page.sent.length, 0);
  }
});

test("豆包未开通任务模式、环境未就绪或缺少授权时拒绝发送，不能降为纯聊天", async () => {
  for (const options of [{ ready: false }, { mode: false }, { authorization: false }]) {
    const page = nativePage(options);
    const result = await execute(page);
    assert.equal(result.failed, true);
    assert.equal(page.sent.length, 0);
    assert.match(result.reason, /本地电脑|任务模式|授权/);
  }
});

test("豆包新会话沿用独立临时会话标识，初始化本地电脑参数", async () => {
  const page = nativePage();
  const result = await execute(page, "");
  assert.equal(result.ok, true);
  const message = page.sent[0].messages[0];
  assert.equal(message.conversation_id, undefined);
  assert.match(message.local_conversation_id, /^local_/);
  assert.ok(JSON.parse(message.ext.conversation_init_ext).agent_task_param);
});

test("豆包原生发送失败必须报错，不能将收到的中间文字当作成功", async () => {
  const page = nativePage({ failure: true });
  assert.equal((await execute(page)).failed, true);
});

test("豆包本地电脑中止终态不能伪装成成功", async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "answer", conversation_id: "broken", content_blocks_v2: [{ content: { text_block: { text: "只完成第一步" } } }], final_status: { session: "Broken" } };
  } });
  const result = await execute(page, "broken");
  assert.equal(result.failed, true);
  assert.match(result.reason, /中止/);
});

test("豆包本地电脑等待工具返回的异步视频并通过原生消息列表读取", async () => {
  const page = nativePage({
    messages: async function* (value) {
      yield { ...value.messages[0], message_id: "question", conversation_id: "video-conversation" };
      yield { message_id: "answer", conversation_id: "video-conversation", content_blocks_v2: [{ content: { text_block: { text: "已提交视频" } } }], ext: { has_video_gen: "1" } };
    },
    historyMessages: [{ message_id: "video-message", conversation_id: "video-conversation", reply_id: "question", content_blocks_v2: [{ block_type: 2074, is_finish: true, content: { creation_block: { creations: [{ video: { status: 3, vid: "async-video" } }] } } }] }],
  });
  const result = await execute(page);
  assert.equal(result.pending, true);
  const media = await page.window.__mab_doubao_read_artifacts(page.window.__mab_doubao_request_id);
  assert.equal(media.pending, false);
  assert.equal(media.artifacts[0].vid, "async-video");
});

test("豆包本地电脑旧请求晚结束时不覆盖其他 peer 的正文与会话", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const page = nativePage({ messages: async function* (value) {
    const id = value.messages[0].conversation_id;
    if (id === "first") await gate;
    yield { message_id: id, conversation_id: id, content_blocks_v2: [{ content: { text_block: { text: id } } }] };
  } });
  start(page, "first");
  for (let i = 0; i < 100 && page.sent.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await execute(page, "second")).reply, "second");
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "second");
  assert.equal(JSON.parse(page.window.__mab_doubao_result).conversationId, "second");
});

test("豆包旧请求迟到时不能覆盖新请求的异步产物读取器", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const page = nativePage({
    messages: async function* (value) {
      const id = value.messages[0].conversation_id;
      if (id === "first") await gate;
      yield { message_id: id, conversation_id: id, reply_id: "question-" + id, content_blocks_v2: [{ content: { text_block: { text: "已提交" } } }], ext: { has_video_gen: "1" } };
    },
    historyMessages: [{ message_id: "second-video", conversation_id: "second", reply_id: "question-second", content_blocks_v2: [{ block_type: 2074, is_finish: true, content: { creation_block: { creations: [{ video: { status: 3, vid: "second-video" } }] } } }] }],
  });
  start(page, "first");
  for (let i = 0; i < 100 && page.sent.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
  start(page, "second");
  for (let i = 0; i < 100 && !page.window.__mab_doubao_result; i++) await new Promise(resolve => setImmediate(resolve));
  release();
  await new Promise(resolve => setImmediate(resolve));
  const media = await page.window.__mab_doubao_read_artifacts(page.window.__mab_doubao_request_id);
  assert.equal(media.artifacts[0].vid, "second-video");
});

test("豆包默认客户端通过原生发送链解析文件 URI、视频 VID 和图片", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=", "base64");
  const video = Buffer.from([0,0,0,12,102,116,121,112,0,0,0,0]);
  const imageUrl = "https://p1-flow-imagex-sign.byteimg.com/image.png";
  const videoUrl = "https://v1-vdl.doubao.com/video.mp4";
  const fileUrl = "https://p1-flow-sign.byteimg.com/file.txt";
  const page = nativePage({ messages: async function* () {
    yield { message_id: "answer", conversation_id: "media-conversation", content_blocks_v2: [
      { block_type: 2074, is_finish: true, content: { creation_block: { creations: [
        { image: { status: 2, image_ori: { url: imageUrl } } }, { video: { status: 3, vid: "native-video" } },
      ] } } },
      { block_type: 10020, is_finish: true, content: { file_block: { name: "结果.txt", uri: "native-file" } } },
    ] };
  } });
  const urls: string[] = [];
  const context = { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" }, fetch: async (url: string, options: any) => {
    assert.equal(options.signal.aborted, false);
    urls.push(new URL(url).pathname);
    return new Response(JSON.stringify({ code: 0, data: url.includes("get_play_info") ? { play_infos: [{ main: videoUrl }] } : { file_urls: [{ uri: "native-file", main_url: fileUrl }] } }));
  } };
  const client = new DoubaoCdpClient({ timeoutMs: 5000, fetchImpl: async input => {
    const url = String(input);
    return new Response(url === imageUrl ? png : url === videoUrl ? video : Buffer.from("文件内容"), { headers: { "content-type": url === imageUrl ? "image/png" : url === videoUrl ? "video/mp4" : "text/plain" } });
  } }) as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, context);
  const result = await client.complete("生成产物", undefined, undefined, "");
  assert.equal(result.sessionId, "media-conversation");
  assert.equal(result.attachments.length, 3);
  assert.equal(result.images.length, 1);
  assert.equal(result.attachments[2].filename, "结果.txt");
  assert.deepEqual(urls, ["/samantha/video/get_play_info", "/alice/message/get_file_url"]);
});

test("豆包执行结束前透传正文增量，隐藏内容不回传且最终保留完整结果", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [
      { block_type: 10001, content: { text_block: { text: "内部思考" } } },
      { control_info: { is_visible: false }, content: { text_block: { text: "隐藏正文" } } },
      { parent_id: "tool", content: { text_block: { text: "工具参数" } } },
      { block_type: 10000, content: { text_block: { text: "第一段。\n\n" }, reasoning_block: { text_block: { text: "嵌套思考" } } } },
    ] };
    await new Promise(resolve => setTimeout(resolve, 3000));
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ block_type: 10000, content: { text_block: { text: "第一段。\n\n第二段。" } } }] };
  } });
  const client = new DoubaoCdpClient() as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const messages: string[] = [];
  let finished = false;
  const running = client.complete("只输出正文", undefined, undefined, "123", undefined, async (text: string, options: any) => { assert.equal(options?.delta, true); messages.push(text); });
  void running.then(() => { finished = true; });
  await new Promise(setImmediate);
  t.mock.timers.tick(1000); await new Promise(setImmediate);
  assert.equal(finished, false);
  assert.deepEqual(messages, ["第一段。"]);
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(1000); await new Promise(setImmediate); }
  assert.equal((await running).text, "第一段。\n\n第二段。");
  assert.equal(messages.join(""), "第一段。\n\n第二段。");
});

test("豆包中继回传失败仍等待原任务结束，不让后续请求取消执行中的任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "执行中" } } }] };
    await new Promise(resolve => setTimeout(resolve, 3000));
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "执行中，已完成" } } }] };
  } });
  const client = new DoubaoCdpClient() as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  let failed = false;
  const first = client.complete("请求甲", undefined, undefined, "123", undefined, async () => { throw Error("回传失败"); }).catch((e: Error) => { failed = true; assert.match(e.message, /回传失败/); });
  const second = client.complete("请求乙", undefined, undefined, "123");
  await new Promise(setImmediate); t.mock.timers.tick(1000); await new Promise(setImmediate);
  assert.equal(failed, false);
  assert.equal(page.sent.length, 1);
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(1000); await new Promise(setImmediate); }
  await first; await second;
  assert.equal(failed, true); assert.equal(page.sent.length, 2);
});

test("豆包流式正文后交回问题，用户续答不重复前一轮正文", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "前文" } } }] };
    await new Promise(resolve => setTimeout(resolve, 2000));
    yield { message_id: "ask", conversation_id: "123", content_blocks_v2: [{ content: { interaction_ask_block: { clarify_id: "stream-ask", status: 1, questions: [{ question_id: "continue", title: "是否继续", options: [{ option_id: "yes", label: "继续" }] }] } } }] };
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "前文\n\n已继续" } } }] };
  } });
  const client = new DoubaoCdpClient() as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const firstMessages: string[] = [], nextMessages: string[] = [];
  const first = client.complete("请求", undefined, undefined, "123", undefined, async (text: string) => { firstMessages.push(text); });
  for (let i = 0; i < 3; i++) { await new Promise(setImmediate); t.mock.timers.tick(1000); }
  const question = await first;
  assert.deepEqual(firstMessages, ["前文"]); assert.match(question.text, /^前文\n\n是否继续/);
  const next = client.complete("继续", undefined, undefined, "123", undefined, async (text: string) => { nextMessages.push(text); });
  for (let i = 0; i < 3; i++) { await new Promise(setImmediate); t.mock.timers.tick(1000); }
  assert.equal((await next).text, "已继续"); assert.equal(nextMessages.join(""), "已继续");
  assert.equal(page.sent.length, 1, "回答只恢复原订阅，不提交新任务");
});

test("豆包在首次轮询前交回问题也保留此前可见正文", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = nativePage({ messages: async function* () {
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "快速前文" } } }] };
    yield { message_id: "ask", conversation_id: "123", content_blocks_v2: [{ content: { interaction_ask_block: { clarify_id: "fast-ask", status: 1, questions: [{ question_id: "continue", title: "是否继续", options: [{ option_id: "yes", label: "继续" }] }] } } }] };
  } });
  const client = new DoubaoCdpClient() as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const running = client.complete("请求", undefined, undefined, "123");
  await new Promise(setImmediate); t.mock.timers.tick(1000); await new Promise(setImmediate);
  assert.match((await running).text, /^快速前文\n\n是否继续/);
});

test("豆包正文与提示词同前缀时不提前回传回声，最终只清洗一次", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const [prompt, raw, expected] of [["嗯", "嗯嗯，知道了。", "嗯，知道了。"], ["你好", "你好，世界。", "，世界。"]]) {
    const page = nativePage({ messages: async function* () {
      yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: prompt } } }] };
      await new Promise(resolve => setTimeout(resolve, 2000));
      yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: raw } } }] };
    } });
    const client = new DoubaoCdpClient() as any;
    client.connect = async () => {};
    client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
    const messages: string[] = [];
    const running = client.complete(prompt, undefined, undefined, "123", undefined, async (text: string) => { messages.push(text); });
    for (let i = 0; i < 4; i++) { await new Promise(setImmediate); t.mock.timers.tick(1000); }
    assert.equal((await running).text, expected);
    assert.equal(messages.join(""), expected);
  }
});

for (const [choice, actionType] of [["允许一次", 1010], ["拒绝", 1011]] as const) test(`豆包终端下载原生授权将${choice}作为结构化回答恢复原任务`, async () => {
  const page = nativePage({ messages: async function* () {
    yield { message_id: "download-ask", conversation_id: "123", content_blocks_v2: [{ block_id: "terminal.sandbox_auth", content: { quick_reply_block: {
      scene: 6, status: 0, decision_context: { title: "终端请求下载 MP4 到本地", content: "是否允许此操作？" },
      items: [{ text: "允许一次", action_type: 1010, schema_payload: '{"tool_call_id":"download-mp4"}' }, { text: "拒绝", action_type: 1011, schema_payload: '{"tool_call_id":"download-mp4"}' }],
    } } }] };
    yield { message_id: "done", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "原任务已处理授权回答" } } }] };
  } });
  page.modules.actions.actions.find((action: any) => action.type === actionType).execute = async (context: any) => { page.interactions.push(context); return { completed: true }; };
  start(page, "123", "下载验收", { mode: "task-bound" }); await new Promise(setImmediate);
  const interaction = JSON.parse(page.window.__mab_doubao_result).interaction;
  assert.match(interaction.prompt, /终端请求下载 MP4 到本地/);
  assert.deepEqual(interaction.options.map((option: any) => option.label), ["允许一次", "拒绝"]);
  assert.equal(page.interactions.length, 0);
  const response = { requestId: "download", interactionId: interaction.interactionId, revision: interaction.revision,
    sessionId: interaction.sessionId, optionId: interaction.options.find((option: any) => option.label === choice).optionId, responseId: "download-choice" };
  start(page, "123", "授权回答", { mode: "task-bound", response }); await new Promise(setImmediate);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "原任务已处理授权回答");
  assert.equal(page.interactions.length, 1); assert.equal(page.interactions[0].schemaPayload.parsed.tool_call_id, "download-mp4");
  start(page, "123", "授权回答", { mode: "task-bound", response }); await new Promise(setImmediate);
  assert.match(JSON.parse(page.window.__mab_doubao_result).reason, /失效|不存在|已处理/);
  assert.equal(page.interactions.length, 1); assert.equal(page.sent.length, 1);
});


test("豆包取消失败与自然完成竞争时保留真实终态", async () => {
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const page = nativePage({ cancel: async () => { release(); await new Promise(setImmediate); throw new Error("取消接口失败"); }, messages: async function* () {
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: "完整结果" } } }] };
    started(); await gate;
  } });
  start(page, "123"); await entered;
  await assert.rejects(page.window.__mab_doubao_interrupt(page.window.__mab_doubao_request_id), /取消接口失败/);
  assert.equal(JSON.parse(page.window.__mab_doubao_result).reply, "完整结果");
  assert.equal(page.window.__mab_doubao_controller.signal.aborted, false);
});

test("豆包客户端真正中断当前生成，补充沿用原生会话且不取消后续任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let round = 0, cancelled = 0;
  const page = nativePage({ cancel: () => { cancelled++; release(); }, messages: async function* () {
    yield { message_id: "answer", conversation_id: "123", content_blocks_v2: [{ content: { text_block: { text: ++round === 1 ? "部分正文" : "已按补充继续" } } }] };
    if (round === 1) { started(); await gate; }
  } });
  const client = new DoubaoCdpClient() as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
  const first = client.complete("原任务", undefined, undefined, "");
  await entered;
  try {
    assert.equal((await client.interrupt()).sessionId, "123");
    t.mock.timers.tick(1000); await new Promise(setImmediate);
    const stopped = await first;
    assert.equal(stopped.sessionId, "123"); assert.match(stopped.text, /^部分正文/);
    assert.deepEqual(await client.interrupt(), { sessionId: "123", interrupted: false });
    const next = client.complete("纠正：按第二种方案", undefined, undefined, stopped.sessionId);
    await new Promise(setImmediate); t.mock.timers.tick(1000); await new Promise(setImmediate);
    assert.equal((await next).sessionId, "123");
    assert.equal(page.sent.length, 2); assert.equal(cancelled, 1);
    assert.match(JSON.stringify(page.sent[1].messages), /纠正：按第二种方案/);
  } finally { release(); }
});

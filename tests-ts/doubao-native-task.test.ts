import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { buildLocalComputerInjection, DoubaoCdpClient, requestBody } from "../src-ts/plugins/doubao/cdp-client";

function nativePage(options: { ready?: boolean; mode?: boolean; authorization?: boolean; failure?: boolean; factoryMarkers?: Record<string, string>; onEnvironmentQuery?: () => void; messages?: (value: any) => AsyncGenerator<any>; historyMessages?: any[] } = {}) {
  const sent: any[] = [];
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
    service: { get: async function get() {
      return { getMessageService: async () => ({ sendMessage(value: any) {
        sent.push(value);
        return { cancel() {}, subscribe: () => options.messages ? options.messages(value) : (async function* () {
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
  const window: any = { "@flow-web/desktop:stable": chunks };
  return { sent, interactions, setOnInteraction: (callback: () => void) => { onInteraction = callback; }, window, modules, factories, requireNative };
}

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

function start(page: ReturnType<typeof nativePage>, conversationId: string, text = "请执行命令") {
  runInNewContext(buildLocalComputerInjection(requestBody(text, conversationId, "bot", ["feishu"], [], "local-computer")), { window: page.window, Map, Set, JSON, Date, Error, AbortController, URL, performance: { getEntriesByType: () => [] }, navigator: { userAgent: "" } });
}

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

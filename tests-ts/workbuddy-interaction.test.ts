import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

for (const changed of ["none", "detached", "question"]) test(`WorkBuddy 新版问题浮层读取选项并提交用户选择：${changed === "none" ? "取消不会误选继续" : changed === "question" ? "题目变化不提交" : "浮层变化不提交"}`, async () => {
  const client = new WorkbuddyCdpClient() as any;
  const prompt = "生成图片将消耗约 5–10 积分，是否继续？";
  let title = prompt;
  let selected = 0, submitted = -1, optionClicks = 0;
  const root = {
    isConnected: true, matches: (selector: string) => selector.includes('_questionFloating_'),
    querySelector: (selector: string) => selector.includes('_title_') ? { innerText: title }
      : selector.includes('_pageInfo_') ? { textContent: '1/1' }
      : selector.includes('发送') ? { disabled: false, getAttribute: () => null, click: () => { submitted = selected; } } : undefined,
  };
  const options = ['继续生成', '取消'].map((label, index) => ({
    innerText: `${index + 1}\n${label}`, disabled: false,
    get className() { return `_optionItem_fixture ${selected === index ? '_selected_fixture' : ''}`; },
    getAttribute: () => null,
    closest: (selector: string) => selector.startsWith('.cr-agent') ? undefined : root,
    click: () => { optionClicks++; selected = index; },
  }));
  client.layoutConversationState = () => "'match'";
  client.layoutConversationMatches = () => 'true';
  client.conversationState = async () => 'match';
  client.evaluate = async (script: string) => runInNewContext(script, {
    document: { querySelectorAll: (selector: string) => selector.includes('_questionFloating_') && selector.includes('[role="button"]') ? options : [] },
    requestAnimationFrame: (callback: () => void) => { if (changed === "detached") root.isConnected = false; if (changed === "question") title = "另一条任务的积分确认"; callback(); },
  });
  const interaction = await client.readInteraction('native-task');
  assert.ok(interaction, '必须识别 role=button 的问题选项');
  assert.equal(interaction.prompt, prompt);
  assert.deepEqual(Array.from(interaction.options), ['继续生成', '取消']);
  const snapshot = { interactionId: 'question', revision: 'revision', sessionId: 'native-task', prompt,
    options: [{ optionId: 'yes', label: '继续生成' }, { optionId: 'no', label: '取消' }] };
  client.pendingInteraction = { ...interaction, snapshot, sessionId: 'logical-task', taskBound: true };
  client.waitForReply = async () => ({ text: '已取消本次生成' });
  const response = { requestId: 'original-task', interactionId: 'question', revision: 'revision', sessionId: 'native-task', optionId: 'no', responseId: 'response' };
  if (changed !== "none") await assert.rejects(client.respondInteraction(response, 'logical-task'), /变化|不可用|未确认/);
  else assert.equal((await client.respondInteraction(response, 'logical-task')).text, '已取消本次生成');
  assert.equal(optionClicks, 1);
  assert.equal(submitted, changed !== "none" ? -1 : 1);
});

for (const state of [
  { name: "原任务完成", conversationId: "native-task", messageId: "native-message", finished: true, cleared: true },
  { name: "浮层原消息完成", conversationId: "native-task", messageId: "native-message", finished: true, overlay: true, cleared: true },
  { name: "原任务未完成", conversationId: "native-task", messageId: "native-message", finished: false },
  { name: "仍待确认", conversationId: "native-task", messageId: "native-message", finished: true, waiting: true },
  { name: "仍在生成", conversationId: "native-task", messageId: "native-message", finished: true, generating: true },
  { name: "其它任务完成", conversationId: "other-task", messageId: "native-message", finished: true },
  { name: "其它消息完成", conversationId: "native-task", messageId: "other-message", finished: true },
]) test(`WorkBuddy 桌面直接处理确认后复核缓存：${state.name}`, async () => {
  const client = new WorkbuddyCdpClient() as any;
  client.pendingInteraction = {
    sessionId: "logical-task", prompt: "确认消耗积分？", options: ["确认", "拒绝"],
    ...(state.overlay ? {} : { messageId: "native-message" }), continuationMessageId: "native-message",
    snapshot: { sessionId: "native-task" }, taskBound: true,
  };
  const message = {
    getAttribute: () => state.messageId,
    querySelector: () => state.finished ? {} : null,
  };
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]"
      ? [{ className: "_selected_", getAttribute: () => state.conversationId }]
      : selector === ".cr-agent[data-message-id]" ? [message] : [],
    querySelector: (selector: string) => selector.includes("pending-sandbox-panel")
      ? state.waiting ? {} : null
      : selector.includes('aria-label="停止"') && state.generating ? {} : null,
  } });
  await client.historyAvailability();
  assert.equal(client.pendingInteractionSessionId(), state.cleared ? undefined : "logical-task");
});

test("WorkBuddy 浮层确认没有消息祖先时仍可点击，只续读原消息的新增正文", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const prompt = "确认消费积分生成视频？";
  let visible = true, clicks = 0, text = "旧任务的历史回复";
  const root = { innerText: prompt + "\n1. 确认\n2. 拒绝" };
  const options = ["1. 确认", "2. 拒绝"].map(innerText => ({ innerText, disabled: false,
    getAttribute: () => null, closest: (selector: string) => selector.startsWith(".cr-agent") ? undefined : root,
    click: () => { clicks++; visible = false; } }));
  client.conversationState = async () => "match";
  client.layoutConversationState = () => "'match'";
  client.layoutConversationMatches = () => "true";
  client.readArtifacts = async () => [];
  client.evaluate = async (script: string) => {
    if (script.includes("finished:")) return JSON.stringify([{ id: "old-message", text, finished: true }]);
    if (script.includes("element.getAttribute('data-message-id')")) return '["old-message"]';
    return runInNewContext(script, { document: { querySelectorAll: () => visible ? options : [] } });
  };
  const pending = client.waitForReply(new Set(["old-message"]), 5000, undefined, undefined, "logical-task", undefined, undefined, "native-task", undefined, true);
  await flush(); t.mock.timers.tick(1000); await flush();
  const result = await pending;
  assert.ok(result.interaction);
  assert.equal(result.text.includes("旧任务的历史回复"), false);
  const response = { requestId: "original-task", interactionId: result.interaction.interactionId, revision: result.interaction.revision,
    sessionId: result.interaction.sessionId, optionId: result.interaction.options[0].optionId, responseId: "response-one" };
  await assert.rejects(client.respondInteraction({ ...response, revision: "stale" }, "logical-task"), /版本不一致/);
  root.innerText = "变化后的确认\n1. 确认\n2. 拒绝";
  await assert.rejects(client.respondInteraction(response, "logical-task"), /变化|过期/);
  assert.equal(clicks, 0);
  root.innerText = prompt + "\n1. 确认\n2. 拒绝";
  let completed = false;
  const continued = client.respondInteraction(response, "logical-task").then((value: unknown) => { completed = true; return value; });
  void continued.catch(() => {});
  await flush();
  assert.equal(clicks, 1);
  t.mock.timers.tick(1000); await flush();
  assert.equal(completed, false, "确认后原消息尚未变化，不能交付历史正文");
  text = "视频已生成";
  t.mock.timers.tick(1000); await flush();
  assert.deepEqual(await continued, { text: "视频已生成" });
  await assert.rejects(client.respondInteraction(response, "logical-task"), /已处理|待确认/);
  assert.equal(clicks, 1);
});

test("WorkBuddy 结构化确认绑定原任务、版本与原生选项，重复或过期确认不点击", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  let current = { prompt: "确认开始生成视频？", options: ["确认", "拒绝"], messageId: "native-message", initialText: "视频已准备" };
  let clicks = 0;
  client.conversationId = async () => "native-task";
  client.conversationState = async () => "match";
  client.readInteraction = async () => current;
  client.readArtifacts = async () => [];
  client.evaluate = async (script: string) => {
    if (script.includes("option.click")) { clicks++; return true; }
    return JSON.stringify([{ id: "native-message", text: "视频已准备", finished: false }]);
  };
  const pending = client.waitForReply(new Set(), 5000, undefined, undefined, "logical-topic", undefined, undefined, "native-task");
  t.mock.timers.tick(1000); await flush();
  const result = await pending;
  assert.ok(result.interaction, "待确认结果必须携带结构化快照");
  assert.equal(result.interaction.sessionId, "native-task");
  assert.deepEqual(result.interaction.options.map((option: any) => [option.label, option.kind]), [["确认", undefined], ["拒绝", undefined]]);
  const response = { requestId: "original-request", interactionId: result.interaction.interactionId, revision: result.interaction.revision, sessionId: result.interaction.sessionId, optionId: result.interaction.options[0].optionId, responseId: "response-one" };
  await assert.rejects(client.respondInteraction({ ...response, revision: "stale" }, "logical-topic"), /过期|不一致/);
  await assert.rejects(client.respondInteraction(response, "other-topic"), /会话|不一致/);
  current = { ...current, options: ["拒绝", "确认"] };
  await assert.rejects(client.respondInteraction(response, "logical-topic"), /变化|过期/);
  assert.equal(clicks, 0);
  current = { ...current, options: ["确认", "拒绝"] };
  client.waitForReply = async () => ({ text: "视频已生成" });
  assert.deepEqual(await client.respondInteraction(response, "logical-topic"), { text: "视频已生成" });
  assert.equal(clicks, 1);
  await assert.rejects(client.respondInteraction(response, "logical-topic"), /处理|待确认|未知/);
  assert.equal(clicks, 1);
});


for (const overlay of [false, true]) for (const change of ["none", "options", "message"]) test(`WorkBuddy ${overlay ? "浮层" : "消息内"}点击时原子复核 DOM：${change === "none" ? "原选项只点击一次" : change === "options" ? "选项变化不点击" : "消息身份变化不点击"}`, async () => {
  const client = new WorkbuddyCdpClient() as any;
  const snapshot = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-task", prompt: "确认开始视频？", options: [{ optionId: "native-yes", label: "确认" }, { optionId: "native-no", label: "拒绝" }] };
  const pending = { prompt: snapshot.prompt, options: ["确认", "拒绝"], messageId: overlay ? undefined : "native-message", initialText: "素材已准备", sessionId: "logical-task", snapshot, taskBound: true };
  client.pendingInteraction = pending;
  client.conversationState = async () => "match";
  client.layoutConversationMatches = () => "true";
  client.readInteraction = async () => ({ prompt: pending.prompt, options: pending.options, messageId: pending.messageId });
  client.waitForReply = async () => ({ text: "生成完成" });
  let clicks = 0;
  const message = change === "message" ? overlay ? { getAttribute: () => "new-message", querySelector: () => null } : undefined : overlay ? undefined : { getAttribute: () => "native-message", querySelector: () => null };
  const root = { innerText: snapshot.prompt + "\n1. 确认\n2. 拒绝" };
  const options = [change === "options" ? "1. 已变化" : "1. 确认", "2. 拒绝"].map(innerText => ({ innerText, disabled: false,
    getAttribute: () => null, closest: (selector: string) => selector.startsWith(".cr-agent") ? message : root, click: () => { clicks++; } }));
  client.evaluate = async (script: string) => script.includes("option.click")
    ? runInNewContext(script, { document: { querySelectorAll: () => options } }) : JSON.stringify(["native-message"]);
  const response = { requestId: "original-task", interactionId: snapshot.interactionId, revision: snapshot.revision, sessionId: snapshot.sessionId, optionId: "native-yes", responseId: "response-one" };
  if (change !== "none") { await assert.rejects(client.respondInteraction(response, "logical-task"), /变化|不可用|未确认/); assert.equal(clicks, 0); }
  else { assert.equal((await client.respondInteraction(response, "logical-task")).text, "生成完成"); assert.equal(clicks, 1); }
  await assert.rejects(client.respondInteraction(response, "logical-task"), /处理|待确认|不一致/);
});

function sandboxFixture() {
  const native = { id: "sandbox-one", category: "sandbox", options: [
    { optionId: "allow_once", kind: "allow_once" },
    { optionId: "allow_always", kind: "allow_always" },
    { optionId: "reject_once", kind: "reject_once" },
  ] };
  let clicks: string[] = [];
  const header = "访问本地 ComfyUI\n网址：http://192.168.31.239:8188\n当前命令：curl 本地服务";
  const root = {
    innerText: header + "\n1\n允许\n2\n本次会话内始终允许同类操作\n3\n拒绝\n开启完全访问",
    __reactFiberTest: { return: { memoizedProps: { pending: native } } },
    matches: (selector: string) => selector.includes("pending-sandbox-panel"),
    querySelector: (selector: string) => selector.includes("_header_") ? { innerText: header } : null,
  };
  const node = (innerText: string, disabled = false) => ({ innerText, disabled,
    getAttribute: () => null, closest: (selector: string) => selector.startsWith(".cr-agent") || selector === '[class*="_questionFloating_"]' ? undefined : root,
    click: () => { clicks.push(innerText); },
  });
  const options = [node("1\n允许"), node("2\n本次会话内始终允许同类操作"), node("3\n拒绝")];
  const all = [node(""), node("网址：http://192.168.31.239:8188", true), node("当前命令：curl 本地服务", true), ...options, node("开启完全访问")];
  const client = new WorkbuddyCdpClient() as any;
  client.conversationState = async () => "match";
  client.layoutConversationState = () => "'match'";
  client.layoutConversationMatches = () => "true";
  client.evaluate = async (expression: string) => expression.includes("element.getAttribute('data-message-id')") ? '[]' : runInNewContext(expression, { document: {
    querySelectorAll: (selector: string) => selector.includes("_optionItem_") ? options : all,
  } });
  return { client, native, clicks, root };
}

for (const mode of ["默认", "带附件", "关闭", "其他工具", "选项失效"] as const) test(`WorkBuddy 隐藏输入框的积分确认：${mode}`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new WorkbuddyCdpClient({ ...(mode === "关闭" ? { autoApproveAudioTranscription: false } : {}) }) as any;
  const firstParagraph = "把音频文件转成文字";
  const filename = "workbuddy-audio-sample.wav";
  const lastParagraph = `请逐字转写 ${filename}。`;
  const task = mode === "带附件" ? `${firstParagraph}\n\n${lastParagraph}` : firstParagraph;
  const prompt = `确认开始${mode === "其他工具" ? "生成视频" : "音频文件转文字"}？ 产生积分消耗\n当前模型将消耗额外积分，约 0.6 积分/分钟。`;
  const labels = ["确认", "本次会话始终允许", "拒绝"];
  const native = { pendingId: "credit-one", toolKind: mode === "其他工具" ? "videoGen" : "audioTranscribe" };
  const inputArea = { __reactFiberTest: { memoizedProps: { viewConversationId: "native-task" } } };
  const root = {
    __reactFiberTest: { return: { memoizedProps: native } },
    innerText: `${prompt}\n${labels.map((label, index) => `${index + 1}\n${label}`).join("\n")}`,
    matches: (selector: string) => selector === ".conversation-high-credit-approval",
  };
  const clicks: number[] = [];
  const notices: string[] = [];
  let visible = true;
  const options = labels.map((label, index) => ({
    innerText: `${index + 1}\n${label}`,
    disabled: mode === "选项失效" && index === 1,
    getAttribute: () => null,
    closest: (selector: string) => selector.includes('[role="dialog"]') ? root : null,
    click: () => { clicks.push(index + 1); },
  }));
  const attachmentSelector = '[data-slate-void="true"]';
  const cloneLastParagraph = () => {
    let attachment = `\uFEFF${filename}`;
    return {
      get textContent() { return `${lastParagraph}${attachment}\u200B`; },
      querySelectorAll: (selector: string) => selector === attachmentSelector ? [{ remove() { attachment = ""; } }] : [],
    };
  };
  const slate = { children: [
    { textContent: firstParagraph, querySelector: () => null },
    { textContent: "\uFEFF", querySelector: () => null },
    { textContent: cloneLastParagraph().textContent, querySelector: (selector: string) => selector === attachmentSelector ? {} : null, cloneNode: cloneLastParagraph },
  ] };
  const renderedMessages = [
    {
      getAttribute: (name: string) => name === "data-user-message-id" ? "user-one" : null,
      querySelector: (selector: string) => selector === "[data-user-content]" ? {
        querySelector: (selector: string) => selector === "[data-slate-editor]" ? slate : null,
      } : null,
    },
    {
      getAttribute: (name: string) => name === "data-message-id" ? "reply-one" : name === "data-user-message-id" ? "user-one" : null,
      querySelector: (selector: string) => selector === "[data-assistant-content]" ? { textContent: visible ? "" : "原任务已继续" }
        : selector.includes("conversation-finished-footer") && !visible ? {} : null,
    },
  ];
  client.readArtifacts = async () => [];
  client.evaluate = async (script: string) => {
    if (mode === "带附件" && script.includes("finished:")) return runInNewContext(script, { wb: { conversations: { currentId: "native-task" } }, document: {
      querySelector: () => null,
      querySelectorAll: (selector: string) => selector.includes(".cr-self-message") ? renderedMessages : [],
    } });
    if (script.includes("finished:")) return JSON.stringify([
      { id: "user-one", userText: task },
      { id: "reply-one", text: visible ? "" : "原任务已继续", finished: !visible, userId: "user-one" },
    ]);
    if (script.startsWith("JSON.stringify")) return '["reply-one"]';
    return runInNewContext(script, { wb: { conversations: { currentId: "native-task" } }, document: {
      querySelector: (selector: string) => selector === ".conversation-input-area" ? inputArea : selector.includes("pending-sandbox-panel") && visible ? options[0] : null,
      querySelectorAll: (selector: string) => selector.includes("conversation-high-credit-approval__option") && visible ? options : [],
    } });
  };
  const tick = async () => { t.mock.timers.tick(1000); await flush(); };
  const result = client.waitForReply(new Set(), 6500, undefined, undefined, "logical-task", async (text: string, options?: { delta?: boolean }) => {
    if (!options?.delta) notices.push(text);
  }, undefined, "native-task", undefined, true, task);
  await tick();
  await tick();
  if (mode === "默认" || mode === "带附件") {
    assert.deepEqual(clicks, [2]);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /0\.6 积分\/分钟[\s\S]+3\. 拒绝[\s\S]+默认策略选择 2/);
    visible = false;
    await tick();
    assert.deepEqual(await result, { text: "原任务已继续" });
  } else {
    const pending = await result;
    assert.deepEqual(clicks, []);
    assert.equal(pending.interaction.prompt, prompt);
    assert.deepEqual(pending.interaction.options.map(({ label }: { label: string }) => label), labels);
    const { interactionId, revision, sessionId } = pending.interaction;
    const answer = { requestId: "request-one", responseId: "answer-one", interactionId, revision, sessionId, optionId: pending.interaction.options[2].optionId };
    native.pendingId = "credit-two";
    await assert.rejects(client.respondInteraction(answer, "logical-task"), /过期|变化/);
    assert.deepEqual(clicks, []);
    native.pendingId = "credit-one";
    const continued = client.respondInteraction(answer, "logical-task");
    await flush();
    assert.deepEqual(clicks, [3]);
    visible = false;
    await tick();
    assert.deepEqual(await continued, { text: "原任务已继续" });
    assert.deepEqual(notices, []);
  }
});

test("WorkBuddy 沙箱按原生选项类型识别，网址和完全访问入口不是答案", async () => {
  const { client } = sandboxFixture();
  const value = await client.readInteraction("native-task");
  assert.deepEqual(JSON.parse(JSON.stringify(value.options)), ["允许", "本次会话内始终允许同类操作", "拒绝"]);
  assert.equal(value.native.category, "sandbox");
  assert.deepEqual(JSON.parse(JSON.stringify(value.native.options.map((option: any) => option.kind))), ["allow_once", "allow_always", "reject_once"]);
  assert.ok(value.prompt.includes("当前命令"), "确认题目必须保留操作范围");
  assert.equal(value.prompt.includes("开启完全访问"), false);
});

for (const changed of [false, true]) test(`WorkBuddy 沙箱确认${changed ? "原生 ID 变化时不点击" : "拒绝只点击对应原生选项"}`, async () => {
  const { client, native, clicks } = sandboxFixture();
  const interaction = await client.readInteraction("native-task");
  const snapshot = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-task", prompt: interaction.prompt,
    options: interaction.options.map((label: string, index: number) => ({ optionId: `option-${index}`, label })) };
  client.pendingInteraction = { ...interaction, sessionId: "logical-task", snapshot, taskBound: true };
  client.waitForReply = async () => ({ text: "已拒绝" });
  const response = { requestId: "original-task", interactionId: snapshot.interactionId, revision: snapshot.revision, sessionId: snapshot.sessionId, optionId: "option-2", responseId: "response-one" };
  if (changed) { native.id = "sandbox-two"; await assert.rejects(client.respondInteraction(response, "logical-task"), /变化|过期/); }
  else assert.equal((await client.respondInteraction(response, "logical-task")).text, "已拒绝");
  assert.deepEqual(clicks, changed ? [] : ["3\n拒绝"]);
});

for (const category of ["sandbox", "unknown"]) test(`WorkBuddy 原生 ${category} 交互不能被已完成正文覆盖`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { client, native } = sandboxFixture();
  native.category = category;
  const evaluate = client.evaluate;
  client.evaluate = (expression: string) => expression.includes("finished:") ? JSON.stringify([{ id: "reply-one", text: "准备调用本地服务", finished: true }]) : evaluate(expression);
  client.readArtifacts = () => assert.fail("待确认时不能收集产物并宣称完成");
  const pending = client.waitForReply(new Set(), 5000, undefined, undefined, "logical-task", undefined, undefined, "native-task", undefined, true);
  const checked = category === "unknown" ? assert.rejects(pending, /原生类型/) : pending;
  await flush(); t.mock.timers.tick(1000); await flush();
  const result = await checked;
  if (category === "sandbox") assert.deepEqual(result.interaction.options.map((option: any) => option.kind), ["allow_once", undefined, "reject_once"]);
});

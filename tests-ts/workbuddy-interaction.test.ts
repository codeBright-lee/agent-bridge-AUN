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
  const message = change === "message" ? overlay ? { getAttribute: () => "new-message" } : undefined : overlay ? undefined : { getAttribute: () => "native-message" };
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

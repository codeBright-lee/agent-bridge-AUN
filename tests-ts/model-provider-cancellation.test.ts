import assert from "node:assert/strict";
import test from "node:test";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";
import { qwenTestPage } from "./qwenwork-test-page";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("千问取消后保留生成中的任务，确认本轮空回复结束才收尾", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new QwenCdpClient() as any;
  const controller = new AbortController();
  let submitted = false;
  let generating = false;
  let sends = 0;
  let error: unknown;
  const editor = { innerText: "", focus() {} };
  const send = { disabled: false, getAttribute: () => null, click() { sends++; submitted = true; editor.innerText = ""; } };
  const reply = { innerText: "", getAttribute: () => "current" };
  const document = {
    hidden: false,
    URL: "file:///index.html?chat=model-chat",
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('aria-label="发送消息"') ? send : selector.includes('aria-label="停止"') && generating ? {} : null,
    querySelectorAll: (selector: string) => selector.includes("data-message-id") && submitted ? [reply] : [],
  };
  client.readArtifacts = async () => [];
  client.cdp = async (method: string, params: { text: string }) => { assert.equal(method, "Input.insertText"); editor.innerText += params.text; };
  client.close = () => assert.fail("取消不应关闭桌面连接");
  client.evaluate = qwenTestPage(client, { document, window: {}, location: { href: document.URL } });
  const running = client.complete("模型提示", 10, controller.signal).catch((value: unknown) => { error = value; });
  await flush();
  controller.abort();
  for (let index = 0; index < 2; index++) { t.mock.timers.tick(2000); await flush(); }
  assert.equal(error, undefined, "尚未观察到本轮生成时不能猜测任务结束");
  generating = true;
  t.mock.timers.tick(2000); await flush();
  assert.equal(error, undefined);
  generating = false;
  t.mock.timers.tick(2000); await flush();
  assert.equal(error, undefined, "单次未生成状态不能释放任务");
  t.mock.timers.tick(2000); await flush();
  assert.match(String(error), /QWEN_REQUEST_CANCELLED.*已取消.*本轮.*结束/);
  assert.equal(sends, 1, "取消期间不能重复提交模型任务");
  await running;
});

test("ChatGPT 取消后等待本轮生成结束，空回复不永久占用原任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new ChatgptCdpClient() as any;
  const controller = new AbortController();
  let active = false;
  let error: unknown;
  client.waitFor = client.waitForGeneration = client.recoverDraft = async () => undefined;
  client.activeSession = async () => ({ id: "model", host: "local", title: "模型会话" });
  client.cdp = async () => undefined;
  client.close = () => assert.fail("取消不应关闭桌面连接");
  client.evaluate = async (expression: string) => {
    if (expression.includes("findLast((item, index)")) return JSON.stringify({ submitted: true, active, reply: "", hasArtifacts: false, artifacts: [{ conversationId: "model", messageId: "current" }] });
    if (expression.startsWith("JSON.stringify(")) return "[]";
    if (expression.endsWith(".length")) return 0;
    return true;
  };
  const running = client.direct("模型提示", 10, undefined, controller.signal).catch((value: unknown) => { error = value; });
  await flush();
  controller.abort();
  for (let index = 0; index < 2; index++) { t.mock.timers.tick(800); await flush(); }
  assert.equal(error, undefined, "消息已提交但尚未开始生成时不能释放任务");
  active = true;
  t.mock.timers.tick(800); await flush();
  assert.equal(error, undefined);
  active = false;
  t.mock.timers.tick(800); await flush();
  assert.equal(error, undefined, "单次停止状态不能释放任务");
  t.mock.timers.tick(800); await flush();
  assert.match(String(error), /ChatGPT.*已取消.*本轮.*结束/);
  await running;
});

test("WorkBuddy 取消后等待本轮完成标记，空回复也能结束等待", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const controller = new AbortController();
  let finished = false;
  let error: unknown;
  client.evaluate = async () => JSON.stringify([{ id: "current", text: "", finished, stopped: false }]);
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  client.close = () => assert.fail("取消不应关闭桌面连接");
  const running = client.waitForReply(new Set(), 10, undefined, undefined, "model", undefined, controller.signal).catch((value: unknown) => { error = value; });
  controller.abort();
  t.mock.timers.tick(1000); await flush();
  assert.equal(error, undefined);
  finished = true;
  t.mock.timers.tick(1000); await flush();
  assert.match(String(error), /WORKBUDDY_REQUEST_CANCELLED.*已取消.*本轮.*结束/);
  await running;
});

test("豆包取消后的空 SSE 终态释放队列，下一轮不会接到前轮结果", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new DoubaoCdpClient({ timeoutMs: 10 }) as any;
  const controller = new AbortController();
  let requests = 0;
  let finished = false;
  let error: unknown;
  client.connect = async () => undefined;
  client.close = () => assert.fail("取消不应关闭桌面连接");
  client.evaluate = async (expression: string) => {
    if (expression === "window.__mab_doubao_progress") return undefined;
    if (expression !== "window.__mab_doubao_result") { requests++; return "started"; }
    if (requests === 1) return finished ? JSON.stringify({ ok: true, reply: "", pending: false, conversationId: "123" }) : null;
    return JSON.stringify({ ok: true, reply: "只属于下一轮的回复", conversationId: "456" });
  };
  const first = client.complete("取消提示", controller.signal, undefined, "").catch((value: unknown) => { error = value; });
  await flush();
  const second = client.complete("新请求", undefined, undefined, "");
  controller.abort();
  t.mock.timers.tick(1000); await flush();
  assert.equal(error, undefined);
  assert.equal(requests, 1, "页面请求未结束时，下一轮不得提交");
  finished = true;
  t.mock.timers.tick(1000); await flush();
  assert.match(String(error), /豆包.*已取消.*本轮.*结束/);
  assert.equal(requests, 2, "已确认空结果后应释放原队列");
  t.mock.timers.tick(1000); await flush();
  assert.deepEqual(await second, { text: "只属于下一轮的回复", sessionId: "456" });
  await first;
});

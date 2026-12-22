import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

function message(id: string, credit?: unknown, originalCredit?: unknown, footer = true) {
  const props = { ...(credit === undefined ? {} : { credit }), ...(originalCredit === undefined ? {} : { originalCredit }) };
  Object.defineProperty(props, "unrelated", { enumerable: true, get: () => assert.fail("不得枚举读取无关 React 属性") });
  const footerNode = footer ? { __reactFiberTest: { return: { type: { name: "CreditUsageText" }, memoizedProps: props } } } : null;
  return {
    footerNode,
    getAttribute: (name: string) => name === "data-message-id" ? id : null,
    querySelector: (selector: string) => selector === "[data-assistant-content]"
      ? { innerText: "已完成", textContent: "已完成", querySelectorAll: () => [] }
      : selector.includes("conversation-finished-footer") ? footerNode : null,
    querySelectorAll: () => [],
  };
}

async function readUsage(messages: ReturnType<typeof message>[], beforeIds = new Set<string>()) {
  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
    querySelector: () => null,
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]"
      ? [{ className: "_selected_", getAttribute: () => "native" }]
      : selector.includes(".cr-agent") ? messages : [],
  } });
  client.conversationState = async () => "match";
  client.layoutConversationState = () => "'match'";
  client.readInteraction = async () => undefined;
  return client.waitForReply(beforeIds, 1500, undefined, undefined, "logical", undefined, undefined, "native", undefined, false);
}

test("WorkBuddy 保留零积分实际消耗", async () => {
  const response = await readUsage([message("reply-zero", 0, 0.57)]);
  assert.deepEqual(response.usage, {
    source: "workbuddy", conversationId: "native", credits: 0, originalCredits: 0.57, messageId: "reply-zero",
  });
});

test("WorkBuddy 记录实际消耗，原价只作为原价", async () => {
  const response = await readUsage([message("reply-paid", 0.23, 0.57)]);
  assert.deepEqual(response.usage, {
    source: "workbuddy", conversationId: "native", credits: 0.23, originalCredits: 0.57, messageId: "reply-paid",
  });
});

test("WorkBuddy 缺失实际消耗时不把原价计作消耗", async () => {
  const response = await readUsage([message("reply-unknown", undefined, 0.57)]);
  assert.equal(response.usage, undefined);
});

test("WorkBuddy 不把历史收费消息串入本轮用量", async () => {
  const old = message("reply-old", 8, 10);
  let historyReads = 0;
  Object.defineProperty(old.footerNode, "__reactFiberTest", { get: () => { historyReads++; return undefined; } });
  const response = await readUsage([old, message("reply-current", undefined, undefined, false)], new Set(["reply-old"]));
  assert.equal(response.usage, undefined);
  assert.equal(historyReads, 0);
});

test("WorkBuddy 按消息 ID 去重重复渲染的收费 footer", async () => {
  const response = await readUsage([message("reply-once", 0.23, 0.57), message("reply-once", 0.23, 0.57)]);
  assert.deepEqual(response.usage, {
    source: "workbuddy", conversationId: "native", credits: 0.23, originalCredits: 0.57, messageId: "reply-once",
  });
});

test("WorkBuddy 缺失积分时保持未知，不从 footer 或回复文本推算", async () => {
  const current = message("reply-missing");
  Object.assign(current.footerNode!, { textContent: "消耗 0.2 积分，原价 0.57", __reactFiberTest: undefined });
  assert.equal((await readUsage([current])).usage, undefined);
});

for (const credit of [-1, NaN, Infinity, "0.23", null]) {
  test(`WorkBuddy 非法实际积分 ${String(credit)} 保持未知`, async () => {
    assert.equal((await readUsage([message("reply-invalid", credit, 0.57)])).usage, undefined);
  });
}

test("WorkBuddy 接受 AssistantFeedbackContent 的只读积分且保留原价零值", async () => {
  const current = message("reply-parent", 0.23, 0);
  current.footerNode!.__reactFiberTest.return.type.name = "AssistantFeedbackContent";
  assert.deepEqual((await readUsage([current])).usage, {
    source: "workbuddy", conversationId: "native", messageId: "reply-parent", credits: 0.23, originalCredits: 0,
  });
});

test("WorkBuddy 不读取其他组件的同名积分属性", async () => {
  const current = message("reply-other", 0.23, 0.57);
  current.footerNode!.__reactFiberTest.return.type.name = "OtherComponent";
  assert.equal((await readUsage([current])).usage, undefined);
});

test("WorkBuddy React 属性不可读时不影响正常回复", async () => {
  const current = message("reply-unreadable", 0.23, 0.57);
  Object.defineProperty(current.footerNode, "__reactFiberTest", { get: () => { throw new Error("React 属性不可读"); } });
  const response = await readUsage([current]);
  assert.equal(response.text, "已完成");
  assert.equal(response.usage, undefined);
});

test("WorkBuddy 缺失原价时仅记录已知的实际积分", async () => {
  assert.deepEqual((await readUsage([message("reply-no-original", 0)])).usage, {
    source: "workbuddy", conversationId: "native", messageId: "reply-no-original", credits: 0,
  });
});

test("WorkBuddy 汇总本轮多个收费消息并保留逐条去重证据", async () => {
  const response = await readUsage([message("reply-one", 0.2, 0.5), message("reply-two", 0.3, 0.6)]);
  assert.deepEqual(response.usage, {
    source: "workbuddy", conversationId: "native", credits: 0.5, originalCredits: 1.1,
    items: [
      { messageId: "reply-one", credits: 0.2, originalCredits: 0.5 },
      { messageId: "reply-two", credits: 0.3, originalCredits: 0.6 },
    ],
  });
});

test("WorkBuddy 多条完成回复只有部分积分可读时不低报本轮总额", async () => {
  const response = await readUsage([message("reply-known", 0.2, 0.5), message("reply-unknown")]);
  assert.equal(response.usage, undefined);
});

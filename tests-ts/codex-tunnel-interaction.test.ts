import assert from "node:assert/strict";
import test from "node:test";
import { asyncQuestionReplies, interactionAnswer, interactionPrompt, type CodexInteraction } from "../src-ts/plugins/codex-tunnel/interaction";

test("异步答案兼容终端和 IDE 原生包装，保留每题的稳定编号", () => {
  const replies = [{ questionItemId: JSON.stringify(["request_user_input_async", "question", 1]), question: "支持范围", answer: "Linux" }];
  const text = `<send_user_message_question_reply>${JSON.stringify(replies)}</send_user_message_question_reply>`;
  assert.deepEqual(asyncQuestionReplies(text), replies);
  assert.deepEqual(asyncQuestionReplies(`# Context from my IDE setup:\n工程信息\n## My request for Codex:\n${text}`), replies);
  assert.deepEqual(asyncQuestionReplies("选择 Linux"), []);
});

test("新版异步问题展示全部选项，多题答案使用原生消息和题目编号", () => {
  const input: CodexInteraction = { id: "async:question-item", method: "item/completed", params: { threadId: "thread", turnId: "turn", item: {
    type: "agentMessage", id: "question-item", delivery: "async", text: "支持范围", questions: [
      { title: "支持范围", options: ["Windows 优先", "Windows 和 Linux"] },
      { title: "补充说明", options: null },
    ],
  } } };
  assert.match(interactionPrompt(input), /2\. Windows 和 Linux/);
  assert.match(interactionPrompt(input), /补充说明/);
  const answer = interactionAnswer(input, "2\n保留原目录");
  assert.equal(typeof answer, "string");
  assert.deepEqual(JSON.parse(String(answer).replace(/^<send_user_message_question_reply>\s*|\s*<\/send_user_message_question_reply>$/g, "")), [
    { questionItemId: JSON.stringify(["request_user_input_async", "question-item", 0]), question: "支持范围", answer: "Windows 和 Linux" },
    { questionItemId: JSON.stringify(["request_user_input_async", "question-item", 1]), question: "补充说明", answer: "保留原目录" },
  ]);
  assert.throws(() => interactionAnswer(input, "9\n保留原目录"), /无效/);
  assert.throws(() => interactionAnswer(input, "2"), /每行/);
});

test("多题按顺序解析并保留自由输入，不允许漏答", () => {
  const input: CodexInteraction = { id: 1, method: "item/tool/requestUserInput", params: { questions: [
    { id: "style", question: "风格", options: [{ label: "简洁" }, { label: "详细" }] },
    { id: "name", question: "名称" },
  ] } };
  assert.deepEqual(interactionAnswer(input, "2\n测试"), { answers: { style: { answers: ["详细"] }, name: { answers: ["测试"] } } });
  assert.throws(() => interactionAnswer(input, "2"), /每行/);
  assert.throws(() => interactionAnswer(input, "0\n测试"), /无效/);
});

test("不支持的交互与秘密输入明确要求在终端处理，不代为授权", () => {
  for (const input of [
    { id: 1, method: "item/permissions/requestApproval", params: {} },
    { id: 2, method: "item/tool/requestUserInput", params: { questions: [{ id: "secret", isSecret: true, question: "秘密输入" }] } },
  ]) {
    assert.match(interactionPrompt(input), /Codex 终端处理/);
    assert.throws(() => interactionAnswer(input, "1"), /终端/);
  }
});

test("原生只允许单次审批时不凭空增加本会话授权", () => {
  const input: CodexInteraction = { id: 3, method: "item/commandExecution/requestApproval", params: { availableDecisions: ["accept", "decline"] } };
  assert.doesNotMatch(interactionPrompt(input), /本会话允许/);
  assert.throws(() => interactionAnswer(input, "本会话允许"), /当前审批/);
  assert.deepEqual(interactionAnswer(input, "2"), { decision: "decline" });
});

import assert from "node:assert/strict";
import test from "node:test";
import { interactionAnswer, interactionPrompt, type CodexInteraction } from "../src-ts/plugins/codex-tunnel/interaction";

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

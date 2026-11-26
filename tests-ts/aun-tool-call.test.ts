import assert from "node:assert/strict";
import test from "node:test";
import { isToolCall, toolCallPayload } from "../src-ts/plugins/aun/tool-call";
import { codexToolEvent } from "../src-ts/plugins/codex-tunnel/tool-events";

const call = { callId: "turn:item", name: "shell", status: "running" as const, summary: "执行命令" };
test("工具卡片边界拒绝无效结构、过长字段和扩展参数", () => {
  assert.ok(isToolCall(call));
  for (const value of [null, [], { ...call, callId: "" }, { ...call, name: "x".repeat(129) }, { ...call, status: "unknown" },
    { ...call, summary: "x".repeat(241) }, { ...call, exitCode: 1.1 }, { ...call, arguments: { private: "不应回传" } }]) assert.equal(isToolCall(value), false);
  assert.equal(toolCallPayload(call).terminal, false);
});

test("工具状态不会发送命令、文件路径、输入和原始结果", () => {
  const item = { id: "i", type: "commandExecution", command: "不应回传的命令", cwd: "/用户目录", aggregatedOutput: "不应回传的输出", exitCode: 2, status: "failed" };
  const event = codexToolEvent("item/completed", { turnId: "t", item });
  assert.ok(event);
  const payload = toolCallPayload(event);
  assert.equal(payload.ok, false);
  assert.equal(payload.exit_code, 2);
  assert.equal(payload.error_code, "EXECUTION_FAILED");
  assert.doesNotMatch(JSON.stringify(payload), /不应回传|用户目录/);
  assert.equal(codexToolEvent("item/reasoning/textDelta", { turnId: "t", item }), undefined);
  assert.equal(codexToolEvent("item/started", { item }), undefined);
});

test("Agent 工具中断与 MCP 错误结果均不能显示为成功", () => {
  for (const item of [
    { id: "i", type: "collabAgentToolCall", status: "interrupted" },
    { id: "i", type: "mcpToolCall", status: "completed", result: { isError: true } },
  ]) assert.equal(codexToolEvent("item/completed", { turnId: "t", item })?.status, "failed");
});

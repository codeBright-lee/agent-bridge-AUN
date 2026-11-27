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

test("工具卡片携带调用参数，隐藏凭证且不发送原始结果", () => {
  const item = { id: "i", type: "commandExecution", command: "git status --token=private-token", cwd: "/用户目录", aggregatedOutput: "不应回传的输出", exitCode: 2, status: "failed" };
  const event = codexToolEvent("item/completed", { turnId: "t", item });
  assert.ok(event);
  const payload = toolCallPayload(event);
  assert.equal(payload.ok, false);
  assert.equal(payload.exit_code, 2);
  assert.equal(payload.error_code, "EXECUTION_FAILED");
  assert.match(String(payload.text), /错误码：EXECUTION_FAILED，退出码：2/);
  assert.match(String(payload.error), /shell，执行命令/);
  assert.match(String(payload.arguments), /git status|用户目录/);
  assert.doesNotMatch(JSON.stringify(payload), /不应回传|private-token/);
  assert.ok(isToolCall(event));
  assert.equal(codexToolEvent("item/reasoning/textDelta", { turnId: "t", item }), undefined);
  assert.equal(codexToolEvent("item/started", { item }), undefined);
});

test("工具参数支持嵌套对象及超长参数预览，不暴露密钥字段", () => {
  const event = codexToolEvent("item/started", { turnId: "t", item: { id: "m", type: "mcpToolCall", tool: "read", arguments: {
    path: "/work/file", nested: { api_key: "secret-value", password: "password-value" }, text: "x".repeat(5000),
  } } });
  assert.ok(event);
  assert.ok(isToolCall(event));
  assert.match(String(toolCallPayload(event).arguments), /work\/file/);
  assert.doesNotMatch(JSON.stringify(event), /secret-value|password-value/);
  assert.ok(String(toolCallPayload(event).arguments).length <= 4000);
});

test("Agent 工具中断与 MCP 错误结果均不能显示为成功", () => {
  for (const item of [
    { id: "i", type: "collabAgentToolCall", status: "interrupted" },
    { id: "i", type: "mcpToolCall", status: "completed", result: { isError: true } },
  ]) assert.equal(codexToolEvent("item/completed", { turnId: "t", item })?.status, "failed");
});

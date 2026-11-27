import type { AgentToolCall } from "../../agent";

export function isToolCall(value: unknown): value is AgentToolCall {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).every(key => ["callId", "name", "status", "summary", "exitCode", "arguments"].includes(key))
    && typeof item.callId === "string" && item.callId.length > 0 && item.callId.length <= 1025 && !/[\u0000-\u001f\u007f]/.test(item.callId)
    && typeof item.name === "string" && /^[A-Za-z0-9_.:/-]{1,128}$/.test(item.name)
    && ["running", "completed", "failed"].includes(String(item.status)) && typeof item.summary === "string" && item.summary.length <= 240
    && (item.exitCode === undefined || Number.isSafeInteger(item.exitCode))
    && (item.arguments === undefined || typeof item.arguments === "string" && item.arguments.length <= 4000);
}

export function toolCallPayload(call: AgentToolCall): Record<string, unknown> {
  const running = call.status === "running", failed = call.status === "failed";
  const text = failed ? `工具调用失败（错误码：EXECUTION_FAILED${call.exitCode === undefined ? "" : `，退出码：${call.exitCode}`}）：${call.name}，${call.summary}`
    : `工具${running ? "调用中" : "调用完成"}：${call.name}`;
  // 单个工具结束不代表原任务结束，不能给客户端发送任务终止标记。
  return { type: running ? "tool_call" : "tool_result", call_id: call.callId, name: call.name, text,
    description: call.summary, ...(call.arguments ? { arguments: call.arguments } : {}), terminal: false, ...(!running ? { ok: !failed, result: text,
      ...(failed ? { error_code: "EXECUTION_FAILED", error: text } : {}), ...(call.exitCode === undefined ? {} : { exit_code: call.exitCode }) } : {}) };
}

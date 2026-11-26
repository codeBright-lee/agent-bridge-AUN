import type { AgentToolCall } from "../../agent";

/** 只提取操作类别和状态，命令、路径、参数及工具输出均不进入远程卡片。 */
export function codexToolEvent(method: unknown, params: any): AgentToolCall | undefined {
  if (method !== "item/started" && method !== "item/completed") return;
  const item = params?.item;
  if (!item || typeof item.id !== "string" || !item.id || item.id.length > 512
    || typeof params.turnId !== "string" || !params.turnId || params.turnId.length > 512) return;
  const names: Record<string, string> = { commandExecution: "shell", fileChange: "file", mcpToolCall: "mcp", dynamicToolCall: "tool",
    webSearch: "web_search", imageGeneration: "image_generation", imageView: "image_view", collabAgentToolCall: "agent" };
  let name = names[item.type];
  if (!name) return;
  if (["mcpToolCall", "dynamicToolCall"].includes(item.type) && typeof item.tool === "string" && /^[A-Za-z0-9_.:/-]{1,128}$/.test(item.tool)) name = item.tool;
  const running = method === "item/started";
  const exitCode = Number.isSafeInteger(item.exitCode) ? item.exitCode as number : undefined;
  const failed = !running && (["failed", "declined", "interrupted"].includes(item.status) || item.error != null || item.result?.isError === true || item.success === false || exitCode !== undefined && exitCode !== 0);
  const summary = ({ commandExecution: "执行命令", fileChange: "修改文件", mcpToolCall: "调用 MCP 工具", dynamicToolCall: "调用工具",
    webSearch: "搜索网页", imageGeneration: "生成图片", imageView: "查看图片", collabAgentToolCall: "调用 Agent" } as Record<string, string>)[item.type];
  return { callId: `${params.turnId}:${item.id}`, name, status: running ? "running" : failed ? "failed" : "completed", summary,
    ...(!running && exitCode !== undefined ? { exitCode } : {}) };
}

import type { AgentToolCall } from "../../agent";

function argumentPreview(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { /* 普通参数正文直接显示。 */ } }
  try {
    const text = JSON.stringify(value, (key, item) => /password|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|seed/i.test(key) ? "[已隐藏]" : item)
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[已隐藏]")
      .replace(/\bBearer\s+[^\s"'\\]+/gi, "Bearer [已隐藏]")
      .replace(/((?:password|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|seed)["']?\s*(?:[:=]\s*|\s+))["']?[^\s,;"'\\}]+/gi, "$1[已隐藏]");
    return text.length <= 4000 ? text : text.slice(0, 3980) + "…（参数已截断）";
  } catch { return "参数无法显示"; }
}

/** 回传调用参数预览，凭证隐藏；思考及工具输出不进入卡片。 */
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
  const args = argumentPreview(item.type === "commandExecution" ? { command: item.command, cwd: item.cwd }
    : item.type === "fileChange" ? { paths: Array.isArray(item.changes) ? item.changes.map((change: any) => change.path) : undefined }
    : item.arguments ?? item.action);
  return { callId: `${params.turnId}:${item.id}`, name, status: running ? "running" : failed ? "failed" : "completed", summary,
    ...(args && args !== "{}" ? { arguments: args } : {}),
    ...(!running && exitCode !== undefined ? { exitCode } : {}) };
}

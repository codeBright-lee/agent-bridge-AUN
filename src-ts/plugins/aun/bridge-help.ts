/** 默认帮助保持简短，避免上游把完整能力目录放进好友审批卡片。 */
export function bridgeHelpReply(request: string, reply: string): string {
  if (/^\/abcall(?:\s|$)/.test(request.trim()) || /(?:^|\s)--json(?:\s|$)/.test(request)) return reply;
  let help: Record<string, unknown>;
  try { help = JSON.parse(reply); } catch { return reply; }
  if (!help || !Array.isArray(help.instructions) || !Array.isArray(help.commands)
    || !help.commands.some(command => command?.command === "/abcall")) return reply;
  return [
    typeof help.error === "string" ? `桌面桥接：${help.error.replace(/\s+/g, " ").slice(0, 100)}` : "桌面桥接已就绪。",
    "调用：/abcall <桌面ID> <任务正文>",
    "桌面列表：/ablist；能力目录：/ablist --json。",
    "完整帮助：/abhelp --json。请将命令原样作为消息正文发送。",
  ].join("\n");
}

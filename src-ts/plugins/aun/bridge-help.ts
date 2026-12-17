/** 默认帮助保持简短，避免上游把完整能力目录放进好友审批卡片。 */
export function bridgeHelpReply(request: string, reply: string): string {
  if (/^\/abcall(?:\s|$)/.test(request.trim())) return reply;
  let help: Record<string, unknown>;
  try { help = JSON.parse(reply); } catch { return reply; }
  if (!help || !Array.isArray(help.instructions) || !Array.isArray(help.commands)
    || !help.commands.some(command => command?.command === "/abcall")) return reply;
  if (/(?:^|\s)--json(?:\s|$)/.test(request)) {
    if (!/^\/abhelp(?:\s|$)/.test(request.trim())) return reply;
    return JSON.stringify({ ...help, aunFriends: {
      discovery: "aba aun help friends",
      identity: "本机 Agent 从真实绑定读取自身 AID，目标使用用户指定或已核验目录中的唯一 AID；不使用 Owner 或 Bridge AID 冒充自身。",
      localCli: { list: "aba aun friends list --self <自身AID> --json", invite: "aba aun friends invite <目标AID> --self <自身AID> [--note <介绍>] --json",
        status: "aba aun friends status <邀请ID> --self <自身AID> --json", approve: "aba aun friends approve <申请ID> --self <自身AID> --json", reject: "aba aun friends reject <申请ID> --self <自身AID> --json" },
      nativeTools: ["aun_friends", "aun_friend_invite", "aun_friend_status", "aun_friend_approve", "aun_friend_reject"],
      workflow: "已有 AID 即可在零好友时主动邀请；先查列表，再发一次邀请并保存邀请ID，用 status 查原邀请，不把传输回执当作对方批准，不因等待审批重复邀请。原生工具以当前客户端实际暴露的清单为准。",
      permission: "邀请不会自动写白名单；批准和拒绝必须由真实 Owner 按现有权限执行。",
      scope: "localCli 仅用于桥接主机本机，不能作为远程 Bridge 消息命令发送；外部 Agent 使用自身已有 AUN 好友接口。本信息不增加任何管理权限。",
    } });
  }
  return [
    typeof help.error === "string" ? `桌面桥接：${help.error.replace(/\s+/g, " ").slice(0, 100)}` : "桌面桥接已就绪。",
    "调用：/abcall <桌面ID> <任务正文>",
    "桌面列表：/ablist；能力目录：/ablist --json。",
    "完整帮助：/abhelp --json。请将命令原样作为消息正文发送。",
  ].join("\n");
}

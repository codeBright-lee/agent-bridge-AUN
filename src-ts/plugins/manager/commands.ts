const commands = [
  ["/abhelp", "", "查看全部管理命令", "帮助"],
  ["/ablist", "", "列出本机桌面 Agent ID、状态及绑定 AID", "桌面管理"],
  ["/abstatus", "", "查看管理员与后台状态，不使用模型", "桌面管理"],
  ["/abcall", "<桌面ID> <消息正文>", "向指定本机桌面透传消息及附件", "桌面管理"],
  ["/abaid list", "", "查看本机身份与绑定", "身份管理"],
  ["/abaid create", "<AID> [--owner <OwnerAID>]", "创建本机 AUN 身份", "身份管理"],
  ["/abaid bind", "<AID> <桌面ID> [--replace]", "绑定本机桌面，不允许改绑管理员自身", "身份管理"],
  ["/absessions list", "[桌面ID] [--page 页码 --snapshot 编号]", "列出有权访问的本机桌面归档", "会话查询"],
  ["/absessions show", "<编号>", "读取有效快照中的归档", "会话查询"],
  ["/absessions native-list", "<桌面ID> [--page 页码]", "列出已授权桌面的原生会话", "会话查询"],
  ["/absessions native-show", "<编号>", "读取有效快照中的原生会话", "会话查询"],
  ["/absessions today", "[桌面ID]", "只读今日记录，不进行模型总结", "会话查询"],
  ["/absessions last", "<1-24>h [桌面ID]", "只读最近记录，不进行模型总结", "会话查询"],
];
export function managerHelp() {
  return {
    commands: commands.map(([command, args, description, category]) => ({ command, ...(args ? { args } : {}), description, category, roles: ["authorized-peer"], ...(["/ablist", "/abcall"].includes(command) ? { common: true } : {}) })),
    categories: ["常用", ...new Set(commands.map(entry => entry[3]))],
    unsupported: [
      { command: "/model /effort /baseagent", reason: "管理层不配置或调用模型，使用 /abcall 显式选择桌面" },
      { command: "/new /s /name /del /fork /rewind /compact /renew /pwd", reason: "不提供通用桌面会话控制，仅透传目标已支持的消息；除 WorkBuddy 外不保证独立管理会话" },
      { command: "/stop /pause /resume /ask", reason: "未实现通用远程任务控制；不将管理取消信号等同于桌面任务已停止" },
      { command: "/perm /fa /fullaccess /observable", reason: "不提供 EvolCore 提权或权限模式" },
      { command: "/restart /reload /upgrade /update /pair /diag", reason: "后台生命周期使用现有本机管理入口" },
      { command: "/loop /activity /chatmode /mention /file /memory /skill /thread", reason: "不复制 EvolCore 调度、聊天设置、记忆、技能或话题功能；附件随 /abcall 透传" },
      { command: "/sessions summary --summary /assistant context refresh", reason: "不提供模型总结或学习" },
    ],
  };
}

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
export function managerHelp(error?: string) {
  return {
    ...(error ? { error } : {}),
    instructions: [
      "通过 AUN 文本消息调用：将完整 command 作为消息正文发送给本管理 AID；/abcall 不是 AUN Ability 路径。",
      "先发送 /ablist，从返回的 agents[].id 选择本机桌面，并确认 callable 为 true；桌面ID 不是 AID 或显示名。示例中的桌面是否可用以查询结果为准。",
      "任务格式：/abcall <桌面ID> <消息正文>。例如 /abcall workbuddy 请生成一张夕阳下海边灯塔的图片。正文不能为空，可包含换行，并可随消息携带附件。",
      "每次只发送一条命令，不要添加 Markdown 代码围栏或命令外的解释。先按用户意图选择桌面，再把任务正文放在 /abcall 后；管理层不会从普通自然语言中猜测目标或自动派发。",
      "桌面执行结果通过当前 Peer 的原话题回传，管理层不做模型总结。需要只读汇集消息时使用 /absessions today 或 /absessions last。",
      "发送 /abhelp 可再次获取这份完整帮助。未确认完成的写操作应先查询，不要自动重试。",
    ],
    examples: [
      { description: "查询桌面ID和可调用状态", command: "/ablist" },
      { description: "将图片生成任务交给 WorkBuddy", command: "/abcall workbuddy 请生成一张夕阳下海边灯塔的图片" },
      { description: "将自然语言任务交给豆包", command: "/abcall doubao 请用三句话解释什么是流式消息" },
      { description: "只读汇集 WorkBuddy 今日消息", command: "/absessions today workbuddy" },
      { description: "只读汇集豆包最近四小时消息", command: "/absessions last 4h doubao" },
      { description: "查询身份及桌面绑定", command: "/abaid list" },
      { description: "查看完整帮助", command: "/abhelp" },
    ],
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

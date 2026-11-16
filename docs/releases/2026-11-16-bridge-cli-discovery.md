# Bridge 命令能力发现与图片中继正式发布

构建源码：main 提交 `eab60f7008a83cd0e04ab593dd779cc746d3e35c`。本次只用 `/abhelp`、`/ablist` 发现能力；不公开注册 bridge Ability，无需 Owner 验证。四包已通过 .246 真机验收后发布 npm，registry latest、完整性、隔离安装加载及全部发布文件 SHA256 复核通过。

| 包 | 上一正式版 | 本次版本 |
| --- | --- | --- |
| mu-agent-daemon | 1.0.89 | 1.0.95 |
| agent-bridge-manager | 1.0.0 | 1.0.2 |
| agent-bridge-aun | 1.0.68 | 1.0.70 |
| agent-bridge-doubao | 1.0.52 | 1.0.53 |

`/abhelp` 提供总能力、实时桌面目录及可直接发送的例子；`/ablist` 提供中文表格，`/ablist --json` 提供同源目录。上级 Agent 从已有 bridge 连接中选择，不要求用户手填 AID；实际执行 `/abcall doubao --ability agent/image/generate 请生成一张海边灯塔的图片`。能力未知、未声明、未就绪或未授权时拒绝派发；不排名、群发、失败转投。无命令格式的自然语言返回具体帮助，结果和附件回当前 Peer 原话题。

同时修复真机发现的插件启动/升级并发重复路由，以及 `/abaid bind --replace` 未解除旧绑定。后者复用已有解绑保护，新绑定失败不动旧关联；部分解绑失败明确提示未完成和查询当前状态，不删除身份密钥。

本地完整 npm test：1963 项，1955 通过、0 失败、8 个 Linux 不适用的平台测试跳过；专项 672/672。四包发布预检、build:packages、pack 文件集、隔离安装加载和 git diff --check 通过。故障回归均先观察旧实现失败。最近发布标签及 npm 实际 tarball 的逐文件差异见同名 JSON，不仅比较版本号。

.246 核心验证：1.0.94 → 1.0.95 故意健康失败后回滚至 1.0.94，再成功升级至 1.0.95，后台重启健康。core、manager、AUN、doubao 分别逐项核对 529、10、41、251 个文件哈希，与本地验收 tarball 一致。devproj 永久授权保留，其他插件版本保持。

原生 AUN SDK 以 devproj 进行 15 项真实命令检查：帮助、表格、能力 JSON、无能力拒绝、自然语言帮助、管理员创建新 AID 并自动批准、绑定替换及恢复、指定豆包聊天、生图。豆包生图约 28.4 秒，在原 devproj 话题收到 1,468,088 字节 PNG，下载与 SHA256 `b43194049e1ccb1982acef662fe269e0fb2b8f832784634047a6d2f7d9c4ed86` 校验通过；再用 devproj 原生 AUN 消息发送到与 lihui7 的主会话，状态 delivered。未使用 EvolCore 命令，也没有用文本确认代替图片。另用长文本任务验证流式透传：devproj 原话题在约 29 秒内收到 29 条文字分片，首段早于末段到达，最终结束标记正确。

限制：未验收上级模型自主选择，本轮是 SDK 指定命令闭环；未升级其他主机，未处理原有两个无关失败插件。两个验收 AID 保留但已解除桌面绑定，原豆包 AID `dbao_bridge_owner.agentid.cn` 唯一绑定已恢复。SDK 既存的后台任务/inline limit 警告未扩展修复，最终附件分片下载和送达断言通过。失败候选不发布、不打正式标签。

完整包完整性、registry 复核、话题和真机证据见同名 JSON。正式附注标签指向上述实际构建的 main 源码提交。

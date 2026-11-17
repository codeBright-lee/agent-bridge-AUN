# 上级管家绑定与桌面能力验证

本说明用于 `.246` 的 Bridge `bridge246.agentid.cn` 与上级管家 `devproj.agentid.cn`。不需要安装 EvolCore 才能运行 Bridge；目标 Agent 使用自己环境已有的认证 AUN 消息与原生持久技能接口。

绑定与解绑只作用于 **Bridge AID ↔ 上级管家 AID**。不对 WorkBuddy、DSH 等桌面插件进行绑定、解绑，不改变它们既有的 AID 关联。桌面插件由 Bridge 内部管理，后面的任务只用来验收调用路由，不是桌面绑定步骤；桌面增删或在线变化不需要重绑管家。

## 绑定之后，为什么下一次能够找到桌面能力

需要同时完成三项，缺少任意一项都不能宣称已经打通：

| 位置 | 保存或检查的内容 | 验证方式 |
| --- | --- | --- |
| Bridge | 绑定账本中的双端 AID、bindingId、Owner/关联及范围；manager 白名单与联系人准入 | `mab aun pair list --self bridge246.agentid.cn --json` 中当前记录是 `bound`；实际调用再次鉴权 |
| 管家自己的持久技能库 | `SKILL.md`、`references/connection.json`、`references/catalog.json`；仅当前管家启用，刷新并读回技能索引 | 管家报告实际技能名、保存位置、启用及索引读回结果；新会话须能发现此技能 |
| 每次调用时 | 向保存的 Bridge AID 查询 `/abhelp` 和 `/ablist --json`，按当前 `callable` 和声明的能力选桌面 | 真实目录、实际 `/abcall` 发送及桌面终态结果；消息传输 ACK 不能代替桌面完成 |

`connection.json` 保存 Bridge AID、管家 AID、绑定编号及消息模板，后续不需要用户重新提供 AID。`catalog.json` 保存安装时实际查询的桌面名称、状态和声明能力，技能的 description 需包含真实桌面名称与用途，供管家的技能索引发现。每次执行仍查询实时目录，安装快照不能保证桌面未来一直在线或拥有新能力。

Bridge 的 `bound` 回包直接带 `nextAction` 和上述三文件，管家应在同一次技能执行中继续保存、启用、刷新索引。`callerSetupStatus=reported_ready` 只是管家自报；它与我们实际核对的新会话发现和桌面调用结果分开记录。若管家没有本地持久技能接口或权限，必须明确报告“Bridge 已授权，本地登记未完成”，不能靠继续绑定解决，也不能伪造 ready。

## EvolCore 现有命令与远程登记边界

2026-11-17 已更新并只读核对 EvolCore `c6d1ec31`。内置 `ec-skill` 确有创建模板：`kits/skills/ec-skill/scripts/template/SKILL.md.tmpl`。技能正文及资料安装在本机级 `$EVOLCORE_HOME/skills/<技能名>/`；Agent 级只保存开关和生成的索引，不能把三文件直接塞到 Agent 级目录当作安装成功。

现有本机命令包括 `skill create`、`skill install`、`skill enable --level agent` 和 `skill refresh <当前AID>`；安装时不使用 `--enable`，避免本机级默认启用。创建和安装需要本机管理员权限，Agent 级启用及刷新仍受自身 Owner/admin 权限检查。命令或模板存在，不表示某个托管任务或远程 Menu 已获准使用。

若由 devproj 远程驱动主机操作，应使用当前认证 AID 发宿主已公开的 `menu.*` 请求，校验标准 `menu.response` 的业务结果。不能改 EvolCore、冒充 Owner、读取管理员凭据、切换脚本入口绕过拒绝，或用 Shell 直接写受管技能目录。Bridge 的白名单只授予 Bridge 调用权，不授予管家所在主机的控制权限。

本轮实际限制：devproj 向本机 Control AID `ec43850.agentid.cn` 发送只读 `menu.action name=cli action=exec args.argv=["skill","where","--json"]`，主机返回 `NOT_ALLOWED`，原因是 `DAEMON_OWNER_REQUIRED`。同时，上述版本的 `parseCliIntent` 没有识别 `skill` 命令，Control 入口也明确不支持 `name=cli`；因此不能把本机命令简单包成 Menu 后宣称远程创建可用，也不能只靠增加权限解决未公开的操作。现有 `/skill` 斜杠命令提供查询和刷新，不提供安装、创建或启用。

devproj 已自动绑定并获取真实目录，长期三文件已在本工程外生成并通过原生模板/安装逻辑的隔离验证；**尚未安装到真实 devproj，也未验证新会话发现**。这是宿主现有远程能力与鉴权的限制，不需要重新绑定。详细过程和证据见 [devproj 技能登记核对](verification/2026-11-17-devproj-skill-registration.md)。

## 操作绑定及解绑

1. 打开 `.246` 管理网页的 manager 插件行“绑定管家”入口，使用已有管理登录。
2. 选择 `bridge246.agentid.cn`，填写 `devproj.agentid.cn`，核对桌面范围后点“授权并生成邀请”。新邀请 24 小时有效。
3. 把下载的临时 `SKILL.md` 交给 devproj 执行。目标认证成功后自动保存准入，无需回 Bridge 再点“允许绑定”。临时邀请不能长期安装；长期技能由 bound 回包交付。
4. 需要重复测试时，在对应记录点“解绑”，再用相同 AID 生成新邀请。旧邀请不能恢复，管家须核对旧绑定已撤销后替换同名技能中的旧连接资料。

本机命令共用相同流程，创建与解绑使用已有管理会话：

```sh
mab aun pair create --self bridge246.agentid.cn --caller devproj.agentid.cn --json
mab aun pair list --self bridge246.agentid.cn --json
mab aun pair unbind <绑定ID或邀请ID> --json
```

没有认证执行的邀请可在网页“取消邀请”，或运行 `mab aun pair reject <邀请ID> --json`。旧十分钟邀请不延长、不自动批准，建议取消后重新生成。

解绑保留原先独立手工管理授权；devproj 已有这类授权时，解绑成功不等于彻底禁止它访问。若移除的是最后一个流程 Peer，manager 会停止，页面提示先配置真实管理来源并恢复服务，再创建新邀请；不写空名单或通配符。

## 你可以这样验证

先在执行 SKILL 的会话里让管家核对，发送：

> 请继续完成刚才的 Bridge 绑定技能，不要重新申请。报告真实 bindingState、Bridge AID、bindingId，以及本地长期技能名、实际保存路径、仅当前 Agent 启用与索引读回结果。查询真实 /ablist --json，将安装快照和真实桌面名称写入技能资料。没有接口或权限时明确说明，不把消息送达当作安装完成。

然后**新建一个与 devproj 的会话**，不再附 SKILL、不提供 Bridge AID，发送：

> 请通过已经绑定的 Bridge 查看可用桌面 Agent，列出当前可调用的桌面和已声明能力；先加载已安装技能，再查询实时目录，不根据记忆猜测。

通过条件：管家能从自己的技能索引找到本桥，使用保存的 `bridge246.agentid.cn` 查询真实目录，并区分可调用与未就绪。若仍追问 Bridge AID、找不到技能、只复述旧目录，说明持久登记或新会话发现未通过。

再在该新会话发送一次最小真实任务（可换为目录中可调用的桌面）：

> 请用已绑定 Bridge 下的 WorkBuddy 执行：只原样回复“管家桌面验证_20261117_A”，不要调用工具、不要读写文件、不要联网。等待桌面最终结果，报告实际桌面 ID 与返回内容。不要由你自己代答；状态未知时核查原任务，不要重复发送。

通过条件：实际通过 `/abcall workbuddy ...` 发送，Bridge 的 AUN 收到 devproj 的认证消息，manager 派发到 WorkBuddy，WorkBuddy 的实际结果经原话题返回且包含本次校验串。单看 Agent 最后回复无法排除它自行复述，须结合 Bridge 日志核实。同一串不要重复发送来掩盖超时；下一轮使用新的后缀。

最后可以换成一个实际需求，让管家根据 `/ablist --json` 声明的能力选择桌面。涉及文件、联网或其他外部动作时按该需求授权；本说明的随机串测试只验证路由和真实桌面执行，不代表所有业务能力都已验收。

## 日志及结果怎么核对

在 `.246` 的管理网页查看 AUN、manager 和 WorkBuddy 日志，按同一次时间窗口、来源 `devproj.agentid.cn`、话题和任务号关联：入站消息 → manager 派发 → 桌面开始/终态 → AUN 回包。核对次数各为一次，并使用当轮唯一校验串。绑定记录、插件健康和目录均不能替代任务闭环。

本机 devproj 可只读参考以下实际日志，不修改外部工程的私有状态：

```text
/home/lihui/.evolcore/agents/devproj.agentid.cn/sessions/aun#main#bridge246.agentid.cn/messages.jsonl
/home/lihui/.evolcore/logs/aun.log
/home/lihui/.evolcore/logs/daemon.log
```

Bridge 结果是独立加密私聊，可能进入与初始 Owner 任务不同的会话，所以回包包含完整下一步和技能资料。查看真实 `bridge.binding.result` 的状态，不猜测不存在的 `/bridge confirm`，也不建立二十分钟定时等待。

发现问题时记录绑定编号、时间、当前会话、目录结果和桌面最终结果；邀请 token、管理登录 token、私钥不放进日志截图或反馈文档。

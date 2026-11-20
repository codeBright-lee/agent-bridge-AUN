# 上级管家绑定与桌面能力验证

本说明用于 `.246` 的 Bridge `bridge246.agentid.cn` 与上级管家 `devproj.agentid.cn`。不需要安装 EvolCore 才能运行 Bridge；目标 Agent 使用自己环境已有的认证 AUN 消息与原生持久技能接口。

2026-11-19 起，当前 Bridge 发现流程可直接从 Owner 名录精确解析目标，不需要新建绑定或安装绑定技能。本文下面的绑定步骤只用于复核历史绑定。解绑历史绑定时，Bridge 会向上级管家发送通用清理说明，本地管理页也会展示同一段可复制文本；原管家按自身平台的技能管理接口或已有文件工具直接清理，无需安装清理技能，不依赖特定产品、命令或目录。说明包含 Bridge AID、管家 AID、旧 bindingId 和技能名，必须先核对技能 `references/connection.json` 或等价连接资料完全匹配，再删除旧技能、配套资料和专属启用项、索引及长期导航，并报告真实清理结果。后续使用免绑定发现流程，无需重新绑定。

绑定与解绑只作用于 **Bridge AID ↔ 上级管家 AID**。不对 WorkBuddy、DSH 等桌面插件进行绑定、解绑，不改变它们既有的 AID 关联。桌面插件由 Bridge 内部管理，后面的任务只用来验收调用路由，不是桌面绑定步骤；桌面增删或在线变化不需要重绑管家。

## 绑定之后，为什么下一次能够找到桌面能力

需要同时完成三项，缺少任意一项都不能宣称已经打通：

| 位置 | 保存或检查的内容 | 验证方式 |
| --- | --- | --- |
| Bridge | 绑定账本中的双端 AID、bindingId、Owner/关联及范围；manager 白名单与联系人准入 | `mab aun pair list --self bridge246.agentid.cn --json` 中当前记录是 `bound`；实际调用再次鉴权 |
| 管家自己的持久技能库 | `SKILL.md`、`references/connection.json`、`references/catalog.json`；官方技能仅当前管家启用并刷新索引；私有文件另保存长期路径导航 | 管家报告真实路径与索引或导航读回结果；新会话须能自行发现并读取此技能 |
| 每次调用时 | 向保存的 Bridge AID 查询 `/abhelp` 和 `/ablist --json`，按当前 `callable` 和声明的能力选桌面 | 真实目录、实际 `/abcall` 发送及桌面终态结果；消息传输 ACK 不能代替桌面完成 |

`connection.json` 保存 Bridge AID、管家 AID、绑定编号及消息模板，后续不需要用户重新提供 AID。`catalog.json` 保存安装时实际查询的桌面名称、状态和声明能力，技能的 description 需包含真实桌面名称与用途，供管家的技能索引发现。每次执行仍查询实时目录，安装快照不能保证桌面未来一直在线或拥有新能力。

临时绑定输入可以是普通文本，无需先安装一个技能。网页“复制绑定说明文本”包含目标身份、认证命令、期限和完整后续步骤；`mab aun pair create ... --json` 的兼容字段 `temporarySkill` 返回同一段文本。可选下载只是另一种交付方式。长期可复用的 `SKILL.md` 在绑定后才登记，邀请凭据不存入长期技能。

Bridge 的 `bound` 回包直接带 `nextAction` 和上述三文件，管家应继续持久登记。`callerSetupStatus=reported_ready` 只是管家自报；它与我们实际核对的新会话发现和桌面调用结果分开记录。若管家没有本地持久技能接口或权限，必须明确报告“Bridge 已授权，本地登记未完成”，不能靠继续绑定解决，也不能伪造 ready。

## EvolCore 现有命令与远程登记边界

2026-11-17 已更新并只读核对 EvolCore `c6d1ec31`。内置 `ec-skill` 确有创建模板：`kits/skills/ec-skill/scripts/template/SKILL.md.tmpl`。技能正文及资料安装在本机级 `$EVOLCORE_HOME/skills/<技能名>/`；Agent 级只保存开关和生成的索引，不能把三文件直接塞到 Agent 级目录当作安装成功。

现有本机命令包括 `skill create`、`skill install`、`skill enable --level agent` 和 `skill refresh <当前AID>`；先加载内置 `ec-skill`，按模板编写完整正文，校验后安装。安装时不使用 `--enable`，避免本机级默认启用。创建和安装需要 daemonowner 或真实授权的单次管理员任务，Agent 级启用及刷新仍受自身 Owner/admin 权限检查。获准任务可执行正式 `ec skill` 命令；禁止的是遭拒后更换脚本、环境或直接写受管开关来绕过。

另一条路径是 Owner 私聊中通过已有文件工具，将完整三文件保存到当前 Agent 的 `personal/skills/<技能名>/`，校验并回读。前提是当前任务确有该路径写权限；普通 Owner 不保证所有 runner 都能写项目外目录。该目录不会自动进入 EC 技能索引，因此还需在本 Agent 已有的 `personal/soul/03-duties.md` 或 `04-working-style.md` 保留技能绝对路径导航，保留原有职责，不保存邀请凭据。新会话必须能依据导航自行读取技能，不能要求用户每次再提供路径。只保存文件、只运行 refresh 或只报告“创建成功”都不满足此项目的下一次自动调用要求。

若由 devproj 远程驱动主机操作，应使用当前认证 AID 发宿主已公开的 `menu.*` 请求，校验标准 `menu.response` 的业务结果。不能改 EvolCore、冒充 Owner、读取管理员凭据、切换脚本入口绕过拒绝，或用 Shell 直接写受管技能目录。Bridge 的白名单只授予 Bridge 调用权，不授予管家所在主机的控制权限。

本轮实际限制：devproj 向本机 Control AID `ec43850.agentid.cn` 发送只读 `menu.action name=cli action=exec args.argv=["skill","where","--json"]`，主机返回 `NOT_ALLOWED`，原因是 `DAEMON_OWNER_REQUIRED`。同时，上述版本的 `parseCliIntent` 没有识别 `skill` 命令，Control 入口也明确不支持 `name=cli`；因此不能把本机命令简单包成 Menu 后宣称远程创建可用，也不能只靠增加权限解决未公开的操作。现有 `/skill` 斜杠命令提供查询和刷新，不提供安装、创建或启用。

devproj 已自动绑定并获取真实目录。16:21 由本机现有 ECWeb 管理 Menu 创建真实授权的单次任务，目标 Agent 经正式 `ec skill install/enable/refresh` 已完成三文件安装、仅 Agent 级启用和索引刷新；该单次任务已删除，未把 Agent 全局设为 fullaccess。新建 Owner 话题未提供 Bridge AID、技能名或路径，Agent 已自行命中技能并查询实时目录。桌面执行终态另行核验，不能从索引发现成功推断 WorkBuddy 调用成功。详细过程和证据见 [devproj 技能登记核对](verification/2026-11-17-devproj-skill-registration.md)。

## 历史绑定管理

当前 Bridge 发现流程通过 Owner 名录查找目标，无需创建新的 Bridge 绑定。ABWeb 的两处“绑定管家”入口已移除。以下仅记录旧绑定兼容：通过 AUN channel 管理页查看或解绑历史记录；解绑后把页面显示的清理说明交给原管家执行。旧邀请不能恢复；技能身份或旧 bindingId 不匹配时不得删除。不要为适配当前发现流程新建绑定或替换旧技能。

本机命令共用相同流程，创建与解绑使用已有管理会话：

```sh
mab aun pair create --self bridge246.agentid.cn --caller devproj.agentid.cn --json
mab aun pair list --self bridge246.agentid.cn --json
mab aun pair unbind <绑定ID或邀请ID> --json
```

没有认证执行的邀请可在网页“取消邀请”，或运行 `mab aun pair reject <邀请ID> --json`。旧十分钟邀请不延长、不自动批准，建议取消后重新生成。

解绑保留原先独立手工管理授权；devproj 已有这类授权时，解绑成功不等于彻底禁止它访问。若移除的是最后一个流程 Peer，manager 会停止，页面提示先配置真实管理来源并恢复服务，再创建新邀请；不写空名单或通配符。

## 旧绑定技能清理验证（2026-11-19）

源码提交 `010c86594c5a5d62e7efb51c6081eb2f6cb8225c` 保留原解绑事务，在 `unbind` / `revoke` 回包和旧绑定状态通知中附加通用 `cleanupInstruction`。网页原“解绑”完成后展示清理文本及复制按钮；切换 Bridge 或管家输入时清空旧文本。清理按双端 AID、旧 bindingId 和稳定技能名定位；未生成绑定编号的旧申请不生成虚构清理目标。

首次清理说明只要求管家使用已有权限操作，没有把“普通消息会落入访客/只读会话”及“共享技能库删除需主机管理员授权”写成前置，导致 devproj 收到说明后在普通 Owner 会话执行 `ec skill remove`，被 `DAEMON_OWNER_REQUIRED` 拒绝。修正后的说明要求先核验当前授权；只读会话停止命令重试，由技能所在主机的 Owner 通过正式管理入口创建针对原管家的单次授权管理任务。消息正文不能提升权限。没有该管理入口或授权时，必须报告未完成，不能把通知送达当成删除成功。

权限前置修正提交为 `0f11dd6`。本机 AUN 页面和协议专项 60/60 通过；完整隔离快照 2263 项、2244 通过、19 跳过、0 失败，所有候选包文件均与该快照逐文件一致。共享工作区完整测试为 2272 项、2251 通过、20 跳过、1 失败，失败来自另一任务尚未提交的 WorkBuddy 卸载 EXE 测试，未纳入候选包。AUN 打包预检、48 文件清单、隔离实际安装与入口加载、`git diff --check` 通过。

修正包在 `.246` 独立目录 `C:\Users\molian\aun-bridge-cleanup-auth-0f11dd6` 实际安装加载，页面和协议专项 60/60 通过，tarball SHA256 为 `51d7eb475d60b88038b9fdf2feb04d6456cfed2c91995f0483ec84f3f2f4e01e`。这是按源码提交区分的隔离测试包，没有正式发布或替换在线插件，未取得 devproj 技能删除权限，也未宣称真实 AUN 清理闭环通过。

已提交主线加本轮文件的独立快照通过完整 `npm test`（包含 `npm run build:packages`）：2263 项、2244 通过、19 跳过、0 失败；AUN 页面和协议专项 60/60 通过，AUN 打包预检、48 个包文件清单、隔离安装加载及 `git diff --check` 通过。19 个跳过项为既有 Windows 专项及托管 TMPDIR 限制下的跨文件系统场景。主工作区另一轮完整测试受并行千问布局改动影响，出现一项 `qwenwork-native-task-state.test.ts` 失败，故使用与本次提交逐文件一致的隔离快照验收，没有把其他任务的未提交代码放入候选包。

对应 AUN 候选包在 `.246` 的 `C:\Users\molian\aun-bridge-unbind-010c865` 全新目录安装，Windows 入口及版本核对通过，同一页面和协议专项 60/60 通过；本地和远端 tarball SHA256 均为 `ea5363349eb4d28c3228efb983af70dfffa47e1ba42111494c638e101acdbcb5`。这是隔离验证，协议用例使用测试传输，不等同于真实 AUN 清理闭环；未替换在线包、重启在线后台或发布 npm。

真实状态通过 `.246` 原 `pair list` 接口核对：`bridge246.agentid.cn` ↔ `devproj.agentid.cn` 的 `c5c99b30-d823-41d5-825c-71c35b56933b` 已为 `revoked`，无需重复解绑。本机原技能 `bridge-desktop-78e464c11998bc9a1669cfb9b735b4f6` 的连接资料仍完全匹配。

本轮已向 devproj 主话题发出清理对话（消息 `m-d645873890b04a3eb78f78a0b36aa734`）。devproj 实际回复其接收会话为 visitor/readonly，技能命令也被旧托管入口拒绝，明确未执行清理；当前 Owner 任务使用正式 `ec skill remove` 同样返回“本机级技能仅限 daemonowner 删除”。随后只读回查技能仍存在。尚需宿主正式授权的管理任务完成删除、启用项清理及 devproj 索引刷新；未改权限、未绕过拒绝、未将送达或 Bridge 已解绑记为上级技能已清除。

## ABWeb 绑定入口移除测试版本（2026-11-20）

源码提交 `ebd2a51` 移除了 ABWeb 插件操作行和 AUN 身份列表中的“绑定管家”入口，并停止 AUN 页面加载时对旧 `/status` 命令的探测。专项测试 17/17 通过；完整 `npm test` 为 2288 项、2264 通过、24 跳过、0 失败。ABWeb 与 AUN 包预检、隔离安装加载和 `git diff --check` 均通过。

两个候选包已通过 `.246` 后台插件升级 API 安装到实际运行目录，未发布 npm。ABWeb 候选的包版本仍为原在线版本 `1.0.28`，通过候选 tarball 替换了同版本文件；AUN 升至 `1.0.76-test.20261119.2`。更新前的两个完整包目录备份在 `C:\Users\molian\AppData\Roaming\agent-bridge\state\backups\abweb-binding-removal-ebd2a51\`。后台没有重启；AUN 插件热重载后 26 个 AUN 身份仍全部连接，健康接口为 `ok`，ABWeb 与 AUN 均为 `ready`。

| 包 | 版本 | 本地与远端 tarball SHA256 |
| --- | --- | --- |
| `agent-bridge-abweb` | `1.0.28` | `f36794dc6f7d8e2efc885c4fbf796887b1510d942b3bd9ab3f4d007e063c0839` |
| `agent-bridge-aun` | `1.0.76-test.20261119.2` | `6caf82f5d1c92069fb533854df40b7a933422682b4b62bd8322363eb04408fb0` |

远端候选目录的 `npm list --depth=0` 仅列出上述两个包；Node 成功加载 `AbwebPlugin` 与 `AunPlugin` 入口。真实管理页 `/abweb/`、AUN 设置页 `/abweb/channels/aun` 及两个 `app.js` 均返回 HTTP 200，缓存策略为 `no-store`。四个 HTTP 响应的 SHA256 与源码静态资源完全一致：

| `.246` HTTP 资源 | SHA256 |
| --- | --- |
| `/abweb/` | `9335ac7dd2b910a3f8183e2861dc3f337819716f04f049d5859df0e9cb01ce70` |
| `/abweb/app.js` | `33bf552d0db81167c620f1e8a3de768d8f469fb4355e9385f2e8c209a9fea5ba` |
| `/abweb/channels/aun` | `56c1ece8f564d3806eb00f8abde3e69121e2607f165cd88be4f47c2c42cfebd4` |
| `/abweb/channels/aun/app.js` | `445ebdaf90ee42dbe7cf9bed85e765669b56177204f3bc88d005b7ee2e9ebb70` |

页面检查确认 ABWeb 不再含绑定入口，AUN 身份页不再含跳转绑定页的链接，也不再发出旧状态探测。该版本仅供本机测试，未发布 npm。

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

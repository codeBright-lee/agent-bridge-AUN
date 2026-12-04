# .246 安装后关联与真实对话验收

日期：2026-12-04，北京时间。发送端为本机 `molianvm / 192.168.31.239` 正在运行的 `devproj.agentid.cn`，目标为 `molian@192.168.31.246 / DESKTOP-HANKUMD`。本轮接续 12 月 3 日由真实 WorkBuddy 完成的重装，没有再次卸载或重装后台、WorkBuddy、千问等桌面客户端。

## DSH Chrome 与轻量 Skill

通过正式 AUN 解绑接口取消 `dsh-chrome-d6fc963062f5.agentid.cn -> dsh-chrome`，保留身份及私钥；其余原有 11 条关联逐项核对保留。DSH 桌面的 `dshfor246.agentid.cn -> dsh` 不受影响。

安装器在自动发现候选中排除 `dsh-chrome`，不修改共享办公插件列表。回归覆盖首次安装和续装已有计划，确认不检查、创建或关联 DSH Chrome，WorkBuddy、千问关联继续正常。旧实现下测试按预期失败；修改后 TypeScript 编译和相关检查通过：43 项中 33 项通过、10 项因 Linux 环境跳过 Windows 专用用例，失败 0；`git diff --check` 通过。

代码先提交到 `0751e23fdb85fa63b3bb877e1b86aca61e95e474`，再打包 Skill `1.0.113` 并部署到 `.246` 的 `C:\Users\molian\.workbuddy\skills\agent-bridge-install`。真实 Node/npm 预检通过；直接调用新版自动关联模块复核真实后台，结果为新关联 0、保留办公关联 6、失败 0，全部 11 条关联前后一致，没有访问 DSH Chrome 的配置或关联接口。本次没有重复运行完整下载安装流程，也没有冒称新版全量安装由 WorkBuddy 再执行过。

ZIP 为 `660690` 字节，SHA-256 为 `f56098dcf9224f94dd2832bbb05165a92f4872a966aa18ee10b571da0f5265e8`，仅含技能及执行工具，没有后台、插件、旧版本包或 Node 运行时，软件包继续从 npm 下载。本机交付物为 `dist/installer/agent-bridge-install-skill/agent-bridge-install.zip`；已复制到 `.246` 实际桌面 `C:\Users\molian\Desktop\agent-bridge-install.zip` 并核对完整性。桌面原有一个本工程 MSI 保留，本轮未交付新版 MSI。没有发布 npm 或升级其它主机。

## 真实 devproj 发消息与回包

通过现有 `ecmsg --selfmode` 将一次测试委托给正在运行的 devproj，再由它在对应话题执行 `ecmsg send ... --encrypt yes`。没有加载 devproj 私钥、创建替代 SDK 发送方或修改 EvolCore。正式发送前的一次 CLI 参数错误明确未投递，修正后才发送测试。

模型题使用随机验收码和本地确定的加法结果；逐项核对消息的发件人、收件人、话题、消息 ID、加密标记、验收码及答案。仅插件 ready、发送成功或错误回执均不算对话通过。Bridge 管理员为命令型，使用只读 `/abstatus` 核验。

| 关联 | 实际结果 |
| --- | --- |
| DSH：`dshfor246.agentid.cn` | 正确返回 `AB246_DSH_CA03DFF2 75` |
| 个人助理：`pa246.agentid.cn` | 正确返回 `AB246_PERSONAL_ASSISTANT_C1F0AFB2 57` |
| 千问：`qw246.agentid.cn` | 清空经授权备份的草稿后，正确返回 `AB246_QWEN_CLEARED_30FE82FA 67` |
| Hermes：`hms246.agentid.cn` | 正确返回 `AB246_HERMES_7A418528 61` |
| WorkBuddy：`workbuddy246.agentid.cn` | 正确返回 `AB246_WORKBUDDY_F0705DBD 71` |
| 豆包：`doubao246.agentid.cn` | 正确返回 `AB246_DOUBAO_4C9740AF 101` |
| Bridge：`bridge246.agentid.cn` | 收到“桌面 Agent 管理员：就绪”、后台 `1.0.101`；正文另显示“管理 AID：未配置”，不据此声称全部管理配置正确 |
| ZCode：`zcode246.agentid.cn` | 没有正确回包；插件失败，CDP `9231` 未就绪，按先前要求不做专门修复 |
| Codex 通道：`codex-tunnel246-1120.agentid.cn` | 没有正确回包；插件 `1.0.8` 因 `CODEX_PEER_IDENTITY_MISMATCH` 启动失败，未绕过身份或提权检查 |
| Claude Code 通道：`cc-tunnel-246-20261120.agentid.cn` | 插件 `1.0.4` 就绪并恢复 AID 连接后，两次独立测试均返回新话题终端 `60000ms` 未就绪；未收到正确模型答案 |
| 飞书桌面：`feishu246.agentid.cn` | 没有正确回包；旧关联保留但缺少 `feishu-desktop` 插件，npm 的 `agent-bridge-feishu-desktop` 查询返回 `E404` |

按 11 个不同关联统计：6 个模型对话通过、1 个管理员状态回包通过、4 个失败或受阻，**整体验收未通过**。

重装后的后台最初未加载 Codex/Claude 通道插件，本轮使用正式插件安装入口恢复 npm 包。启动 AUN 时曾因插件不存在跳过旧绑定；Claude 插件恢复后，通过正式 AID 接口重连相同身份。原测试随后得到明确失败回执，再使用不同验收码发出一次独立检查，仍是相同终端未就绪错误，没有反复补发或新开多个话题窗口。

## 千问草稿保护

首次千问测试明确报“输入框含有未发送内容”。只读检查确认草稿为 47 字，既不是本轮测试题，也不是后台健康提示。用户明确选择“备份后临时清空，测试后恢复”后，先将原文及页面状态保存在远端临时目录，再复用现有草稿恢复实现清空，使用新话题及新验收码测试。

正确回包到达后，返回原首页并通过原生输入事件恢复原文，核对仍为 47 字，SHA-256 为 `b2a64cf8bdec131711ed0624c6f8c68c2d4940154fe75152258886e8759a0127`，与备份一致。没有发送原草稿；仓库不保存其正文。备份在远端 `C:\Users\molian\AppData\Local\Temp\agentbridge-dialogue-246-20261204\qwen-draft-backup.json`。

## 后台最终状态与证据

本轮通过原正式启动入口启动已安装后台 `1.0.101`，PID `37580`、端口 `26107`，仅用临时 SSH 宿主保持本次功能验收。期间健康为 `ok`，未登记计划任务或登录自启。

北京时间 `10:32:40` 释放临时宿主；`10:33:01` 复查 PID 已不存在，健康接口无法连接。最终仍为已安装、后台停止、`autostart: false`，**独立常驻验收仍未通过**，沿用用户此前暂缓普通桌面终端操作的决定。未把临时宿主运行计为常驻通过。

精简证据见同名 JSON，包含所有测试的消息 ID、原话题、加密标记和实际回包。原始对话、测试输出及复核脚本保存在本机 `/home/lihui/dev-lih/agent_bridge-evidence/2026-12-04-install-dialogue-246/`；远端证据目录为上述临时目录。未运行攻击性测试，未修复无关联的 ChatGPT/Codex CLI 失败项。

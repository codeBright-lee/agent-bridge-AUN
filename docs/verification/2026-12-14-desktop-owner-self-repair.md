# 桌面 Owner 编辑、自身归属与好友调用验收

本轮修复 Owner 输入无法清空和修改的问题，留空表示以 Bridge 自身为 Owner。归属请求通过 AUN SDK 提交 Gateway，取得操作号后核验声明与归属共识；不会只改本地配置便显示成功。已锁定的外部 Owner 仍遵守正式转移权限要求。

源码提交：`8c0453b51ffc999f35209b1824d7a8812057b9e2`，分支 `fix/desktop-agent-table`。桌面候选 `1.0.135`，AUN 候选 `1.0.93-test.20261214.2`。未发布 npm，未合并主线。结构化证据见 [同名 JSON](2026-12-14-desktop-owner-self-repair.json)。

## 本地验证

| 项目 | 结果 |
| --- | --- |
| 完整 `TMPDIR=/tmp npm test` | 3530 项，3492 通过、0 失败、38 跳过 |
| Owner、好友与自动关联专项复测 | 168 项通过 |
| 独立审查专项 | 98 项通过，无阻塞问题 |
| 桌面 UI 回归 / CLI 自检 | 78 项 / 23 项通过 |
| .NET Release | 0 警告、0 错误 |
| AUN 包预检、dry-run、隔离安装与加载 | 通过，56 个包内文件逐项匹配 |

完整测试先前出现并发负载下的会话进程退出与流式等待超时，随后完整重跑通过；未放宽断言或给产品增加重试。38 个跳过项来自既有的平台或真机条件限制，不能替代以下真机验收。

## .246 真实 Gateway 与部署

使用独立测试身份，经真实 SDK/Gateway 验证未锁定的旧 Owner 声明改为自身，最终形成锁定共识；受管 Agent 归 Bridge。`friend.invite.v1` 好友同意、拒绝、各 Agent 白名单隔离、审批记录和白名单重启恢复通过。同 Owner 内部联系人准入已核验，未在该步骤发送聊天。

候选 AUN 已部署并重启 daemon，实际运行版本为 `1.0.93-test.20261214.2`；原 11 条关联、身份分组和白名单保留。SSH 会话退出会结束其子进程，因此通过已有 `aba` 用户会话任务恢复常驻，另一个 SSH 会话确认健康状态为 `ok`。保留部署前插件备份，可用于回退。

该机只更新 AUN 候选，未安装 `1.0.135` 桌面 MSI。

## .193 普通用户安装与界面

| 项目 | 结果 |
| --- | --- |
| MSI | `agent-bridge-desktop-1.0.135.msi`，115065899 字节 |
| SHA256 | `535e5200e7e8d54620f3969e3f27825970d7e6beb3bd151dc641e7d90e728623` |
| 权限与退出码 | 普通用户，`elevated=false`，退出码 `0` |
| 包内文件 | 3331 个配套文件、218 个桌面文件核验通过 |
| 桌面与开始菜单快捷方式 | 均指向用户安装目录中的 `agent-bridge-desktop.exe` |
| 安装保留 | 后台 `1.0.111`、原身份、Owner、关联和配置保留 |

真实窗口验证 Owner 输入可以编辑、清空，切换页面和刷新后保留草稿。留空提交核验自身 Owner `bridge-a1b2c3.agentid.cn`，沿用操作号 `7d9c2293-970f-4632-bbe9-ffffd85df044`，没有重复发送。

第二页 WorkBuddy、豆包两行均已勾选且控件可操作。通过真实快捷方式启动后，`status`、`scan`、`inspection-status`、`network-status` 四个维护命令均返回有效 JSON；EXE 版本为 `1.0.135+8c0453b51ffc999f35209b1824d7a8812057b9e2`。

安装包已放在 `C:\Users\molian\Desktop\agent-bridge-desktop-1.0.135.msi`。先复制并核验新版，再删除旧版 `1.0.132`；重新列举确认桌面本工程只剩新版 MSI。临时 Owner 和最终验收计划任务已删除，正式后台任务保留。

首次安装验收前置探测因后台地址残留而连接失败，尚未执行 MSI；恢复后台后重试。第二次 MSI 和文件核验成功，但验收脚本只等 3 秒便判断桌面未运行；随后真实快捷方式和窗口自动化复核通过。两次原始失败证据均保留，未据此修改产品逻辑。

## .193 添加好友并调用 WorkBuddy

| 角色 | AID |
| --- | --- |
| Bridge 自身与两个 Agent 的 Owner | `bridge-a1b2c3.agentid.cn` |
| WorkBuddy，直接添加好友的目标 | `wb80648.agentid.cn` |
| 豆包 | `doubao-dkzsl0.agentid.cn` |
| 独立外部验收身份 | `chk-f0aeba.agentid.cn` |

真实外部身份向 WorkBuddy AID 发送好友邀请，由 Bridge Owner 审批后，收到加密的正式 `accepted` 结果。该申请人只进入 WorkBuddy 白名单，豆包白名单保持为空；两项好友查询均无错误，`canApprove=true`。

随后真实调用 WorkBuddy，收到精确回复 `巡检通过a7ee02`，会话为 `check-8d4a6a6c-81c9-4a08-b616-b0e934c3815a`，好友申请号为 `e2f9921a9e6b21f3f854cc6f66896804be8f7b35aeb26802aa983f34cdb10b6a`。本轮没有重测手机实体 App，不把 SDK 验收等同为手机验收；也不以 WorkBuddy 的结果代表豆包外部好友聊天已验收。

## 尚存问题与证据位置

安装器续跑自带消息测试时，`installer/node/desktop-tasks.ts` 的 `persist` 将 `status.json.<pid>.new` 重命名为 `status.json`，发生一次 Windows `EPERM` 文件占用，任务 `d9719ba3-010b-4075-98d9-c84af57b06df` 仍报告失败。两个 Agent 关联已保存，之后独立 WorkBuddy 好友调用通过；这不能算全新安装全部自动步骤验收通过。该问题未修复，不能发布为全部验收通过的正式 npm 版本。

本机原始证据：`/tmp/bridge-owner-135-verified-full.log`、`/tmp/bridge-owner-135-resume-special.log`、`/tmp/bridge-owner-135-gateway-246.json`、`/tmp/bridge-owner-135-persistent-246.json`、`/tmp/bridge-owner-135-evidence-193-final.json`、`/tmp/bridge-owner-135-closeout-193.json`。`.193` 的对应证据保存在 `C:\Users\molian\agent-bridge-msi-1.0.135` 和 `C:\Users\molian\agent-bridge-owner-1.0.135`。

本轮未修改 ACP-APP 或 EvolCore。

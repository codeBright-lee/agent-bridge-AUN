# .246 仅卸载 AgentBridge 后由 WorkBuddy 重装

日期：2026-12-03，北京时间。本记录接续同日的 WorkBuddy npm 安装 Skill 验收，按用户再次明确的范围执行：保留 WorkBuddy、千问办公等桌面 Agent 安装，只卸载本工程 AgentBridge，再让真实 WorkBuddy 执行已有安装脚本。

## 卸载范围与桌面客户端保留

使用本机现有 `node/entry.js uninstall`，未传入 `--remove-data=1` 或 `--remove-bindings=1`。先确认没有运行中的 Bridge 后台，再将本工程托管 npm 插件移到备份，调用原卸载入口清理本工程包和命令；卸载后将本工程安装目录移到备份，完成活动安装移除。

备份位于 `C:\Users\molian\AppData\Local\Temp\mab-install-skill-20261203-v1\reinstall-preserve-desktop`。`managed-plugin-packages` 保存原托管插件，`removed-agentbridge-install` 保存原后台、独立运行环境和日志，另保存原 AUN 配置、安装进度与 `.mab` 路径快照。未复制或读取 `.evolcore` 私钥正文，原身份库、配置及会话保留。

没有调用 WorkBuddy、千问办公、DSH、豆包、Hermes 或 ZCode 的卸载器，没有删除它们的安装目录或用户数据。对当前可确认的四个桌面主程序，在卸载前、卸载后和重装后比较 SHA-256，均一致：

| 桌面客户端 | 结果 |
| --- | --- |
| WorkBuddy | 安装文件保留，未关闭或重启 WorkBuddy |
| 千问办公 `QwenWorkCN.exe` | 原 `2.4.3-26120204` 安装文件保留 |
| DeepSeek Harness | 安装文件保留 |
| ZCode | 安装文件保留，未做专门更新或修复 |

完整路径和校验值见同名 JSON。原 11 条 AID 关联在卸载前后及重装后逐项核对保留。

## 真实 WorkBuddy 执行

继续使用 Skill 安装器 `1.0.112`，源码提交为 `9d7a747c20c0548e90b006fd4ff1ac3f80391b8d`。本轮没有修改产品代码或重新打包 Skill。

通过 WorkBuddy 原有 CDP `50393` 创建真实桌面任务，会话为 `ecfdbb84-d809-4317-8243-2ad31145252f`，要求读取 `C:\Users\molian\.workbuddy\skills\agent-bridge-install\SKILL.md`，按顺序运行：

```text
node scripts/install.cjs --preview
node scripts/install.cjs --owner lihui7.agentid.cn --no-autostart
```

安装由 WorkBuddy 执行，SSH 仅负责先前卸载、只读复查及按授权确认原生菜单，没有在 SSH 中代跑安装冒充 WorkBuddy 成功。明确要求保留桌面客户端，不添加 `--allow-workbuddy-restart`，不修改脚本或编写替代安装逻辑。

预检通过，使用 WorkBuddy 自带 Node.js `22.22.2` 和 npm `10.9.7`。首轮再次在 AUN 运行锁释放和回滚清理处触发批量删除保护，后台未通过健康检查；出现对应安装命令的原生菜单后，使用用户已有的本次安装清理授权确认“允许本次删除”，未修改全局安全策略。

续装于 `2026-12-03T11:54:01.259Z` 通过后台就绪检查，后台 `1.0.101`、PID `14240`、端口 `26107`。`2026-12-03T11:59:17.802Z` 安装日志写入配置完成；进度为 `completed: true`、`failures: []`。原生 WorkBuddy 已结束的助手消息报告预检与正式安装退出码均为 `0`，与进度文件和日志一致。CDP 等待器没有自动读出终态，另行读取原生任务历史确认后关闭临时读取器，没有为读取等待重复提交安装。

Bridge 继续为 `bridge246.agentid.cn`，Owner 为 `lihui7.agentid.cn`。原六条办公客户端关联保留。脚本额外发现已有 DSH Chrome 插件没有单独关联，按技能创建并核验 `dsh-chrome-d6fc963062f5.agentid.cn -> dsh-chrome`，Owner 为 Bridge；没有重新安装 DSH 桌面。总关联从 11 条增至 12 条，关联失败 0 条。

独立检查后台包清单、安装清单及 npm 锁文件，确认后台版本为 registry latest `1.0.101`，锁文件完整性匹配 registry。任务结束前，健康接口为 `ok`，WorkBuddy 插件 `1.1.48`、AUN `1.0.84` 和 ABWeb `1.0.31` 为 `ready`。未就绪插件的升级按 Skill 跳过，因此本轮不能称为所有插件均为最新版本。

## 最终状态与未通过项

`2026-12-03T12:01:28.891Z` 复查：原生 WorkBuddy 任务不再生成、无确认和草稿；桌面主程序校验值一致，原 11 条关联与新增 DSH Chrome 关联均在。后台和安装进程列表为空，健康接口连接失败，地址文件仍是旧 PID `14240`。

**本轮已完成指定范围的卸载及 WorkBuddy 重装；最终为已安装、后台未运行，任务结束后的常驻问题仍未解决。** `.mab/paths.json` 的 `autostart` 为 `false`，没有登记登录自启。沿用用户此前“暂时无法操作，先保留验收记录”的决定，没有要求用户重复执行普通桌面终端验收，也没有改用其它入口绕过 WorkBuddy 的任务计划限制。

未重复执行本次重装后的加密回包和重启验收；上一轮已通过的通信只能作为历史记录。ZCode 原安装和关联保留，没有专门兼容修复；整体后台启动仍会按原配置尝试加载它，不能声称完全没有启动尝试。未修复既有 ChatGPT、Codex CLI 等失败项，未发布 npm、未升级其它主机。

原始证据在上述远端备份目录的 `before.json`、`uninstall-result.json`、`final-result.json`、`workbuddy-request.txt`，以及新安装目录的 `maintenance.log` 和 `daemon-startup.log`。本机副本在 `/tmp/agent-bridge-npm-skill-20261203/evidence/reinstall-preserve-desktop/`，精简证据见同名 JSON。

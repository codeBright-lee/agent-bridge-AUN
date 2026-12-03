# WorkBuddy npm 安装 Skill 与 .246 实装记录

后续用户明确仅卸载 AgentBridge、保留桌面客户端并要求再次重装；最新执行结果见 [仅卸载 AgentBridge 后由 WorkBuddy 重装](2026-12-03-agentbridge-only-reinstall-246.md)。本文保留上一轮验收事实。

## 交付物与本地验证

用户指定使用标准 Skill，脚本集中在技能的 `scripts/` 内，后台及插件直接从 npm 下载，避免维护带旧版本的后台 ZIP。

- 初始实现提交：`618c9c92a1e28bdc512fb3c311601f0efdfb136f`；跳过未就绪插件的最终源码提交：`9d7a747c20c0548e90b006fd4ff1ac3f80391b8d`，均已合入 `main`。
- Skill 安装器 `1.0.112`。ZIP：`agent-bridge-install.zip`，660,674 字节；SHA-256：`bc5ee15e1e9a61307abfbc6b299e1ffd613eb41238be4428c1fd30cd3a30fadf`。
- ZIP 内只有标准 `SKILL.md`、入口脚本、已有安装器编译模块、Windows 辅助程序及来源清单；不包含 Node.js、npm、后台包或插件版本。
- 最终完整 `npm test`：2,860 项，2,831 通过、29 项平台条件跳过、0 失败。最终安装专项 22 项通过；Skill 元数据校验、构建及 `git diff --check` 通过。原始日志在 `/tmp/agent-bridge-npm-skill-20261203/npm-test-preserve-unready.log` 与同目录的 `focused-preserve-unready.log`。
- Linux 隔离实际安装 `mu-agent-daemon@latest` 并检查后台入口、内置插件清单及 schema 通过，registry 返回后台 `1.0.101`。
- 独立审查发现的首次安装辅助程序路径、跨盘暂存和回滚备份问题已修复；安装器通过 AUN 已核验接口接受有效的缓存共识，回归通过。

## .246 卸载与备份

使用项目指定 SSH 密钥登录 `molian@192.168.31.246`，主机为 `DESKTOP-HANKUMD`。实际桌面是 `C:\Users\molian\Desktop`。原后台为全局 npm 安装，另保留 `Maintenance.exe` 旧维护入口；原 WorkBuddy CDP 端口为 `50393`。

备份位于 `C:\Users\molian\AppData\Local\Temp\mab-install-skill-20261203-v1\backup`，包括原全局后台、在用托管插件、配置与会话、`.mab` 路径信息及 `mab-task.xml`。没有读取、输出或改写私钥正文；共享身份库保留。可重新下载的历史升级缓存与测试目录未纳入有效配置备份。

先提取旧 EXE 的原卸载脚本。它先后触发历史上的退出进程误判、PowerShell 5.1 `node -e` 引号问题；改用仓库已有修正版后，仍遇到桌面进程占用旧全局目录。仅对已核对的本工程包逐项清理文件，保留被占用的空目录，没有关闭 WorkBuddy 或删除其它软件。

最终卸载核验：旧后台包清单已删除，后台已停止，旧启动任务已移除，原 11 条办公 AID 关联完整保留。历史测试续装记录 `bridge246-verify-1116-v2.agentid.cn` 已归档，不复用它冒充当前 `bridge246.agentid.cn`。当前 Bridge 的已核验 Owner 为 `lihui7.agentid.cn`。

## 真实 WorkBuddy 执行结果

Skill 解压到 `C:\Users\molian\.workbuddy\skills\agent-bridge-install`，ZIP SHA-256 与构建机一致。通过真实 WorkBuddy 桌面任务读取技能并调用脚本，未在 SSH 中代跑安装冒充 WorkBuddy 成功。

1. WorkBuddy 使用自带 Node.js `22.22.2` 和 npm `10.9.7`，预检通过，下载并校验后台 `1.0.101`。
2. 首轮默认命令在 `schtasks.exe /Query` 被 WorkBuddy 安全策略拒绝，返回 `spawn EPERM`，未成功切换。临时目录清理也触发 `SAFE_DELETE_BULK_CONFIRM_REQUIRED`。
3. 确认旧 `mab` 任务不存在，说明不登记自启的后果后，使用已有 `--no-autostart` 模式重试。后台一度启动并写入地址，但继承了 WorkBuddy 的删除保护，AUN 身份锁释放被拒，180 秒内未通过安装器健康验收。
4. 回滚同样被批量删除保护阻止，保留回滚目录 `.npm-rollback-SJBQWL` 和现场。WorkBuddy 显示“累计删除数量 50 项，阈值 50”，菜单提供“允许本次删除”和“取消删除”。用户随后明确批准这一次安装清理；按该持续授权，在原生菜单确认同一次安装所需的清理，没有修改全局安全策略。
5. 批准后的一轮在 ZCode 更新失败处退出。用户要求 ZCode 暂不处理，安装器据此修复为：对原本未就绪或已停止的插件保留现状，仅更新 `ready/degraded` 插件。回归、完整测试、提交后，交付 `1.0.112` Skill，再由同一真实 WorkBuddy 会话执行。
6. 最终安装日志在 `2026-12-03T09:42:14.603Z` 写入配置完成，进度文件为 `completed: true`、`failures: []`；WorkBuddy 报告真实退出码 `0`。这是经历安全确认和修复后的续装，不能描述为首次无需确认的一次成功。

## 安装后独立核验

以下检查直接读取后台接口、文件及真实消息，不以 WorkBuddy 的总结代替验证。

- npm 后台为 `mu-agent-daemon@1.0.101`，清单和锁文件版本一致，锁文件完整性与 registry 一致。已就绪插件版本与 npm latest 一致；尚未就绪插件显式记录跳过。
- 现有 Bridge `bridge246.agentid.cn` 的声明 Owner 为 `lihui7.agentid.cn`，AUN 验签归属回读为 `consensus`。没有新建测试 Bridge，也没有转移已有归属。
- 原 11 条关联全部保留；本次自动配置核对豆包、DSH、Hermes、千问、WorkBuddy、ZCode 六条现有关联，新增 0 条、失败 0 条。保留关联不等于所有客户端就绪。
- 通过安装后的正式 `node/entry.js cli restart` 入口验证重启，PID `38068` 变为 `30056`，健康为 `ok`，AUN 就绪，关联前后一致。重启后按已有 API 单独启动 WorkBuddy 和 manager，WorkBuddy 复用原 CDP `50393`，状态为 `ready`，未关闭现有 WorkBuddy 桌面。
- 真实 Peer `sdk31-246-100932.agentid.cn` 向 `workbuddy246.agentid.cn` 发送加密新话题，收到同来源、同话题、加密回复 `SKILL_INSTALL_f535c838`；消息发送状态为 `delivered`，完成于 `2026-12-03T09:52:33.403Z`。第一次探测早于 WorkBuddy 插件就绪，没有收到回复；就绪后用全新话题重试通过，没有重放原任务。
- ZCode 不做专门更新、升级或兼容修复，现有插件为 `1.0.22`，关联保持。整体后台重启仍会按原配置尝试自动启动各插件，因此不能声称本轮后台重启完全未触及 ZCode 进程。
- ChatGPT、Codex CLI 和 Codex Tunnel 的既有配置或身份错误仍在，本轮没有修复，未计为全部插件可用。

## 尚未通过的常驻运行验收

**安装、归属、绑定、保留宿主期间的重启及真实通信通过；执行会话结束后的后台独立存活尚未通过，不标记为全部真机验收完成。**

WorkBuddy 安装任务结束后，PID `23828` 不再存在，后台地址文件仍保留旧值。独立 SSH 调用正式重启入口时，PID `30512` 在调用内通过健康检查，调用结束后也消失；临时验收宿主意外退出后 PID `38068` 同样消失。日志还记录 WorkBuddy 在任务完成后执行 `killWorker`，但没有足够证据将退出的具体 Windows 机制定为唯一根因。

最终通信验证使用临时保留的 SSH 宿主，验收后台 PID 为 `30056`。这只能证明运行中的功能，不能证明安装任务结束后可以常驻。请求用户在 `.246` 普通桌面终端执行 `mab restart` 后，用户明确选择“暂时无法操作，先保留验收记录”，因此常驻验收按用户决定暂缓。

已通过正式入口停止临时验收后台，并关闭验收宿主 PID `14584`，没有留下无限期运行的 SSH 保活进程。`2026-12-03T09:57:24.723Z` 终态回读确认：无本次后台或临时验收进程，安装包仍为 `1.0.101`，11 条关联保持。当前是已安装、已停止，之后从普通桌面终端运行 `mab start`，再核对常驻存活与通信；不能向用户描述为后台当前在线。

`%USERPROFILE%\.mab\paths.json` 为 `autostart: false`，`mab` 计划任务不存在。没有登录自启，重启电脑后需要手动 `mab start`。没有通过其它入口规避 WorkBuddy 对任务计划的限制，也没有发布 npm 或升级其它主机。

精简证据见同名 JSON。主要原始证据在远端验收目录的 `verification.json`、`restart-verification.json`、`peer-verification.json`、`workbuddy-final-inspect.json`、`final-retained-state.json`、`old-uninstall.log`、`backup/before.json`，以及 `%LOCALAPPDATA%\mu-agent-bridge\maintenance.log`。本机副本保存在 `/tmp/agent-bridge-npm-skill-20261203/evidence/final/`，不含私钥正文或登录令牌。CDP 自动等待器最终返回读取超时，另行读取原生会话终态和安装进度确认了实际完成；没有为该读取超时再次重复安装。

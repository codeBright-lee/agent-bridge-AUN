# WorkBuddy npm 安装 Skill 与 .246 实装记录

## 交付物与本地验证

用户指定使用标准 Skill，脚本集中在技能的 `scripts/` 内，后台及插件直接从 npm 下载，避免维护带旧版本的后台 ZIP。

- 实现提交：`618c9c92a1e28bdc512fb3c311601f0efdfb136f`；已合入 `main`。
- ZIP：`agent-bridge-install.zip`，660,482 字节；SHA-256：`d81c498ffd07cf4a2c5395b34ec4f6282377ab369a6b871dafb6055a85517118`。
- ZIP 内只有标准 `SKILL.md`、入口脚本、已有安装器编译模块、Windows 辅助程序及来源清单；不包含 Node.js、npm、后台包或插件版本。
- 完整 `npm test`：2,859 项，2,830 通过、29 项平台条件跳过、0 失败。相关安装与终端专项 25 项通过；Skill 元数据校验、构建及 `git diff --check` 通过。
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
4. 回滚同样被批量删除保护阻止，保留回滚目录 `.npm-rollback-SJBQWL` 和现场。WorkBuddy 显示“累计删除数量 50 项，阈值 50”，菜单提供“允许本次删除”和“取消删除”；已请求用户选择，未代点确认或修改安全策略。

**本轮尚未通过一次安装、重启、归属及真实通信验收。当前不可将技能标记为真机验收通过，也没有发布 npm 包。** 后续须按用户选择批准本次安装所需清理继续验收，或从上述备份恢复原后台和启动任务。

主要证据在远端验收目录的 `workbuddy-result.json`、`workbuddy-no-autostart-result.json`、`old-uninstall.log`、`backup/before.json`，以及 `%LOCALAPPDATA%\mu-agent-bridge\maintenance.log`。本机证据副本保存在 `/tmp/agent-bridge-npm-skill-20261203/evidence/`。

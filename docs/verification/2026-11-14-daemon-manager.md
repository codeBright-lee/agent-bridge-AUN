# 常驻后台与桌面管理员验收

日期：2026-11-14。分支：`feat/daemon-manager`。代码提交：`f1b4ca6`、`22c4fee`、`a662865`、`c541a21`。实施计划与设计文档已同步；本轮不发布 npm，不升级其它主机，不修改 EvolCore 或 Android 工程。

## 实现结果

- 后台 npm 包改为 `mu-agent-daemon@1.0.86`，旧 CLI、数据目录、发现关键词和旧宿主依赖键兼容保留。
- 新增 `agent-bridge-manager@1.0.0-test.20261114.1`，显示“桌面 Agent 管理员”，独立 AID、确定性命令、本机桌面白名单及具体来源授权；管理层不配置模型。
- `personal-assistant` 的功能、ID 和包名保留，显示名改为“AI管家”。
- `/abhelp` 包含已实现命令和外部命令的不支持原因；`/ablist` 返回本机桌面 ID、状态和绑定 AID。正文、图片及文件经 `/abcall` 透传，管理会话与目标会话隔离。

## 本地验证

- 基线：1900 项，1893 通过、7 项 Windows 跳过、0 失败。
- 最终完整 `npm test`：1912 项，1904 通过、8 项 Windows 跳过、0 失败，日志 `/tmp/daemon-manager-complete-full.log`。该命令已包含 `npm run build:packages`。
- `npm run publish:packages` 仅执行预检，后台与 15 个插件全部通过，未携带 `--publish`。
- 后台和管理插件分别执行实际 `npm pack`，在 `/tmp/daemon-manager-final-isolated` 实际安装、加载并检查中文名称、版本及无模型健康状态。
- 包完整性见 [JSON 证据](2026-11-14-daemon-manager.json)；本地和 `.246` tarball SHA512 一致。
- 独立审查发现并修复图片预处理、启动脚本兼容、安装失败恢复、恢复中途重试和受保护任务恢复等问题；审查复核通过。

## `.246` 真机验证

使用项目记录的 `id_ed25519_19216831_246_restore_20261023` 密钥、`IdentitiesOnly=yes`，主机 `DESKTOP-HANKUMD`。

候选目录 `C:\Users\molian\mab-manager-20261114`，独立 state、端口 26217，只装载 AUN、manager、WorkBuddy。测试 AID 通过本工程正式 `create`、`bind` 命令新建和关联；未使用或改绑已有桌面身份。测试身份创建返回等待 Owner 确认、目录未同步，但加密消息连接和管理闭环均通过；没有将目录同步宣称成功。

- 四套 Windows 函数级隔离回归通过：安装器、关闭向导、客户端检测及新增回滚重试测试。后者使用真实文件夹、真实 npm 本地安装和计划任务替身；不操作在线任务。
- WorkBuddy 64271 端口只读检查无草稿、无附件、无生成任务后，执行真实加密 AUN `/abhelp`、`/ablist`、`/abstatus`、`/abaid list`、`/absessions list`。
- `/sessions summary` 返回 manager 用法；未进入通用模型总结入口。管理员健康返回 `modelConfigured:false`；候选没有个人助理或模型配置。宿主无模型分流及来源隔离另由入口回归覆盖。
- `/abcall workbuddy` 多行文本携带随机串，桌面原样回复；TXT 附件中的随机串不在提示词中，桌面读取后准确回复；64×64 红色 PNG 经 AUN 透传，桌面回答红色。
- 候选正常关闭并从独立计划任务重启后，帮助、列表、状态和分流再次通过。同 state 重复启动返回 `DaemonAlreadyRunningError`、退出码 1，现有 PID 22064 健康。
- 另在 `mab-manager-migration-20261114` 独立目录和端口 26218 实际运行旧后台 1.0.82，经安装器 `Remove-OldBridgeInstallations` 备份并安装新后台 1.0.86，启动健康；经 `Restore-BridgeMigration` 回滚后旧后台再次启动健康。全过程未替换在线 `mab` 任务。

首次迁移验收发现 npm 会删除 `node_modules` 内额外备份目录，导致恢复找不到旧包；已将备份移到前缀的 `.mab-migration-*` 目录，增加真实 npm 清理回归，重跑迁移闭环通过。失败仅影响可重建的隔离夹具。

## 恢复与限制

候选后台已正常停止，`mab-manager-20261114` 和 `mab-manager-migration-20261114` 临时计划任务均删除；候选目录和专用测试身份保留供追溯，不删除身份密钥。线上 PID 3664 健康、原 `mab` 任务仍运行，个人助理 ready。验收末线上个人助理版本为 `1.0.33-test.20261114.1`，高于本分支候选；未回退该并行工作的版本，未来发布须重新核对版本上限。

AUN 测试发送端在关闭连接时输出 SQLite/ownership recovery 与 stale transport worker 警告；所有目标断言通过，已如实保留此限制，没有把 SDK 警告判作正文失败或自动重发。

未验证交互式 UAC 的真实点击授权/拒绝、每一种桌面客户端、桌面生成的文件附件回传，以及正式 registry 发布或在线后台原位升级。管理文本/文件/图片输入、桌面正文输出、隔离迁移与回滚已验证；不将这些结果扩大为全部发布门槛通过。原全量中 Windows 跳过项不等同于已全部补跑，仅上述四套安装脚本在真机补跑。

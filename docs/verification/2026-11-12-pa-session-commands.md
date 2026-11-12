# 个人助理会话命令验收

日期：2026-11-12。分支：`feat/personal-assistant-extensions`。状态：本地实现、独立审查及最终全量通过，候选包准备中，尚未部署。

## 范围

按[设计](../superpowers/specs/2026-11-12-personal-assistant-session-commands-design.md)和[计划](../superpowers/plans/2026-11-12-personal-assistant-session-commands.md)，实现个人助理 `/stop`、`/cancel`、`/new`、`/list`、`/switch`、`/name`、`/rename`、`/current`、`/status`、`/history`、`/delete`、`/help`。修改涉及核心会话、AUN 队列和个人助理历史，不修改参考工程，不发布 npm，不合回主线。

## 本地证据

- 合并基线：1751 项，1744 通过、7 项 Windows 跳过、0 失败。
- 首轮实现全量：1772 项，1765 通过、7 项 Windows 跳过、0 失败；包含 `build:packages`。日志 `/tmp/pa-session-commands-final-20261112.log`。
- 审查修复后的目录、核心取消、AUN 队列与归档隔离专项：57/57 通过。日志 `/tmp/pa-review-green.log`。
- 合入主线 `aa1a2e5` 后的最终候选全量：1795 项，1788 通过、7 项 Windows 跳过、0 失败；包含 `build:packages`。日志 `/tmp/pa-session-commands-release-candidate-20261112.log`。
- 最终统一专项 122/122 通过；历史删除最终独立专项 65/65 通过。
- 7 项跳过均依赖 Windows 的进程、端口或安装向导；Linux 测试环境未执行这些用例。真实 Windows 运行以本次 `.246` 验收补充。
- 候选版本：核心 `1.0.84`、AUN `1.0.59-test.20261112.1`、个人助理 `1.0.22-test.20261112.1`；仅用于未发布候选测试。个人助理最低核心要求同步为 `>=1.0.84`，防止旧核心缺少停止链路。

## 审查与修复

规格和质量分别独立审查，按 Critical / Important / Minor 分级。确认的问题均先用回归或隔离复现定位，再修复：

- Important：等待会话准备或旧 `/sessions` 总结时停止命令被拖住；相应等待改用取消信号。
- Important：目录切换正在落盘时普通任务读取旧绑定，最终覆盖切换；读取前等待目录提交，取消也保留底层写队列顺序。
- Important：新建会话不在取消登记中；新建及其回执使用同来源请求信号，停止可阻止迟到绑定。
- Important：删除仅覆盖当前模型来源；补会话归属元数据，覆盖同一会话的所有来源。无法安全关联的旧记录拒绝删除，保留绑定。
- Important：删除本来源旧会话使其他来源在途归档令牌失效；改为仅使当前来源失效，保持原本本机管理入口的全局语义。
- Minor：中止任务仍被通知为完成；改为带“已停止”原因的终止错误状态，不另发普通任务错误回复。
- Minor：无当前会话时状态缺少模型来源；仍查询模型配置信息。

## 真机基线与回滚

目标 `molian@192.168.31.246`，使用 `AGENTS.md` 指定密钥，`hostname` 为 `DESKTOP-HANKUMD`。准备阶段仅读取现场：核心 1.0.82、个人助理 1.0.21、AUN 1.0.57-test.20261112.1、Claude CLI 1.0.5；PA 绑定 `pa246.agentid.cn`，模型来源沿用 Claude CLI。

候选部署使用独立运行目录，保留原核心作为回滚副本，备份受影响的两个插件安装前缀及原启动动作；保持原 state 和 AID/模型配置。切换前核对在线版本、入口摘要和配置摘要，避免覆盖其他终端操作。真实回滚与最终健康检查尚未执行。

## 真实通信验收

拟使用既有 `devproj.agentid.cn` 独立 SDK slot，向 `pa246.agentid.cn` 发送加密普通私聊。只操作本轮新建会话，先记录原逻辑 ID，结束切回；长任务只生成文本，不调用桌面或远端业务工具。必须确认真实模型正在执行后再停止，核对最终加密回复，发送回执 `delivered` 不算功能通过。

尚未执行，最终结果另行补充。

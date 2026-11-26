# Codex Tunnel 分层帮助与 .239 ABWeb 更新设计

## 背景

`.239` 的后台实际加载 `agent-bridge-abweb@1.0.29`，npm registry 的最新正式版本是 `1.0.31`。主线已经包含 `1.0.31`，因此先升级已安装插件即可，不需要改 npm 发布流程。

Codex 的 `/goal`、`/hs`、`/status` 和 `/exit` 已由 AUN 原生命令处理；通用会话层会提前拦截 `/help`，导致用户看不到当前 Codex 话题的目标状态和可用命令。

## 方案

只在 `src-ts/plugins/aun/index.ts` 的 Codex 原生命令入口增加 `/help`：

- `/help` 显示当前话题可用的 Codex 命令，并提示当前目标通过 `/goal` 查询。
- `/help goal` 显示目标的设置、编辑、暂停、恢复、完成和清除用法。
- `/help history` 显示 `/hs`、`/history`、`/resume` 的分页用法。
- `/help session` 显示 `/status`、`/exit` 和 `/exit force`。
- `/help all` 显示全部上述命令及 `/cd`。
- `/help ..`、`/help back` 返回上一级帮助；未知分类只返回分类列表，不进入模型。

帮助属于当前 AUN Owner 的直接话题命令，回包沿用现有加密发送、话题绑定和 Owner 校验，不创建 Codex 线程、不调用模型、不改变 Goal 状态。Claude Peer socket 的现有限制保持不变。

## 影响与验证

只新增 AUN 原生命令回归测试和必要的帮助文本。测试确认帮助不会进入 `ingress` 或 `agent/task/run`，且非 Owner、错误分类不会绕过现有校验。构建和全量测试通过后，将 registry 的 ABWeb `1.0.31` 安装到 `.239`，核对 `/api/versions`、`/api/health` 和插件实际加载版本。


# Codex Tunnel 分层帮助与 .239 ABWeb 更新计划

## 目标

让 AUN Codex 话题通过 `/help` 查看当前目标相关命令、全部命令和上一级帮助；把 `.239` 的 ABWeb 从 `1.0.29` 更新到 npm `1.0.31`。

## 步骤

1. 在 `tests-ts/aun-native-contract.test.ts` 增加 Codex `/help` 分层回归：默认、`goal`、`history`、`session`、`all`、`..`，并断言不进入普通 ingress。
2. 在 `src-ts/plugins/aun/index.ts` 的 `onTunnelCommand` 增加非 Claude `/help` 识别和只读帮助渲染；复用现有 Owner、话题和加密回包路径。
3. 运行 AUN 专项测试、构建、完整 `npm test` 和 `git diff --check`，提交本轮代码与测试。
4. 在 `.239` 通过现有 ABWeb 更新 API 安装 `agent-bridge-abweb@1.0.31`，重载后台，核对实际插件版本、健康状态和服务 PID；不改其它插件。

## 验收标准

- `/help` 及其子级命令在 AUN 话题内返回帮助，不调用模型或创建线程。
- `/help all` 包含 `/goal`、`/hs`、`/history`、`/resume`、`/status`、`/exit`、`/cd`。
- `/help ..` 与 `/help back` 返回主帮助。
- `.239` `/api/versions` 显示 ABWeb 当前版本 `1.0.31`，`/api/health` 为 `ok`，ABWeb 状态为 `ready`。

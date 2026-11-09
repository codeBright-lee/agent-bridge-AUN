# Hermes 桌面插件设计

## 目标与验收

先修复 Windows 测试主机 `.246` 的 Hermes 桌面安装，再新增 `hermes` Agent 插件，让工程能够向桌面使用的同一本地后台发送文本并获取回复。验收包括桌面交互会话启动、健康检查、首轮发送、续聊和新建会话。模型使用该主机 Claude CLI 的 BASE-URL 与 KEY，密钥只保存在主机本地 Hermes 配置中。

## 接入方式

推荐使用 Hermes Desktop 自身的本地 Gateway。真机启动后确认当前稳定版桌面使用 `gateway ensure --json` 返回的本地端点，并通过同用户私有控制通道申请短期会话票据，再连接 WebSocket；旧版 `spawn-ledger.json` 和 HTML 中的令牌不是这次真机使用的入口。复用官方 Python 客户端处理 Windows 私有管道的身份校验，插件不得绕过该认证。会话来自桌面实际使用的后台，创建时使用 `source: gui`。

另一种方式是 CDP 操作桌面页面，但打包桌面默认不开放调试端口，且页面变化会影响自动化。独立调用 Hermes CLI 则难以保证复用桌面会话。因此首版采用原生网关。

## 改动范围

- `src-ts/plugins/hermes/index.ts`：生命周期、健康检查、任务能力与工程会话映射。
- `src-ts/plugins/hermes/client.ts` 及最小 Python 通信入口：复用官方 Gateway 客户端完成后台发现、认证、JSON-RPC 请求及回复等待，TypeScript 层处理子进程协议和生命周期。
- `packages/hermes/`、`plugins/hermes/config.schema.json`：独立插件包、清单和配置说明。
- `scripts/build-packages.mjs`：加入 Hermes 包并复制现有任务能力依赖。
- `tests-ts/hermes-plugin.test.ts`：协议、会话与失败行为回归；README 插件列表和真机验证文档同步更新。

沿用现有 `AgentRequest`、`AgentResponse` 和 `createTaskAbility`；不修改共享协议或其他 Agent 实现。

## 请求与会话

首次调用通过 `session.create` 获得真实会话 ID；续聊通过 `session.resume` 重新附着。`prompt.submit` 使用唯一 `submission_id`，后续通过终态事件或 `prompt.receipt` 获取本轮结果，回复携带真实会话 ID。新建会话使用工程既有会话控制入口。

每个会话串行处理请求，避免同一轮的回复被其他调用取走。网络中断后不自动重发已提交的提示，防止重复执行；超时、取消、后台未启动及待用户确认均返回明确中文错误。用户确认请求不得自动批准。

首版支持文本输入，不声明附件能力。插件停用时关闭自身连接，保留桌面和用户会话。后台令牌与模型 KEY 不记录到日志。

## 配置与部署

默认从本机 Hermes 根目录定位已安装源码和当前 Python 环境，可配置根目录以适配 Windows 安装位置。连接前确认桌面后台就绪；停用插件只关闭自身连接。模型配置由 Hermes 管理，插件配置不另存模型密钥。通信入口随插件打包，构建脚本必须复制该文件。

全部改动位于 `.worktrees/hermes-desktop` 的 `feat/hermes-desktop` 分支。先运行专项测试、相关回归、构建和 `git diff --check`，提交后再部署对应提交至 `.246` 做真实文本往返与续聊测试。本次不发布 npm。

## 安装修复证据

原失败发生在 Python 包下载超时，并非模型认证失败。官方安装器的 Python、桌面产品和安装完成阶段均已成功；桌面实际启动、原生 Gateway 首轮对话及恢复续聊均通过。临时下载通道保留官方 TLS、版本锁定和完整性校验，完成后清理，不设置持久系统代理。

Claude CLI 现有用户环境中的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 已在远端复用至 Hermes 配置，原配置有备份。独立真实模型请求和 Hermes 应用自身真实请求均已返回预期文本，详细证据见安装验收记录。

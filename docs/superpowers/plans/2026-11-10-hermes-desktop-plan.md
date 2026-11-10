# Hermes 桌面插件实施计划

已批准设计：复用桌面原生本地 Gateway，支持健康检查、文本收发、新建和恢复会话。

## 实现范围

1. Node 插件通过随包分发的 Python 入口调用官方 `connect_gateway`，复用同用户私有管道票据与官方依赖管理器；模型配置保留在 Hermes 中。
2. 使用 `session.create`、`session.resume`、`prompt.submit` 和 `prompt.receipt`，返回真实会话 ID，仅提交一次任务。
3. 复用现有任务 Ability，支持文本输入、任务排队、取消等待与健康探测；不自动批准工具或确认请求。
4. 新增独立 npm 插件目录、配置 schema、构建入口与中文说明，不新增依赖。

## 验证与部署顺序

- 本地专项测试覆盖 Python 入口、终态回执、错误脱敏、真实 ID、重载恢复、排队取消与健康探测。
- 运行完整 `npm test`、`npm run build:packages`、`npm pack --dry-run`、隔离安装加载及 `git diff --check`。
- 本地验证通过后提交 Git，再部署本次提交产物到 `.246`，验证 daemon 加载、真实网关首轮及续聊、新建和重载恢复。
- 保存源码提交、包完整性、验收结果；本次不发布 npm，不升级其它插件或 daemon。

## 已知边界

首版仅支持文本。取消和超时只停止插件等待，已提交的桌面任务可能继续运行，需要在桌面检查。桌面交互确认由用户完成。

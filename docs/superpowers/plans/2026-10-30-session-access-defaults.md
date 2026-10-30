# 会话查询与个人助理默认开放实施计划

## 一、回归

- [x] 原生历史在无 grants、任意 Peer、`/new` 后仍可查询；旧配置缺少 `allowFrom` 按全部允许处理。
- [x] 归档查询及个人助理今日小结包含其他来源；显式限制、配置撤权、快照归属和插件 scope 变化仍验证。
- [x] 个人助理 `allowedAgents: ["*"]` 可列举和调用五个桌面 Agent、CLI 及后续安装的 Agent；具体名单及空列表仍限制调用。
- [x] 核心、插件模型工具、协调派活和两份配置 schema 同步覆盖通配符。

## 二、实现

- [x] 在 `SessionManagement` 统一解析 `allowFrom`，复用现有归档、原生历史和总结入口；显式空列表沿用精确 grants。
- [x] 复用个人助理已有白名单，在 Agent 名单支持精确 `*`，默认全部允许；更新 ABWeb 的输入提示。
- [x] 更新跨会话、今日小结、个人助理和 README 说明。

## 三、验证与提交

- [x] 运行对应专项测试、完整 `npm test`、`npm run build:packages` 与 `git diff --check`。
- [x] 在 `docs/verification` 记录结果、跳过项和未进行的远程发布验收。
- [x] 仅提交本次文件到 `main`，保留既有未跟踪内容，不发布、不部署、不操作 `.225`。

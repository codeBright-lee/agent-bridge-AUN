# AUN Codex 同步失败定位计划

目标：同步失败时能从日志区分 AUN 话题与原生 Codex 线程，并定位主机。

设计：沿用现有 `threadId` 表示 AUN 话题，增加 `sessionId` 表示原生线程、`host` 表示主机。仅补充 AUN 同步建立、后台恢复和事件轮询失败日志；不改变授权、重试、游标或投递策略，不发布 npm。

影响范围：`src-ts/plugins/aun/index.ts`、`tests-ts/aun-native-contract.test.ts`。复用现有 Node.js 主机名接口、测试夹具及 Codex 事件能力；无需修改配置、协议或外部工程。

- [x] 本机按工作目录和最近活动筛选线程，等待 10 秒后只读重试。
- [x] 复用 `agent/session/events` 验证目标原生事件入口，不提交新任务。
- [x] 增加建立、恢复和轮询失败的日志定位回归，先确认旧实现失败。
- [x] 补充日志字段，运行专项、完整测试、构建及 `git diff --check`。
- [x] 提交本轮文件，将该提交构建产物部署到 `.246` 隔离目录并验证，保留在线服务。

本机诊断：`molianvm` 的同目录最近线程为 `01a2175a-ab62-71a0-975d-906ab7ea527d`。`thread/read` 返回 active，耗时 4ms；事件入口耗时 16ms，建立游标成功。本次未复现超时，不能认定此前故障来自该线程。

源码提交：`bd09a865a4cbc10411967b52d69347c3007f1366`。验证结果见[验收记录](../../verification/2026-12-03-aun-codex-sync-diagnostics.md)。

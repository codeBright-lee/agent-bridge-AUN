# AUN Owner 名片变更同步实施计划

**目标：** 子 AID 使用 SDK 更新 `agent.md` 后，AUN 插件消费 `owned_agentmd.changed`，刷新 Owner 名录并持久保存处理结果。

**架构：** 复用 SDK 0.5.31 的通知、验签和归属流程；复用现有名录摘要及 Storage 版本条件写入。普通 Agent 连接订阅资料事件；可用 `owner_watch_aids` 显式增加本地 Owner 专用连接，默认空列表，专用连接不注册聊天路由。处理失败保留本地待同步记录，定时及重载后重试；重试使用最新验签归属，不写旧 Owner。

**技术栈：** TypeScript、Node.js、`@agentunion/fastaun@0.5.31`、现有 Node 测试框架。

## 范围和约束

- 在 main 实施；不修改 EvolCore 或 SDK，不改变现有 AID 绑定、聊天会话、桌面进程。
- `owner-directory.ts` 增加资料更新，保留自定义名称、备注、屏蔽项、PA 权限和未知字段；只刷新名片签名时间、ETag、身份类型等资料。已屏蔽的 AID 不自动重新加入。
- `owned-profiles.ts` 保存按 Owner/AID 分组的最新事件及完成状态；先持久入队，远端写入成功后持久标记完成，重复事件无副作用。
- `index.ts` 管理事件订阅、Owner 专用连接、30 秒失败重试和关闭清理；账本损坏停用资料同步并记录具体原因，聊天仍可运行。
- `plugins/aun/config.schema.json` 与生成的包 schema 同步；README 说明配置、成功边界和限制。
- 本轮不新增通用名片编辑器、聊天通知、能力发布流程或 npm 正式发布。

## 执行步骤

- [x] 新增名录更新、权限保留、重复事件、写入失败恢复、重载恢复及 Owner 专用连接隔离测试；先运行并确认缺少实现导致失败。
- [x] 复用原名录写入方法增加资料刷新；保留 Storage 的 expectedVersion 冲突重试和摘要校验。
- [x] 实现持久事件处理，接入连接、重试、健康状态和关闭流程；补齐配置及使用说明。
- [x] 运行 AUN 专项、完整 `npm test`、构建和 `git diff --check`；检查包入口及隔离加载。
- [x] 在 `molian@192.168.31.246` 使用已有真实 Owner 和测试子 AID，运行当前候选插件；由 SDK 上传子 AID 名片，核对 Owner 事件、名录 ETag/签名时间、权限不变及重复/重载行为，不重启桌面程序。
- [x] 将真实结果写入 `docs/verification/`，提交本轮文件，说明尚未验证及未发布部分。

## 验收命令

```bash
npm run build
node --test dist/tests-ts/aun-owned-profiles.test.js dist/tests-ts/aun-directory.test.js dist/tests-ts/aun-plugin.test.js
npm test
git diff --check
```

真机以实际事件及远端名录更新为成功；本地模拟事件或上传成功不能替代 Owner 处理完成。

## 验收结果

2026-11-05 完成。AUN 专项 107/107 通过；完整测试 1362 通过、5 项 Windows 专用测试在 Linux 跳过、0 失败。候选包预检、隔离安装加载及 `.246` 在线同步、监听离线补收、正文恢复、重载幂等全部通过。额外回归覆盖首次写盘失败后恢复、Owner 关闭失败时普通聊天继续清理，以及连接与关闭同时失败时保留原始原因。

详细证据见 [真机验收记录](../../verification/2026-11-05-owned-profile-real.md)。本轮不发布 npm，不替换现有 daemon 或桌面进程。

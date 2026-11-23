# Codex 进程通道实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**目标：** 新增 `codex-tunnel` 插件，把 AUN Peer 的文本消息送入用户已经在 CMD 中运行的 Codex app-server 线程，并把该线程的真实回复返回同一 AUN 对话。

**架构：** 插件连接现有 `CODEX_HOME/app-server-control/app-server-control.sock`，完成 JSON-RPC 初始化，读取当前加载线程并精确绑定一个线程；消息通过官方 `thread/queue/add` 排队，按 `clientUserMessageId` 与原生 turn 关联；只转发该 turn 的正文和完成结果。对已加载线程调用 `thread/resume` 仅订阅原线程事件，不启动新的 Codex 进程。插件绝不运行 `codex exec`、`codex --resume`、模型 API 或第二个 Codex 进程。

**技术栈：** 现有 TypeScript/CommonJS、Node `net`、已有 `ws` 库、Windows 系统 .NET AF_UNIX 字节转发、Node test；官方 Codex 源码只读参考。

---

## 范围与边界

- 插件 ID 为 `codex-tunnel`，包名为 `agent-bridge-codex-tunnel`，显示名为“Codex 进程通道”。
- 首期只支持文本；不创建线程。没有唯一已加载线程、线程绑定不一致、socket 变化或用户进程身份无法核验时，明确失败并拒绝猜测。
- 沿用宿主 `sessionId`，在插件私有状态中持久保存它与原生 `thread.id`、socket 身份的绑定；同一 AUN 会话后续请求只允许使用该线程。
- 官方 Codex 源码 `/home/lihui/github-src/codex` 只读，不修改；本工程只修改 `src-ts/plugins/codex-tunnel/`、包清单、构建登记和回归测试。
- 真机只在 `.246`，必须保留用户原 Codex CMD、app-server PID、socket 和线程，不关闭、不重启、不替换。

## 任务 1：协议回归与失败边界

文件：`tests-ts/codex-tunnel-client.test.ts`、`tests-ts/codex-tunnel-routing.test.ts`。

- [ ] 覆盖 WebSocket 文本帧编码/解码、分片合并、ping/pong、JSON-RPC 请求 ID 匹配和通知与响应交错。
- [ ] 覆盖 `item/agentMessage/delta` 聚合、只接受目标 thread/turn、`turn/completed` 状态和无正文错误。
- [ ] 覆盖多线程拒绝猜测、已绑定线程精确路由、socket/PID/CODEX_HOME 变化拒绝投递、超时与取消不重发。
- [ ] 先运行 `npm run build`，确认测试因模块不存在失败；实现后定向运行两组测试。

## 任务 2：实现现有 app-server 客户端

文件：`src-ts/plugins/codex-tunnel/app-server-client.ts`、`src-ts/plugins/codex-tunnel/thread-router.ts`。

- [ ] Unix 使用 Node `net`，Windows 使用隐藏的系统 .NET 字节转发连接 AF_UNIX；连接前校验目录 ACL 和内核报告的对端 PID/用户，保留目录句柄防止替换。复用 `ws` 完成握手、分片及 ping/pong，不实现第二套 WebSocket。
- [ ] 初始化后支持 `thread/loaded/list`、`thread/list`、`thread/read` 和 `thread/queue/add`，请求只使用官方 v2 字段。
- [ ] 将 排队请求的 `clientUserMessageId`与后续通知关联，按 turn 累加正文，并在 `turn/completed` 后返回完整文本；错误保留 JSON-RPC code/message。
- [ ] 连接断开只允许重新核验 socket 和线程后重连；不自动重复未知是否提交的 `thread/queue/add`。

## 任务 3：注册插件并接入宿主

文件：`src-ts/plugins/codex-tunnel/index.ts`、`packages/codex-tunnel/*`、`plugins/codex-tunnel/*`、`scripts/build-packages.mjs`、必要的包测试登记。

- [ ] 注册 `type: agent`、`chat/health` 能力；`activate` 连接现有 app-server，`deactivate` 只关闭插件 socket。
- [ ] 配置支持 `codexHome`、`socketPath`、`threadId`、`terminalPid`、`cwd` 和 `timeoutMs`；默认从 `CODEX_HOME` 或用户目录推导 socket。
- [ ] 首次请求仅选择唯一加载线程；配置或返回的 `sessionId` 必须精确匹配；多候选返回具体错误。
- [ ] `handle` 将任务送入 `thread/queue/add`，通过 `onMessage` 转发真实 delta，最终返回真实 `AgentResponse`；不伪造状态文字为模型回复。
- [ ] 包清单、插件清单、schema、README 和构建脚本一致，独立包可加载。

## 任务 4：本地验证与提交

- [ ] 运行 `npm run build`、专项测试、`npm test`、`npm run build:packages`、`npm pack --dry-run` 及 `git diff --check`。
- [ ] 隔离安装包并加载入口，确认进程树没有 `codex exec`、`codex --resume` 或 API 请求进程。
- [ ] 提交本轮文件，中文提交说明；未通过前不部署、不发布 npm。

## 任务 5：`.246` 真机闭环

- [x] 使用 `~/.ssh/id_ed25519_19216831_246_restore_20261023` 只读记录 Codex 版本、CMD PID、app-server PID、socket、CODEX_HOME 和当前加载 thread。
- [x] 以已提交候选部署插件，不重启 daemon 或 Codex。用真实 `devproj.agentid.cn` 向该插件发送唯一测试文本。
- [x] 同时核对：原 CMD 中出现该输入；原 Codex 进程生成回复；同一 AUN 话题收到相同正文；插件没有启动新的 Codex 进程。
- [x] 保存 `docs/verification/2026-11-20-codex-tunnel-246.md`，逐项记录 PID、thread ID、请求号、回包和失败阶段。任何一项不通过都停止发布 npm。

## 2026-11-20 已取得的只读证据

- `.246` 原 CMD Codex PID 为 `20100`，managed app-server PID 为 `16456`，版本 `0.170.0`。
- 通过控制 socket 完成真实 WebSocket 握手、initialize、thread/loaded/list 和 thread/read；当前两个加载线程，必须精确配置。
- 在用户会话通过只读控制台采样确认“Respond to greeting”，对应线程 `01a1f86c-a48a-7443-a9bd-1004963f7952`。未投递测试输入。
- 专项回归已复现旧草稿错误：首轮被拒绝、无目标仍投递、未校验握手和缺少最终正文。修复后 11 项通过。Windows 直接传输和真实 AUN 往返仍须验收，不能据此声明完成。

## 2026-11-20 真机验收结果

- `.246` 真机及同会话重载后的往返、PID 与回包证据见 `docs/verification/2026-11-20-codex-tunnel-246.md`。候选包仅为本地测试版本，不代表已发布 npm。

## 本地候选验证

2026-11-20：`TMPDIR=/tmp/codex-tunnel-validation npm test` 共 2330 项，2307 通过、23 跳过、0 失败。Codex 专项 11 项通过；`npm run build:packages`、独立包发布预检、pack 检查及隔离安装加载通过。版本为 `1.0.0-test.20261120.1`，尚未发布 npm。为使完整包加载检查通过，构建脚本同时补复制现有 AUN 布局依赖，不修改 AUN 实现。真机验收尚未完成。

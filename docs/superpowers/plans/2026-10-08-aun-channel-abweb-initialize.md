# AUN Channel 与 ABWeb 一次性创建实施计划

> 本计划根据 `docs/superpowers/specs/2026-10-07-aun-channel-design.md` 和现有 worktree 代码整理；只在 `feat/aun-channel` 实施，不合并 main。

**目标：** AUN 作为动态通道插件创建和收发 AID 消息；ABWeb 一次提交 AID、Owner 后，自动填入 bridge 名片信息，调用 EvolCore `--initialize`，仅在 Agent 已激活时显示可用。

**架构：** AUN 插件继续独立持有 SDK 身份、连接和消息入口。ABWeb 的托管 Agent 创建通过控制 API 调用 EvolCore 已有的一次性初始化服务，不复制 EvolCore 的 Bootstrap 状态机。

**技术：** TypeScript、Node HTTP、`@agentunion/fastaun@0.5.18`、EvolCore CLI。

## 任务 1：核对设计稿与现状

- [x] 核对插件 manifest、SDK 注册、入站/出站、健康、动态发现：基础实现已在 worktree。
- [x] 核对真实 AID：`agentbridge-a.agentid.cn`、`agentbridge-b.agentid.cn` 已注册并可双向通信；AUN owner relation 仍为 `legacy_unbound`。
- [x] 核对 ABWeb：现有 main UI 用 `--non-interactive` 创建，缺少 `--initialize`；worktree 基线没有创建表单。

## 任务 2：ABWeb 一次性创建

**文件：** `src-ts/control-server.ts`、`src-ts/plugins/abweb/public/app.ts`、`src-ts/plugins/abweb/public/app.js`、`src-ts/plugins/abweb/public/index.html`、`tests-ts/control-server.test.ts`。

- [x] 先写控制 API 测试：输入 AID 与 Owner 后，预期 CLI 参数含 `--initialize`、固定 bridge 简介、3–6 个标签；响应在 `complete=true` 且 `lifecycle=active` 前不能报告可用。
- [x] 运行聚焦测试，确认因缺少 `createBridgeAid` 而失败。
- [x] 实现 `POST /api/aids`：校验 AID、Owner；自动生成名称、简介和 `bridge,aun,assistant` 标签；用 `ec agent new ... --initialize --wait 60 --format json` 创建。
- [x] 通过 `ec agent show` 查询初始化及连接状态；未完成时返回处理中，前端自动轮询。
- [x] 在 ABWeb 添加 AID/Owner 表单，默认 Owner 为 `lihui7.agentid.cn`；前端按真实状态显示成功、进行中或失败。
- [x] 运行聚焦测试、构建和 EvolCore `--dry-run` 参数校验。

## 任务 3：AUN 设计稿缺口

**文件：** `src-ts/plugins/aun/index.ts`、`src-ts/plugins/aun/messages.ts`、`src-ts/channel.ts`、`src-ts/plugin-manager.ts`、`tests-ts/aun-plugin.test.ts`、`tests-ts/platform-integration.test.ts`。

- [x] 对照设计稿检查创建输入、敏感信息输出、消息去重与 allow list、E2EE 回退、关闭顺序、Ingress 串行处理。
- [x] 补充坏 AID 拒绝和普通发送错误禁止明文重试的回归测试；不引入通用基类或飞书代码。
- [x] 补齐 TTL 去重、配置校验、已有 AID 幂等、可诊断创建状态。
- [x] 运行全部单元测试（40/40）。

## 任务 4：真实验收与交付

- [x] 先前已用 `agentbridge-a.agentid.cn` 和 `agentbridge-b.agentid.cn` 验证插件真实双向通信；本轮没有重复注册或发送。
- [x] 用 EvolCore `--dry-run` 验证 `--initialize` 参数；没有额外占用真实 `.agentid.cn` 名称。
- [x] 运行 `npm test`、`node --check`、`git diff --check`，核对文件都在 worktree。
- [x] 报告 AUN 协议 owner relation 与 EvolCore 本地 Owner 配置的差别；只有服务端 active 时才宣称协议绑定完成。

## 已知外部条件

`lihui7.agentid.cn` 的 AUN owner profile 在服务端仍为 `legacy_unbound`，本机只有其公开证书。AUN 协议 owner relation 激活必须由持有该 AID 私钥的一端完成签名；ABWeb 的 EvolCore `--initialize` 不代替这个协议签名。

# AUN 会话斜杠命令实现计划

> **执行方式：** 使用 subagent-driven-development 技能，按任务实现并进行规格与质量审查。

**目标：** 让 `/new` 经过 AUN 或 evolcore 后，真正创建并绑定 WorkBuddy 新任务，同时保持旧插件和旧请求兼容。

**架构：** 在 Agent 插件接口增加可选的会话控制能力；通道层处理 `/new` 时调用控制能力并原子更新活动映射。evolcore 仅向 bridge 专用路由传递实际后端会话身份，OpenAI 兼容入口验证并限定身份范围。WorkBuddy CDP 使用真实新任务，CLI 保留普通聊天兼容，在参数行为未经验证前不声明新建能力。失败时保留原绑定。

**技术栈：** TypeScript、Node test、现有 PluginManager/ChannelSessions、OpenAI-compatible HTTP、WorkBuddy CDP。

### 任务 1：通用会话控制协议与通道 `/new`

**文件：**
- 修改：`src-ts/agent.ts`、`src-ts/plugin.ts`、`src-ts/channel-sessions.ts`、`src-ts/plugin-manager.ts`、`src-ts/plugins/aun/index.ts`、`src-ts/plugins/feishu/index.ts`
- 测试：`tests-ts/channel-sessions.test.ts`（若不存在则创建）、`tests-ts/aun-plugin.test.ts`

- [x] 先写测试：`/new` 识别完整命令、控制失败不改活动映射、成功后使用新映射；旧插件无控制方法时返回明确不支持。
- [x] 增加可选 `controlSession` 协议，操作至少包含 `new`，并让通道会话在控制成功后原子切换活动绑定。
- [x] 在 AUN 入站路径处理 `/new [名称]`，不把命令文本交给 Agent 模型；话题中沿用 evolcore 规则拒绝 `/new`。
- [x] 运行定向测试和 `git diff --check`，纳入本轮统一提交。

### 任务 2：WorkBuddy 新任务实现

**文件：**
- 修改：`src-ts/plugins/workbuddy/cdp-client.ts`、`src-ts/plugins/workbuddy/index.ts`
- 测试：`tests-ts/workbuddy-plugin.test.ts`、必要时新增 CDP 客户端测试

- [x] 先写测试：普通请求复用会话；新会话请求触发 CDP “新建任务”；新建失败不改变旧状态；并发消息串行，繁忙时立即拒绝新建。
- [x] 实现最小 `controlSession({ operation: "new", ... })`，CDP 校验新任务入口和任务状态，CLI 明确不支持未验证的控制操作。
- [x] 让普通 `handle` 使用请求 sessionId，保留专家模式和现有 transport 选择。
- [x] 运行 WorkBuddy 定向测试、构建和差异检查，纳入本轮统一提交。

### 任务 3：OpenAI 会话身份透传

**文件：**
- 修改：`src-ts/plugins/qwenwork/openai-adapter.ts`、`src-ts/control-server.ts`
- 测试：`tests-ts/qwenwork-sse.test.ts`、`tests-ts/control-server.test.ts`

- [x] 先写测试：请求头中的受限 session ID 传入 AgentRequest；缺失时保持旧行为；非法值拒绝，不会把任意超长/控制字符值传入插件。
- [x] 在 OpenAIAdapter 解析 `x-evolcore-session-id`，并让 control server 将其传给 `manager.handle`；保留已有 peer/AID 日志字段。
- [x] 运行定向测试、构建和 `git diff --check`，纳入本轮统一提交。

### 任务 4：evolcore 发送实际后端会话身份

**隔离工作树：** `~/.config/superpowers/worktrees/evolcore/aun-session-identity`，分支 `feat/aun-session-identity`，不修改 evolcore 主工作树的用户改动。

**文件：** evolcore `src/agents/request-identity.ts`、`src/agents/ecagent-runner.ts` 及对应最小测试。

- [x] 先验证发送端缺少身份的失败测试，再实现运行时 `X-EvolCore-Session-Id`。
- [x] 使用 `runtime.agentSessionId`，保证连续轮稳定，新会话或话题轮换后变化。
- [x] 只向 `/api/agents/<插件>/v1` 专用路由发送，不向其他模型服务泄露内部会话身份，不允许配置覆盖运行时身份。
- [x] 验证请求实际到达 HTTP 服务，运行相关测试、类型检查和 `git diff --check`。

### 任务 5：集成验证与文档

**文件：**
- 修改：`docs/superpowers/specs/2026-10-16-aun-session-slash-commands-design.md`（补实现状态）
- 测试：相关现有测试集合

- [x] 检查任务 1-4 的接口类型和旧插件兼容路径。
- [x] 运行完整 TypeScript 测试、`npm run build`、`git diff --check`。
- [x] 记录未能现场验证的 WorkBuddy 行为和剩余风险，不添加未实现的 `/s`、`/stop` 等命令。
- [x] 提交 `完成 AUN 新会话链路`。

## 范围边界

本计划只实现 `/new`。`/s`、`/stop`、`/compact`、`/fork`、`/rewind` 和 `/renew` 的完整后端能力留待插件能力确认后单独计划；不把普通 `/new` 文本发送给模型，也不修改远程运行配置。

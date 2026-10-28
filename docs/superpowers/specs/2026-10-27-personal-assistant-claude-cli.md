# 个人助理复用 Claude CLI 默认模型

## 目标与方案

按本轮用户要求，为 `personal-assistant` 增加 `modelProvider: claude-cli`，通过现有 `PluginContext.callPlugin` 调用 `claude-cli`。不传 `--model`，沿用 Claude CLI 用户配置的默认模型、登录与服务地址。默认来源仍为 `openai`，保留现有 HTTP 配置与显式命令行为。

直接将 Claude CLI 当 HTTP 地址无法工作；单纯把管理指令交给普通 CLI 会绕开个人助理的工具边界。因此复用现有六轮、八次工具的执行循环，仅替换模型推理入口。Claude CLI 在专用模型请求中禁用原生工具、MCP 与 hooks，输出经过 JSON Schema 约束的管理决策；管理对象不传给 CLI，白名单及授权仍由核心和个人助理执行。

## 实现范围与验证计划

1. `src-ts/agent.ts` 增加可选模型输出 Schema 和取消信号。`src-ts/plugins/local-cli/agent.ts` 仅在 Claude 模型请求中启用结构化输出、无工具及无持久化会话参数，保留普通 CLI 请求的行为。测试先验证专用参数、默认模型不覆盖、输出格式、取消和不写会话映射。
2. `src-ts/plugins/personal-assistant/claude-cli-model.ts` 将现有消息及工具定义交给 CLI；`model-client.ts` 复用原管理循环。`index.ts` 按来源选择传输。测试先验证不需要 HTTP 密钥、真实工具结果进入后续轮次、非法工具与来源拒绝以及取消传播。
3. 核心通过 `PluginContext.modelInputGuard` 声明已实现目标模型输入检查；个人助理在旧核心缺少保证时拒绝启用 Claude 模式，避免旧 CLI 忽略专用字段后执行普通任务。更新两份个人助理 Schema 和 README；运行 `npm test`、`git diff --check`。打包脚本自动包含新增个人助理模块及共享 CLI 模块，不新增依赖。
4. `.246` 备份配置与受影响测试文件，为 Claude CLI 创建独立工作目录，设置个人助理来源为 `claude-cli`，保持现有目标白名单。先探测默认模型，再通过 `devproj → pa246` 验证自然语言调用 WorkBuddy、DSH 的实际结果。

## 限制

本轮不指定模型版本、不迁移密钥、不改变 CLI 登录、额度或权限配置，不实现独立模型代理服务。CLI 太旧、不支持必要隔离参数或未登录时必须失败，不能退回普通 CLI 执行模式。所有测试部署继续使用隔离测试目录，不发布 npm。

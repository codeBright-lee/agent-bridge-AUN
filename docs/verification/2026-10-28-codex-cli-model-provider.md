# Codex CLI 模型来源能力核验

时间：2026-10-28。环境：Linux，本机 `codex-cli 0.163.0`。当前实现声明 `model-provider`；旧版本“未声明能力”的核验结论已被本轮专用入口取代。

## 调用方式

普通任务仍走原 `codex exec --json` 和原生会话恢复。个人助理的模型请求走独立 `modelProvider.complete`，复用共享 CLI 子进程执行和解析，使用：

- `--ephemeral`：不保存本次 rollout，不读取或更新普通 `cli-sessions.json` 映射。
- `--sandbox read-only`：限制写入；并非单独依赖此参数保证关闭工具。
- `--output-schema`：使用本次创建的临时 JSON Schema，结束后清理临时目录。
- `--disable shell_tool/apps/plugins/hooks`、`--config mcp_servers={}`、`--ignore-rules`：显式约束原生执行入口与工程规则。
- 不传 `--model`，沿用 daemon 用户的默认模型与登录；不传跳过审批参数。

输出需有真实完成事件，并经过个人助理的 JSON Schema、工具名、参数、大小、调用 ID 和次数校验；CLI 本身不获得 Bridge 管理对象或通道回调。

## 已执行检查

- `codex --version`、`codex exec --help`：确认本机版本及当前参数存在。
- `codex features list`：确认 shell、apps、plugins、hooks 等功能项存在。
- `tests-ts/local-cli.test.ts`：用本地子进程替身核对 CLI 参数、临时 Schema 内容、无普通会话恢复/保存、默认模型、取消与普通对话兼容。
- 发布预检会构建并加载插件真实入口，核对包与运行时清单。

这些是参数与协议检查，不构成真实模型响应或远程验收。CLI 支持列表随版本变化，缺少所需参数时模型调用明确失败；不能退回普通任务入口。

## 未验证

未执行真实 Codex 模型调用、Windows 桌面、真实 AUN 往返或 npm 发布。只读沙箱限制写入，不证明禁止全部读取、内建服务或未来新增工具；工作目录与用户配置仍须可信。不得用本地替身测试宣称这些边界已获真机验证。

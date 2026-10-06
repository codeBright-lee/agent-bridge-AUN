# TypeScript Agent Bridge Design

## Goal

将现有 DSH Python 桥接迁移为 TypeScript，并建立可动态注册多个 Agent 后端的架构；本阶段实现 DSH headless 通信，后续可用同一接口接入千问办公。

## Architecture

消息层只负责接收、排队和回复，不了解具体模型客户端。`AgentRegistry` 保存运行时可注册的 Agent 工厂；每个 Agent 实现统一的 `send()` 方法和会话能力。DSH Agent 负责启动 DeepSeek Harness headless CLI、通过 stdin 传入任务、解析 NDJSON、返回最终文本与 session id。后续 Qwen Agent 只需实现同一契约并注册名称。

```text
Inbound message -> BridgeRouter -> AgentRegistry -> DshAgent -> DSH CLI
                         ^                              |
                         +------ reply + session -------+
```

会话映射由路由层按发送者保存，Agent 只接收可选 session id，避免把 AUN/fastaun 语义耦合进 DSH。进程执行使用 Node `spawn`，stdout/stderr 分离读取，超时主动终止并返回明确错误。DSH 路径支持 `DSH_INSTALL_DIR` 环境变量，默认探测常见 Windows 安装目录。

## Dynamic Agent Contract

```ts
interface Agent {
  readonly name: string;
  send(input: AgentRequest): Promise<AgentResponse>;
}
```

`AgentRegistry.register(name, factory)` 可在启动时或插件加载时添加 Agent；重复名称直接报错，未知名称返回可诊断错误。配置层只保存当前 agent 名称，不保存具体实现细节。

## Error Handling and Testing

CLI 缺失、patch 缺失、非零退出、超时和无最终文本都转换为 `AgentError`。单元测试使用假的 `spawn` 注入，覆盖命令构造、NDJSON session/final 解析、超时和动态注册；另提供真实 `--self-test hi` 验证脚本，只有本机安装 DSH 且已登录账号时运行。

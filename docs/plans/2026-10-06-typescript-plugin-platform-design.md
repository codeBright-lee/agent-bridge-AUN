# TypeScript 动态插件桥接平台设计

> 状态：设计稿，待评审
>
> 目标平台：Windows 本机，TypeScript/Node.js 实现，兼容 EvolCore 的 AUN 使用方式。

## 目标与范围

本项目演进为一个可安装、可管理、可动态加载的本地 Agent 插件平台。平台本身负责
插件发现、安装、启停、健康检查、配置、路由和日志；具体模型或桌面应用能力由插件
提供。千问办公作为第一个完整插件，后续可加入 DSH、豆包、WorkBuddy 等插件。所有
新运行时代码使用 TypeScript，现有 Python bridge 只作为迁移参考，不作为新平台运行时
依赖。

第一阶段支持：

- 从本地目录或压缩包安装插件。
- 不重启主 daemon 的情况下加载、卸载和重新加载插件。
- 每个插件独立声明能力、配置 schema、健康检查和消息处理器。
- 通过本地 Web 管理后台完成插件安装、配置、启停、重载和日志查看。
- 为 EvolCore 提供稳定的 OpenAI 兼容入口，默认仍为 `127.0.0.1:17893/v1`。
- 插件后端可连接外部桌面应用，例如千问办公 CDP `9226`，但不得把 CDP 端口伪装成
  OpenAI HTTP 端口。

不在第一阶段实现：远程公网安装、第三方插件自动升级、插件在独立进程中的强隔离、
跨机器编排和完整多租户权限系统。这些能力保留扩展点，但不能阻塞本地单用户场景。

## 总体架构

```text
                         ┌──────────────────────────┐
                         │        abweb / 浏览器      │
                         └────────────┬─────────────┘
                                      │ localhost HTTP
                         ┌────────────▼─────────────┐
                         │  bridge daemon (Node/TS)  │
                         │  control API + web UI     │
                         │  plugin manager           │
                         │  router + health          │
                         └───────┬──────────┬────────┘
                                 │          │
                    ┌────────────▼──┐  ┌────▼─────────────┐
                    │ qwen plugin    │  │ dsh / doubao ... │
                    │ CDP 9226       │  │ own adapter      │
                    │ OpenAI adapter │  │ optional AUN     │
                    └───────────────┘  └──────────────────┘
                                 │
                         ┌───────▼────────┐
                         │ EvolCore / AUN  │
                         │ 17893/v1       │
                         └────────────────┘
```

daemon 只有一个控制平面和一个插件运行时。插件不直接修改 EvolCore 配置，也不直接
操作 EvolCore 或 abweb 的数据库；平台通过稳定的 HTTP/JSON API 和 OpenAI 兼容 API 对接。插件的
模型请求由 `MessageRouter` 转换为统一的 `AgentRequest`，回复再转换为 OpenAI response
或 SSE。这样 AUN、网页后台和未来 CLI 都使用同一套插件生命周期。

推荐采用“同进程动态模块 + 可选子进程”两级模型：默认插件作为 ES module 在 daemon
内加载，支持真正热重载；需要更强隔离或依赖冲突的插件可声明 `process: isolated`，
由后续版本通过子进程 RPC 运行。第一阶段先实现同进程协议和资源清理，避免过早引入
复杂的进程监督。

## 插件契约

每个插件目录必须包含 `plugin.json` 和入口模块：

```json
{
  "id": "qwenwork",
  "version": "1.0.0",
  "displayName": "千问办公",
  "entry": "dist/index.js",
  "apiVersion": "1",
  "process": "in-process",
  "capabilities": ["chat", "openai-compatible", "health"],
  "configSchema": "config.schema.json"
}
```

入口实现统一 `Plugin` 接口：

```ts
export interface PluginContext {
  readonly dataDir: string;
  readonly logger: Logger;
  readonly config: Readonly<Record<string, unknown>>;
  readonly http: PluginHttpRegistry;
}

export interface Plugin {
  readonly manifest: PluginManifest;
  activate(context: PluginContext): Promise<void>;
  deactivate(reason: "stop" | "reload" | "uninstall"): Promise<void>;
  health(): Promise<PluginHealth>;
  handle(request: AgentRequest): Promise<AgentResponse>;
}
```

`activate` 必须完成连接初始化并注册路由；`deactivate` 必须关闭 WebSocket、定时器、
HTTP server、文件句柄和子进程。平台在 reload 时先停止接收新请求，再等待正在运行的
请求或到达超时，最后调用 `deactivate` 并重新导入模块。模块 URL 必须带版本化 cache
参数，避免 Node ESM 缓存导致旧代码继续运行。

插件不能访问平台私有对象、任意插件目录或 EvolCore keystore。需要 AUN 能力时由平台
提供受限 `AunClient` 服务，插件只拿到自己的 AID、允许发送的目标和 `message.send`
封装。配置和密钥从平台注入，不写入 manifest、命令行或普通日志。

## 千问办公插件

当前 `src-ts/llprobe-qwen-bridge.ts` 拆分为 `plugins/qwenwork/`：

- `plugin.json`：声明 `qwenwork`、CDP 9226、OpenAI chat capability。
- `index.ts`：实现 `Plugin` 生命周期和 `Agent.handle`。
- `cdp-client.ts`：target 查找、Runtime.evaluate、键盘输入和回复轮询。
- `openai-adapter.ts`：`/v1/models`、`/v1/chat/completions` 和 SSE。
- `config.schema.json`：`cdpPort`、`httpPath`、`workspace`、会话 ID 等配置。

回复检测必须以 assistant 消息 ID 集合为基准，不能依赖页面当前消息数量。千问办公
新版页面会裁剪旧消息，且 assistant part 不一定包含 `data-assistant-message-id`。
SSE 必须写入真实的 CRLF/空行分隔，不得把 `\\n` 作为字面量发送，否则 EvolCore 会
报 `Gateway returned malformed SSE JSON`。只有 assistant 回复稳定后才结束请求，并
把最终文本交给平台返回给 EvolCore；不要由 qwenwork 插件自行发送第二份 AUN 回复。

## 插件管理器与安装格式

目录布局建议：

```text
%APPDATA%\\agent-bridge\\
  config.json
  plugins\\
    qwenwork\\1.0.0\\plugin.json
    dsh\\1.0.0\\plugin.json
  state\\
    plugins.json
    qwenwork\\config.json
  logs\\
```

`PluginManager` 负责扫描、校验 manifest、解析依赖、加载入口、状态转换和持久化。状态
包括 `discovered`、`installed`、`starting`、`ready`、`degraded`、`stopping`、`failed`、
`disabled`。安装采用临时目录解压和原子重命名；先校验 `id`、版本、入口、apiVersion
和路径穿越，再写入安装记录。卸载默认只删除插件目录和平台配置，不删除日志或用户
明确保留的数据目录。

首版安装源：

1. 本地 `.tgz` 或目录。
2. 受信任的本地插件仓库索引。

未来可加入签名字段 `integrity`、`publisher` 和离线签名验证。未签名插件只能在本机
管理后台显式启用，且默认不自动启动。

## abweb 管理插件

管理后台命名为 `abweb`（Agent Bridge Web），它本身也是一个可安装、可启停、可重载和
可升级的系统插件，不是 daemon 内置的特殊页面。`abweb` 通过平台公开的控制 API 管理
其他插件；停用 `abweb` 不得停止模型插件或 OpenAI 兼容接口。首次初始化可由 daemon
提供最小控制 API 完成安装，安装后由 `abweb` 接管完整管理界面。

`abweb` 默认只监听 `127.0.0.1`，端口由启动配置分配并写入
`state/web-port.json`。UI 可以独立打包安装，也可以由 daemon 提供静态文件；UI 不直接
加载插件代码。

核心 API：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/health` | daemon 和 abweb 健康状态 |
| GET | `/api/plugins` | 插件列表、版本、状态、能力 |
| POST | `/api/plugins/install` | 安装本地目录或压缩包 |
| POST | `/api/plugins/:id/start` | 启动插件 |
| POST | `/api/plugins/:id/stop` | 停止插件 |
| POST | `/api/plugins/:id/reload` | 热重载插件 |
| DELETE | `/api/plugins/:id` | 卸载插件 |
| GET/PATCH | `/api/plugins/:id/config` | 读取或更新配置 |
| GET | `/api/plugins/:id/logs` | 获取结构化日志 |
| GET | `/api/routes` | 查看模型/API 路由 |

配置更新默认只影响后续请求；manifest 标记 `requiresRestart` 的配置项会让 abweb 显示
“需要重载”，由用户点击确认。API 返回统一错误结构和 request ID。管理 API 在本机
仍需 bearer token，token 存在用户配置目录的权限受限文件中，避免任意本地网页调用
安装、卸载和插件配置接口。

## 路由与 EvolCore 兼容

平台维护 `RouteRegistry`，把模型名、插件 ID、OpenAI base URL 和能力关联起来：

```text
qwenwork -> qwenwork plugin -> http://127.0.0.1:17893/v1
dsh      -> dsh plugin      -> internal Agent route
doubao   -> doubao plugin   -> future adapter
```

单个插件故障不能让 daemon 退出。HTTP 请求进入后先检查插件状态和健康缓存；未 ready
返回结构化 503。插件热重载期间新请求短暂返回 503，已接收请求继续完成或按超时取消。
请求队列按插件和会话隔离，千问办公的 UI 输入不能与另一个插件共享队列。

EvolCore 继续使用 `http://127.0.0.1:17893/v1`，因为 `9226` 是 CDP，不是 OpenAI
HTTP 服务。以后多个插件可以使用不同模型名或不同 HTTP path，但不能抢占同一端口和
路由；路由冲突在安装/启动时拒绝。

## 安全、可观测性与故障处理

- 默认只监听 localhost；管理 API 与模型 API 分离 token。
- 日志只记录插件 ID、request ID、耗时、错误类型和 AID 尾部，默认不记录完整 prompt。
- 每个请求有超时、取消信号和最大 body；SSE 客户端断开时取消底层请求。
- CDP 连接断开时插件进入 `degraded`，按退避重连，不阻塞其他插件。
- 插件异常退出或 activate 失败时进入 `failed`，保留上次稳定版本并提示回滚。
- 安装、配置、启停、重载、卸载都写审计日志；敏感配置只返回掩码。

## 分阶段落地

### Phase 1：统一运行时

建立 `Plugin`、`PluginContext`、`PluginManager`、`RouteRegistry` 和本地控制 API；把
qwenwork 迁移为第一个插件；保留当前 17893 OpenAI 兼容行为；补生命周期和 SSE 测试。

### Phase 2：abweb 管理插件

实现独立的 `abweb` 插件和静态 Web UI：插件列表、状态、配置表单、安装、启停、重载、
日志和健康详情。增加本地 token、审计记录和端口发现文件。交互信息架构可以参考
EvolCore 的 ecweb，但不复用 ecweb 的私有组件、数据库或运行时状态。

### Phase 3：插件生态

把 DSH 迁移为 `dsh` 插件，新增豆包插件；定义插件模板、版本兼容检查、依赖声明和
离线安装包。完成插件契约测试和跨插件路由测试。

### Phase 4：可选隔离与升级

按插件 manifest 选择子进程运行；增加签名、完整性校验、版本回滚、升级前健康检查和
崩溃自动恢复。只有在同进程插件的生命周期和审计已稳定后再实施。

## 验收标准

1. 仅安装 qwenwork 插件即可启动 daemon，并通过 `17893/v1` 完成 EvolCore 请求。
2. qwenwork reload 不重启 daemon，正在运行的其他插件不受影响。
3. abweb 插件可以安装、配置、停止、启动、重载和卸载 qwenwork。
4. qwenwork 的 CDP 回复能稳定回到 OpenAI JSON/SSE，并最终由 EvolCore 回传 AUN。
5. DSH 和豆包可以只增加插件目录与 manifest，不修改核心路由代码。
6. 插件异常、CDP 断开、SSE 客户端断开和超时都有可观察状态与结构化错误。

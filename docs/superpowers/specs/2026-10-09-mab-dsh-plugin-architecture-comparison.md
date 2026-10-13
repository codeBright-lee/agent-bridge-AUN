# mu-agent-bridge 与 DSH 插件架构对照及演进方向

## 1. 文档目的

本文记录 mu-agent-bridge（简称 mab）与
~/dev-lih/deepseek-harness（简称 DSH）的插件架构差异，确定 mab 可以借鉴
的设计，并明确暂不照搬的部分。

目标是在保持办公 Agent 通信能力的前提下，逐步增加依赖、配置和版本兼容
管理能力。本文是架构设计，不代表立即替换现有插件运行时。

## 2. 两个项目的定位

### 2.1 mab：通信 Agent 插件平台

mab 的基本单位是一个可运行、可管理的插件：

- agent：处理文本任务，例如千问办公、DSH、豆包和 WorkBuddy。
- channel：负责消息收发和身份管理，例如 AUN。
- management：提供管理页面和控制能力，例如 ABWeb。

插件通过 plugin.json 声明身份、版本、入口和能力，通过 activate、
deactivate、health、handle 参与运行时生命周期。插件之间通过 callPlugin、
Channel 入站接口和受控 HTTP 路由通信。

### 2.2 DSH：可组合的 AI 应用运行框架

DSH 的基本单位是 Cordis 插件或插件组合包（bundle）。插件通过
apply(ctx, config) 向 Cordis 上下文提供服务，其他插件通过依赖注入获取
服务。Profile 决定加载哪些 bundle，cordis.patch.yml 决定配置树如何组合。

DSH 的重点是应用组合、profile 隔离、pnpm 依赖管理和配置 HMR。DSH 插件
不一定对应一个外部通信 Agent，也可能只是服务提供方、配置扩展或 UI 组件。

## 3. 架构差异

| 对比项 | mab | DSH |
|---|---|---|
| 插件入口 | plugin.json 加 activate、deactivate、handle | npm 包导出的 apply(ctx, config) |
| 运行时核心 | PluginManager | Cordis Loader 和 Context |
| 配置方式 | 每个插件独立 config.json | profile、bundle、cordis.patch.yml 多层组合 |
| 插件分类 | agent、channel、management | 服务、应用功能和 bundle |
| 插件间调用 | callPlugin、HTTP 路由 | ctx.provide 和 ctx.get 服务注入 |
| 生命周期 | 启动、停止、重载、卸载、健康检查 | apply、dispose、依赖等待和配置重载 |
| 安装管理 | npm 包和状态目录，ABWeb 可操作 | dsh plugin 调用 pnpm 管理 profile |
| 更新边界 | 下载、校验、替换、重载、回滚 | 依赖变化通常下次 profile 启动生效 |
| 热加载 | 插件重载和配置重载 | 配置 patch 支持 HMR |
| 主要目标 | 稳定运行办公 Agent 通信链路 | 组合复杂 AI 应用能力 |

两者都可以在同一个 Node.js 进程中运行插件，但插件语义不同。mab 管理
可被用户安装和启停的通信能力，DSH 管理应用内部的服务组合。

## 4. 各自优势

### mab 的优势

1. Agent、Channel、AID、Peer、请求、回复和错误都是一等概念，适合办公
   消息闭环。
2. 插件状态明确，ABWeb 可以直接显示发现、启动、就绪、失败和禁用状态。
3. 用户可以从 ABWeb 安装、升级、停止、重载和绑定 AID。
4. npm 包升级前会校验包名、版本、插件 ID 和清单，失败时恢复旧目录。
5. 核心 daemon、插件状态目录和管理入口边界清楚，适合 Windows 长期运行。

### DSH 的优势

1. 服务提供方与使用方通过 Context 解耦，适合大量基础服务组合。
2. bundle、profile、用户 patch 和命令行覆盖层可以按顺序组合。
3. 同一套核心可以启动多个独立 profile，每个 profile 有自己的依赖和配置。
4. 配置文件变化可以重新应用，开发调试效率高。
5. pnpm 支持添加、删除、更新、依赖分析和版本兼容检查。

## 5. mab 的演进原则

### 5.1 保留现有插件契约

以下接口继续作为 mab 的稳定插件契约：

    activate(context)
    deactivate(reason)
    health()
    handle(request)

保留原因是 AUN 需要消息入口，Agent 需要统一任务请求和回复格式，ABWeb
需要独立控制生命周期，现有千问办公、DSH、豆包和 WorkBuddy 也依赖这些接口。

### 5.2 借鉴 DSH 的三项能力

#### 能力一：插件依赖声明

在 npm 包的 package.json 中增加可选的 agentBridge.requires：

    {
      "agentBridge": {
        "plugin": "plugin.json",
        "type": "agent",
        "requires": {
          "mu-agent-bridge": ">=1.0.12",
          "plugins": { "aun": ">=1.0.0" }
        }
      }
    }

核心版本约束由 package.json 声明，运行时插件依赖由 plugin.json 声明。
第一阶段只做启动前校验，不引入复杂依赖求解器。

#### 能力二：配置元数据

继续使用现有 config.schema.json，并增加可选的 reload 元数据：

    {
      "x-agent-bridge": { "reload": "hot" },
      "properties": {
        "aid": { "type": "string", "description": "插件使用的 AID" }
      }
    }

配置策略只有三种，写在 `config.schema.json` 顶层 `x-agent-bridge.reload`：

- hot：调用插件配置重载，不停止进程。
- reload：执行 deactivate("reload") 后重新激活。
- restart：记录需要重启 daemon。

未声明时默认使用 reload，与当前行为兼容。

#### 能力三：核心版本兼容检查

安装、升级和启动时检查 agentBridge.requires。检查失败时不替换当前可用
版本，在运行日志和 ABWeb 中显示要求与当前版本，并保留人工处理入口。

## 6. 推荐的插件清单模型

当前 plugin.json 继续作为运行时清单，逐步增加：

    {
      "id": "dsh",
      "version": "1.0.1",
      "displayName": "DeepSeek Harness",
      "type": "agent",
      "entry": "dist/index.js",
      "apiVersion": "1",
      "process": "in-process",
      "capabilities": ["chat", "health"],
      "dependencies": { "aun": ">=1.0.0" },
      "configSchema": "config.schema.json",
      "reload": "reload"
    }

dependencies 表示运行时插件依赖，不能替代 npm 的库依赖。package.json 中
的 agentBridge.requires 负责发布包和核心版本约束，plugin.json 负责运行时
行为。两处重复字段冲突时，安装校验必须拒绝。

## 7. 配置组合方案

mab 暂不引入完整 cordis.patch.yml，采用三层低复杂度配置：

    插件默认配置
      -> 状态目录中的插件 config.json
      -> ABWeb 或 API 的局部更新

局部更新按字段合并，未修改字段保持不变。校验失败时不写入新配置，旧配置
继续运行。配置更新后，根据 reload 元数据选择热更新、重载或提示重启。

## 8. 热加载与安装边界

可以热加载：AID、模型、路由、超时等不改变依赖的配置，以及 ABWeb 静态资源。

需要插件重载：配置 schema 变化、插件内部连接参数变化、插件代码替换。

需要 daemon 重启：新增或删除插件依赖、核心接口变化、Node 原生依赖变化、
启动参数变化，以及进程模型变化。

安装和更新完成后可以自动执行插件重载；依赖结构发生变化时必须显示“需要
重启后台”，不能伪装成普通热加载成功。

## 9. 安装和升级顺序

1. 下载 npm 包。
2. 校验包名、包版本、插件 ID 和清单版本。
3. 校验核心版本和插件依赖。
4. 校验配置 schema 和入口文件。
5. 将新包放入 staging 目录。
6. 停止或重载插件。
7. 替换正式目录。
8. 启动插件并检查 health。
9. 失败时恢复旧目录和旧配置。
10. 将全过程写入运行日志。

这与当前下载、替换和回滚流程兼容，只增加安装前的依赖和版本校验。

## 10. 安全边界

第三方插件仍然是受信任的 Node.js 代码，npm 清单校验不能把它变成沙箱。

- 安装来源继续限制为声明 mu-agent-bridge-plugin 的 npm 包。
- 包名、插件 ID、入口和类型必须严格匹配。
- requires 只用于兼容性判断，不能绕过安装校验。
- ABWeb 显示发布者、版本、来源和失败原因。
- 未明确授权时不自动安装未知包。
- 如需运行不受信任的插件，应另行设计子进程或容器隔离。

## 11. 分阶段实施建议

### 第一阶段：清单和校验

- 支持 agentBridge.requires 核心版本声明。
- 支持 plugin.json.dependencies 插件依赖声明。
- 安装、升级、启动前检查依赖。
- ABWeb 显示兼容性失败原因。

### 第二阶段：配置元数据

- 读取 config.schema.json 的 reload 元数据。
- 配置保存后按 hot、reload、restart 执行动作。
- 记录配置变更日志。

### 第三阶段：依赖图和管理

- 在 ABWeb 显示插件依赖关系。
- 禁止卸载仍被其它插件依赖的插件，或给出明确确认提示。
- 显示依赖缺失、版本过低和循环依赖。

### 暂不实施

- 不引入 Cordis 作为 mab 的运行时核心。
- 不把所有插件改写成 DSH bundle。
- 不引入完整 profile 和 cordis.patch.yml 配置系统。
- 不新增复杂依赖求解器。
- 不把插件默认改成独立进程。

## 12. 结论

mab 应继续保持 Agent、Channel、AID 和通信消息为核心对象的插件模型，吸收
DSH 在依赖声明、配置元数据、兼容性检查和分层管理方面的做法。

这条路线不会影响现有 AUN、千问办公、DSH、豆包、WorkBuddy 和 ABWeb，同时
可以逐步提高第三方插件的可安装性、可诊断性和升级安全性。

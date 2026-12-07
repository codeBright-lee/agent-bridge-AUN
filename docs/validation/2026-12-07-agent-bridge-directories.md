# agent-bridge 目录现状与隔离范围

日期：2026-12-07。本记录只分析源码与 `.246` 实际目录；本轮先完成 npm 包改名和发布，没有实施默认目录迁移，没有移动或读取身份密钥。

## .246 实际目录

| 用途 | 当前路径 | 内容及来源 |
| --- | --- | --- |
| Windows 程序与运行时 | `C:\Users\molian\AppData\Local\mu-agent-bridge` | `runtime/node.exe`、`app/node_modules/<总包>`、原生辅助程序及维护日志；安装目录本轮保留兼容原路径 |
| 后台状态 | `C:\Users\molian\AppData\Roaming\agent-bridge\state` | 各插件配置、会话归档、后台锁及地址、日志、更新策略 |
| AUN 插件状态 | 上述状态目录下 `aun` | `config.json`、`threads.json`、菜单、绑定、能力操作、归属同步档案、接收图片及插件信任根 |
| 托管插件和下载 | 状态目录下 `npm`、`downloads` | 独立插件安装树、下载缓存和升级暂存/备份；区别于总包内置 `plugins` |
| AUN 身份与 SDK 数据 | `C:\Users\molian\.evolcore` | 当前 `aun_path` 指向此处；AID 数据库、SDK 日志等与 EvolCore 数据共处，正是需要后续隔离的部分 |
| 安装器用户配置 | `C:\Users\molian\.mab` | 安装器用户数据及管理令牌等历史路径 |
| 本轮真机产物 | `C:\Users\molian\agent-bridge-validation\20261207-release-9f2ce7dc` | 固定 tarball、隔离运行时、空 AUN 身份库、状态、升级备份及验收结果 |

只读列举确认 `.evolcore` 下同时存在 `.cache`、`agents`、`AIDs`、`backups`、`CA`、`data`、`eck`、`locks`、`logs`、`projects`。这些目录并非全由 agent-bridge 产生，不能整体搬走或删除。

## 为什么创建 AID 会落进 .evolcore

[src-ts/plugins/aun/index.ts](../../src-ts/plugins/aun/index.ts) 的身份根目录优先级为：插件 `config.aun_path` → `AUN_HOME` → `EVOLCORE_HOME` → `~/.evolcore`。`.246` 的实际配置就是 `~/.evolcore`。创建身份、加载身份和 SDK 客户端均使用这个根目录，因此 npm 包改名不会改变身份落盘位置。

SDK `0.5.47` 将身份和凭据保存在 `<aun_path>/AIDs/<AID>/aun.db`，运行时可能出现 SQLite 的 `aun.db-wal`、`aun.db-shm`；SDK 日志使用 `<aun_path>/logs`。数据库保存身份密钥及凭据，不应复制其内容到文档或提交中。单独创建一个插件状态目录不足以隔离这些文件，必须同时明确配置 AUN 的根目录。

后台状态根目录来自 [src-ts/cli.ts](../../src-ts/cli.ts)：优先 `AGENT_BRIDGE_STATE_DIR`，Windows 默认为 `%APPDATA%/agent-bridge/state`；没有 `APPDATA` 时当前回退为 `~/.agent-bridge/agent-bridge/state`。插件数据为 `<state>/<插件 ID>`。安装器目录来自 [installer/node/common.ts](../../installer/node/common.ts)。

## 下一步隔离目标

按用户要求，建议统一收敛到用户 home 下的 `~/agent-bridge/`：

```text
~/agent-bridge/
├── runtime/       程序和内置插件
├── state/         后台及各插件配置、日志、会话、托管插件和下载
├── aun/           AIDs、SDK 日志及身份相关数据
└── temporary/     本工程安装与升级临时文件
```

需要同步核对 AUN 路径回退、安装器与启动环境、管理令牌、卸载数据清理以及旧身份的明确接管范围。已有显式 `aun_path` 应保留可回退的迁移步骤；不能直接把整个 `.evolcore` 改名，也不能由本工程修改 EvolCore 或 ACP-APP。

新建 AID 的预期验收应同时核对身份库、SQLite 附属文件、SDK 日志、插件配置和会话数据全部位于 `agent-bridge` 根目录，并比较 `.evolcore` 目录状态未被改变。本轮正式包仍保留旧默认值；本轮验收通过显式 `aun_path` 使用独立空身份库，未创建 AID。

## 本轮目录核查方法

通过工程记录的 SSH 密钥连接 `.246`，只读取 `state/aun/config.json` 的 `aun_path` 字段并列举身份根及状态根的一级子目录；没有读取 AID 数据库、令牌或私钥内容。`agents`、`projects` 等 EvolCore 目录只确认存在，没有遍历其业务内容。

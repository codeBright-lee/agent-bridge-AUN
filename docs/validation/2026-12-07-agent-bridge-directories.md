# agent-bridge 目录分析与身份隔离结果

日期：2026-12-07。包改名后继续完成身份隔离：总包 `agent-bridge-aun@1.0.106`、AUN 插件 `agent-bridge-auncore@1.0.87` 的实际构建源码为 `7acc847a3d281f4152725f68b48f0934e385e944`，内部插件 ID 仍为 `aun`。

## 新版实际使用的目录

| 用途 | 默认路径及内容 |
| --- | --- |
| AUN 身份及 SDK 数据 | `~/agent-bridge/aun`；Windows 为 `C:\Users\molian\agent-bridge\aun`，保存 `AIDs/<AID>/aun.db`、SQLite 附属文件及 SDK 设备标识、锁、缓存等 |
| 后台状态 | Windows 为 `%APPDATA%/agent-bridge/state`；没有 `APPDATA` 时为 `~/.agent-bridge/agent-bridge/state`，可用 `AGENT_BRIDGE_STATE_DIR` 指定 |
| AUN 插件状态 | `<state>/aun`，保存配置、话题、管理绑定、能力操作、接收图片及插件信任根 |
| 托管插件与下载 | `<state>/npm`、`<state>/downloads`，保存独立插件安装树、缓存、升级暂存和备份 |
| 程序与安装器 | 已有 Windows 安装继续使用 `%LOCALAPPDATA%/mu-agent-bridge`；安装器用户配置继续使用 `~/.mab` |
| 本轮真机产物 | `C:\Users\molian\agent-bridge-validation\20261207-home-7acc847a`，保存固定 tarball、隔离后台、状态、回滚备份和验收结果 |

身份库和本轮验收目录位于用户 home 下的本工程目录；后台状态、程序和安装器继续使用各平台的用户级目录。身份与后台状态分别保存；本轮没有统一搬迁程序、状态或安装器历史目录。

身份根的选择顺序已改为 `config.aun_path` → `AUN_HOME` → `~/agent-bridge/aun`，不读取 `EVOLCORE_HOME`。旧配置指向 `.evolcore` 时自动切换到独立默认目录，持久清除旧关联和身份记录；不复制、加载或删除旧身份。符号链接、Windows 目录联接和身份库内的别名也不能指向旧目录。核心不再扫描外部身份文件，关联流程不再执行 `ec agent disable/set/reload`。

`.246` 真机通过 CLI、HTTP 分别创建新身份，完成真实 AUN 加密请求与回执，并验证重载恢复。只读列举的新身份根包含 `.cache`、`AIDs`、`CA`、`locks`、`.device_id`、`.device_id.hmac`、`local-p2p.sqlite3`；三个测试身份的数据库均在该根的 `AIDs` 下。SDK 按需生成的日志也以独立身份根为路径基础；验收关闭了文件日志，因此本次列举没有 `logs`。旧 `.evolcore/AIDs` 名称清单前后相同。本次使用隔离后台验收，没有替换 `.246` 在线旧实例；在线实例需升级后才应用新行为。

## 调整前的 .246 目录快照

以下为包名首轮发布后的旧实例快照，解释原先混用的原因，不代表新版默认行为。

| 用途 | 当前路径 | 内容及来源 |
| --- | --- | --- |
| Windows 程序与运行时 | `C:\Users\molian\AppData\Local\mu-agent-bridge` | `runtime/node.exe`、`app/node_modules/<总包>`、原生辅助程序及维护日志；安装目录本轮保留兼容原路径 |
| 后台状态 | `C:\Users\molian\AppData\Roaming\agent-bridge\state` | 各插件配置、会话归档、后台锁及地址、日志、更新策略 |
| AUN 插件状态 | 上述状态目录下 `aun` | `config.json`、`threads.json`、菜单、绑定、能力操作、归属同步档案、接收图片及插件信任根 |
| 托管插件和下载 | 状态目录下 `npm`、`downloads` | 独立插件安装树、下载缓存和升级暂存/备份；区别于总包内置 `plugins` |
| AUN 身份与 SDK 数据 | `C:\Users\molian\.evolcore` | 旧实例的 `aun_path` 指向此处；新版不再使用该目录 |
| 安装器用户配置 | `C:\Users\molian\.mab` | 安装器用户数据及管理令牌等历史路径 |
| 本轮真机产物 | `C:\Users\molian\agent-bridge-validation\20261207-release-9f2ce7dc` | 固定 tarball、隔离运行时、空 AUN 身份库、状态、升级备份及验收结果 |

只读列举确认 `.evolcore` 下同时存在 `.cache`、`agents`、`AIDs`、`backups`、`CA`、`data`、`eck`、`locks`、`logs`、`projects`。这些目录并非全由 agent-bridge 产生，不能整体搬走或删除。

## 旧版为什么写入外部身份目录

旧版 [src-ts/plugins/aun/index.ts](../../src-ts/plugins/aun/index.ts) 的身份根目录优先级为：插件 `config.aun_path` → `AUN_HOME` → `EVOLCORE_HOME` → `~/.evolcore`。`.246` 的旧配置就是 `~/.evolcore`。创建身份、加载身份和 SDK 客户端均使用这个根目录，因此仅改 npm 包名不会改变身份落盘位置；本次进一步修改了路径解析及加载流程。

SDK `0.5.47` 将身份和凭据保存在 `<aun_path>/AIDs/<AID>/aun.db`，运行时可能出现 SQLite 的 `aun.db-wal`、`aun.db-shm`；SDK 日志使用 `<aun_path>/logs`。数据库保存身份密钥及凭据，不应复制其内容到文档或提交中。单独创建一个插件状态目录不足以隔离这些文件，必须同时明确配置 AUN 的根目录。

后台状态根目录来自 [src-ts/cli.ts](../../src-ts/cli.ts)：优先 `AGENT_BRIDGE_STATE_DIR`，Windows 默认为 `%APPDATA%/agent-bridge/state`；没有 `APPDATA` 时当前回退为 `~/.agent-bridge/agent-bridge/state`。插件数据为 `<state>/<插件 ID>`。安装器目录来自 [installer/node/common.ts](../../installer/node/common.ts)。

## 与原隔离设想的对应关系

原分析曾提出将程序、状态和临时文件也统一到 `~/agent-bridge/`。本次落实身份隔离，其它路径继续沿用已有平台约定；实际布局为：

```text
~/agent-bridge/
└── aun/           AIDs、设备标识、缓存、锁及身份相关 SDK 数据
```

安装器、卸载器、Python 桥接脚本和当前验收脚本也已改为独立身份目录并拒绝访问旧目录。合法独立的 `aun_path` 保留；旧身份不迁移、不接管，需要重新创建身份。没有修改 EvolCore 或 ACP-APP 工程。

## 本轮目录核查方法

通过工程记录的 SSH 密钥连接 `.246`，只读取 `state/aun/config.json` 的 `aun_path` 字段并列举身份根及状态根的一级子目录；没有读取 AID 数据库、令牌或私钥内容。`agents`、`projects` 等 EvolCore 目录只确认存在，没有遍历其业务内容。

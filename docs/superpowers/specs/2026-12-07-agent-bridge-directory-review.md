# Agent Bridge 目录现状与精简审阅稿

日期：2026-12-07。状态：**现状已核查，目录调整供用户 review，本轮仅整理文档。**

本文讨论安装后的程序和运行数据目录。首轮依据 `main` 源码 `27954651` 和当晚的限定目录检查，后续依据 `ba4f13ce` 及 `.225` 全盘只读扫描补充复核；桌面客户端复用与其它插件比较依据 `fa19ad0b` 源码及 21:15 的进程元数据复核。用户要求：脱离 **EvolCore**，尽量少改代码、减少目录，不把桌面客户端的大量数据重复放进 Bridge。

今天下午已有[目录分析与身份隔离结果](../../validation/2026-12-07-agent-bridge-directories.md)，后续[总包边界、插件按需安装与独立目录需求](2026-12-07-agent-bridge-host-on-demand-design.md)第五节写过统一目录草案。本稿先展开现状，并收窄目录调整的建议；此前的全量拆包需求不在本轮执行。

## 一、现有目录总览

目前没有一个已经统一完成的 `Agent Bridge` 根目录。Windows 默认数据分散如下；`%USERPROFILE%` 在这两台主机上均为 `C:\Users\molian`。

```text
%USERPROFILE%/
├── agent-bridge/                         # 新版独立 AUN 身份根的上级目录
│   └── aun/
│       ├── AIDs/<AID>/aun.db             # 身份数据库，可能附带 -wal、-shm
│       ├── .cache/                      # SDK 缓存
│       ├── CA/                          # SDK 信任材料
│       ├── locks/
│       ├── .device_id
│       ├── .device_id.hmac
│       └── local-p2p.sqlite3
├── .mab/                                # 历史安装器配置与启动记录
│   ├── paths.json                       # Node、CLI 路径及启动设置
│   ├── token.txt                        # 管理令牌
│   └── daemon*.log                      # 旧启动流程的输出日志，按安装情况存在
└── AppData/
    ├── Roaming/agent-bridge/
    │   ├── state/                       # 后台核心与插件状态，下一节展开
    │   └── onboarding/                  # .225 现场存在的安装引导记录
    └── Local/
        ├── mu-agent-bridge/             # MSI/安装器历史程序及维护目录
        │   ├── runtime/                 # Node、npm、npx 及其依赖
        │   ├── app/node_modules/<总包>/  # 后台总包及依赖
        │   ├── node/                    # 编译后的安装维护程序
        │   ├── windows-host.exe
        │   ├── bundle.json
        │   ├── temporary/               # 安装维护临时文件
        │   └── *.log                    # 安装、维护、后台启动日志
        └── Doubao/
            ├── Application/             # 豆包官方程序
            └── User Data/               # 豆包原有用户数据
```

这是按用途合并的现状图，不表示每台主机都存在所有节点。`.246` 当前 `~/agent-bridge/` 下只有 `aun/`；`.225` 尚无 `~/agent-bridge/`。`.246` 的上述程序目录含完整安装器载荷，`.225` 同名历史目录主要留有旧脚本和日志，不能仅凭目录名称判定实际后台位置。

核心代码若通过用户自行执行的全局 npm 安装，其位置由 npm prefix 决定，不能统一假设在 `Local/mu-agent-bridge/app`。

## 二、现有后台状态目录

默认 `<state>` 为 `%APPDATA%\agent-bridge\state`，可通过 `AGENT_BRIDGE_STATE_DIR` 显式覆盖。CLI 在没有 `APPDATA` 时实际回退为 `~/.agent-bridge/agent-bridge/state`，尚未统一为 `~/agent-bridge/state`。

```text
<state>/
├── aun/                                 # AUN 插件运行状态，不是 AID 密钥库
│   ├── config.json                      # 默认 Owner、按 AID 的绑定/能力配置等
│   ├── threads.json                     # 话题记录
│   ├── bridge-bindings.json              # Bridge 与管家绑定
│   ├── ability-operations.json           # 能力操作账本
│   ├── access-policy.json                # 访问策略
│   ├── peer-requests.json                # 联系请求
│   ├── received-images/                  # 接收到的图片
│   └── CA/                              # 插件侧信任材料
├── doubao/
│   ├── config.json                      # 有保存配置时存在
│   ├── desktop-cdp.json                 # 恢复流程保存的 CDP 端口，按需生成
│   └── desktop-profile/                 # 额外启动的豆包用户数据副本
├── <其它插件ID>/                        # 各插件独立配置和状态
├── npm/<npm包名>/node_modules/<npm包名>/ # PluginManager 托管的插件代码及依赖
├── downloads/                           # 包下载、校验和安装暂存
├── logs/                                # 后台日志
├── session-archive/                     # 启用归档后产生的会话记录
├── desktop-layouts/                     # 新版布局服务配置和状态，按需生成
├── daemon.lock/                         # 单实例锁目录
├── daemon-address.json                  # 后台地址和 PID
├── channel-sessions.json                # 通道会话索引
├── paired-sessions.json                 # 网页等管理会话的配对记录，按需生成
├── plugin-trust.json                    # 插件信任设置
├── versions.json                        # 包版本检查结果
└── update-policy.json                   # 更新策略，保存后生成
```

`.225` 现场的其它插件目录为 `abweb`、`cc-tunnel`、`chatgpt`、`claude-cli`、`codex-cli`、`codex-tunnel`、`dsh`、`dsh-chrome`、`feishu`、`hermes`、`manager`、`personal-assistant`、`qwenwork`、`workbuddy`、`zcode`。目录存在不等于插件正在使用；当前 PluginManager 启动插件时会创建对应的 `<state>/<插件ID>`。

`.246` 另外留有 `backups/`、`verification/`、`mab-core-update-*` 等备份或验收/升级目录。它们是现场遗留项，不应全部变成新安装的固定目录。

要区分三种东西：`npm/...` 是插件程序；`<state>/<插件ID>` 是插件状态；`desktop-profile` 已经是桌面客户端的完整用户数据目录。不能把第三类当作小配置文件。

## 三、Owner 究竟保存在哪里

**当前 Bridge 并没有为每个 AID 写一份 `config.json`。** 本机 AUN 插件共用 `<state>/aun/config.json`，其中按 AID 保存需要区分身份的映射。

| 内容 | 当前保存/核验位置 | 含义 |
| --- | --- | --- |
| `owner_aid` | `<state>/aun/config.json` | 创建 AID 时可使用的默认 Owner；创建时显式指定的 Owner 也会更新这个默认值 |
| `ability_owners[<AID>]` | 同一份 `config.json` | 宿主管理员为该 Provider AID 委托的能力确认 Owner |
| `ability_owner_verifications[<AID>]` | 同一份 `config.json` | 对应能力确认 Owner 已完成控制权验证的记录 |
| `bindings[<AID>]` 等 | 同一份 `config.json` | AID 与桌面 Agent 的关联等本地状态 |
| AUN 协议上的真实 Owner | 签名 `agent.md` 与 SDK 返回的 Ownership 共识 | 不由上述默认值或能力确认配置直接决定 |
| Owner 联系名录 | Owner 的 AUN Storage：`/data/directories/v2/contacts.json` | 远端名录，不是本地每个 AID 的 `config.json` |
| AID 本地身份数据 | `<aun根>/AIDs/<AID>/aun.db` | SDK 管理的身份库，不是 Bridge 插件配置文件 |

直接依据：

- [AUN 插件持久化](../../../src-ts/plugins/aun/index.ts)：`persist()` 把上述映射写入 `context.dataDir/config.json`；`defaultOwnerCommand()` 保存 `owner_aid`。
- [PluginManager](../../../src-ts/plugin-manager.ts)：给 AUN 的 `dataDir` 是 `<state>/aun`。
- [配置 schema](../../../packages/aun/config.schema.json)：明确说明 `ability_owners` 不等于 AUN 协议 Ownership。
- [归属核验](../../../src-ts/plugins/aun/ownership.ts)：校验签名名片与协议共识，而不是直接相信本地 `owner_aid`。
- [已有默认 Owner 回归](../../../tests-ts/aun-plugin.test.ts)：直接断言默认 Owner 被写入插件数据目录下的一份 `config.json`。

用户记忆中的 EvolCore `agents/<AID>/config.json` 确实是其每个 Agent 的配置路径。只读检查旁边的 EvolCore 源码还发现，当前 `src/config/owner-config.ts` 会去掉根级 `owner/owners`，`src/core/ownership/owner-resolver.ts` 以协议共识认定 Owner，缓存位置为 `data/ownership-cache.json`。因此不能把历史每 Agent 配置形式当作当前 Bridge 或 EvolCore 的唯一归属来源。本轮未修改 EvolCore。

减少目录时，建议保留 Bridge 现有这份配置及按 AID 的映射，避免另建 `agents/<AID>/config.json`、再搬一遍 Owner 数据。

## 四、.225 豆包目录与大文件核查

### 4.1 为什么会出现在 Bridge 下面

当前[豆包插件](../../../src-ts/plugins/doubao/index.ts)连接 CDP 失败并进入自动恢复时，会执行以下链路：

1. 选定 `<state>/doubao/desktop-profile` 作为额外用户数据目录。
2. 若尚无 `Local State`，从 `%LOCALAPPDATA%\Doubao\User Data` 复制登录相关项目，包括部分本地存储和数据库。
3. 经[桌面启动函数](../../../src-ts/plugins/desktop-launch.ts)附加 `--user-data-dir=<desktop-profile>` 启动豆包。
4. 豆包随后把该目录当作自己的用户数据根，继续写入缓存、热更新、更新包解压、沙盒、日志和工作文件。

所以这不是把 npm 插件源码复制了一份，而是启动时另开了一个豆包用户数据根。首次复制列表虽未直接包含整个更新或沙盒目录，后续豆包仍会自行生成这些目录；只缩小首次复制范围不能阻止后续增长。

### 4.2 前轮限定目录检查快照

单位采用 `MiB/GiB`，分别为 1024 的二次方、三次方字节。目录大小为普通文件逻辑长度之和，不等于磁盘分配空间；以下是检查时的快照，运行中的客户端仍可能继续写入。

| 主机与位置 | 实测字节 | 换算及说明 |
| --- | ---: | --- |
| `.225`：`Roaming/agent-bridge/state/doubao` | 338,673,459 | 322.98 MiB；只有 `desktop-profile`，创建于当天 16:27:52 |
| `.225`：整个 `Roaming/agent-bridge/state` | 728,573,283 | 约 0.679 GiB；无单个达到 512 MiB 的文件 |
| `.225`：`Local/Doubao/User Data` | 3,470,687,641 | 约 3.232 GiB；豆包原有数据目录 |
| `.225`：整个 `Local/Doubao` | 5,364,846,313 | 约 4.996 GiB；包括官方程序与用户数据，无单个达到 512 MiB 的文件 |
| `.246`：`Roaming/agent-bridge/state/doubao` | 6,080,658,553 | 约 5.663 GiB；额外用户数据目录已明显膨胀 |

`.225` 的 Bridge 豆包目录内最大文件为热更新资源 `hot_update_biz.pak`，122,256,660 字节，另有对应的 120,499,631 字节下载包；`gecko_cache` 总计 268,145,339 字节。创建时间集中在当天 16:27–16:28。后台日志直接记录当天 **16:27:53.184** 使用这个持久化登录目录启动豆包、等待 CDP `9227`，因此能确认目录来自插件恢复启动；所装独立插件为 `agent-bridge-doubao@1.0.55`。本次检查时，没有豆包进程继续使用这个 Bridge 目录，不能把下午创建过目录等同于当前仍在使用。

`.246` 的 Bridge 豆包目录主要占用如下：

| 相对 `desktop-profile` 的位置 | 实测字节 | 来源 |
| --- | ---: | --- |
| `update/unpack` | 1,895,275,709 | 豆包更新包解压，包含 DLL、资源与运行时包 |
| `update/update_download` | 854,927,316 | 一个更新下载包 |
| `sandbox_runtime/bases` | 906,315,572 | 沙盒基础运行时 |
| `Default/sandbox_envs_dir` | 557,586,871 | 沙盒环境 |
| `sdk_storage/log` | 500,458,643 | SDK 日志 |
| `hot_fix` | 328,348,775 | 热更新资源 |
| `sandbox_runtime/downloads` | 307,785,078 | 沙盒运行时下载 |

`.246` 的更新下载与解压合计约 2.561 GiB。最大单文件是 `update/update_download/37aec2bd40fcbfa37a99bfc98a1fe426-9da13e40f4fa71c36c5e6837c88f57a5-2th-package`，854,927,316 字节，约 815.32 MiB；当天 11:28 创建、11:36 写完。进程参数确认 `.246` 当前豆包仍在使用 Bridge 的 `desktop-profile`。

用户先补充位置为 `.225` 的 `.agent-bridge/doubao`，之后说明可能记错目录名，要求全路径搜索豆包相关的“四点几”缓存。因此以上限定目录检查不作为最终搜索范围；后续全盘复核见下一节。

### 4.3 .225 全盘复核：最接近的对象及来源

北京时间 **21:04:41** 起，对 `.225`（`DESKTOP-807RE41`）的两个本地固定磁盘 `C:\`、`D:\` 做不限目录深度的只读扫描。扫描耗时 169.03 秒，遍历 410,854 个目录、2,561,777 个文件；读取失败数为 0。为避免重复计数或越界，不跟随 7,223 个符号链接、目录联接等重解析点；不挂载或读取 WSL 虚拟磁盘内部。

同时查找大于等于 30 亿字节的单文件，以及名称或路径涉及豆包、Bridge、缓存且合计为 30 亿至 60 亿字节的目录。扫描到的两个大文件是系统分页文件和 WSL 虚拟磁盘，均不在豆包目录下。**没有发现豆包相关的 4GB 多单文件。**

最接近用户描述的两处是：

| 完整路径 | 实测字节 | 换算与判断 |
| --- | ---: | --- |
| `C:\Users\molian\AppData\Local\Doubao` | 5,365,423,748 | **4.9969 GiB**；符合“四点几”的容量，但它是豆包程序和数据的总目录，不能整体称为缓存 |
| `C:\Users\molian\.cache` | 5,214,724,144 | **4.8566 GiB**；确实是缓存总目录，但主要内容为语音模型和浏览器工具，不是豆包目录 |

`Local\Doubao` 的主要组成是 `Application` 1,894,159,769 字节、`User Data\sandbox_runtime` 1,368,031,691 字节、`User Data\Default` 1,142,937,717 字节、`User Data\sdk_storage` 548,620,391 字节、`User Data\gecko_cache` 268,145,339 字节。因此它接近 5 GiB，主要是程序、沙盒运行环境与用户数据相加，不是一个失控增长到 4GB 的缓存文件。

`.cache` 在 **21:08:15** 的复核中，主要为 `huggingface\hub` 3,692,573,781 字节、`chrome-devtools-mcp\chrome-profile` 796,042,690 字节、Puppeteer 的 Chrome 439,024,785 字节和 `chrome-headless-shell` 284,293,757 字节。目录中包含 `faster-whisper` 语音模型，不能把这个 4.8566 GiB 的总量归到豆包或 Bridge 名下。此处仅按路径和大小归类，没有加载模型或读取浏览器数据。

另外发现 `C:\Users\molian\AppData\Local\Doubaobak`，合计 **7,392,422,513 字节，6.8847 GiB**，包括旧程序 `Application` 1,950,286,537 字节和旧 `User Data` 5,442,135,976 字节。旧数据里 `update_data` 占 1,923,186,544 字节、`sdk_storage` 占 1,369,004,576 字节；抽查到的较大程序文件创建于 10 月 28 日或 11 月 2 日。可以确认它是另一套旧版本内容，当前证据不能确认由哪个操作创建或改名，不能直接归因于今天的安装。

### 4.4 Bridge 豆包目录的最新状态

前轮 322.98 MiB 的数字是旧快照。另一轮已记录的[登录修复真机验收](../../verification/2026-12-07-doubao-login-copy.md)于 **20:54–20:56** 重建了 `.225` 的托管登录副本；该操作不属于本次只读调查。

本次 **21:08:14** 复核 `C:\Users\molian\AppData\Roaming\agent-bridge\state\doubao`，合计 **3,175,874,945 字节，2.9578 GiB**，包含当前 `desktop-profile` 和保留的 `desktop-profile.before-login-copy-20261207-a2ce2d59`。

主要占用已经变为当前副本中的沙盒基础运行时 917,805,871 字节、沙盒环境 433,114,871 字节、连接器运行时 423,065,350 字节、沙盒下载 318,385,557 字节和沙盒缓存 285,853,526 字节。当前和旧副本还分别保留约 268MB 的 `gecko_cache`；在当前副本中抽查到的沙盒下载创建于 **20:55**，与该轮登录恢复后初始化本地环境的时间一致。

这进一步说明：**额外用户数据目录会让豆包自行再下载和生成一套运行环境，体积并不限于最初复制的登录资料。** 这里确有重复数据和运行环境，但当前不是 4GB 多的单文件，也未直接确认就是用户当时看到的对象。

全盘扫描没有找到名为 `.agent-bridge` 的普通目录。现有证据最支持“用户看到的是目录总量，或将缓存根与豆包总目录记在了一起”；仍不把记忆中的具体对象写成已确定事实。本轮已完成全路径搜索，不以要求用户回忆完整路径作为继续调查的前提。

### 4.5 对规划的直接影响

- Bridge 的插件代码、配置和桌面客户端数据必须明确区分，不把客户端的完整数据副本列为 Bridge 正常目录规划的一部分。
- 只把 `desktop-profile` 换个位置不能减少磁盘占用；只删除缓存也不能阻止该启动方式继续产生更新和沙盒数据。
- 后续优先验证能否复用客户端原有数据目录与登录状态，同时保留 CDP 恢复能力。该变化涉及现有登录与桌面进程，需单独验证，不能直接删掉参数或强制切换路径。
- `.246` 的目录正在使用，本轮未删除、搬迁或清理。现有目录可能同时含会话、登录和工作文件，不能整体当缓存删掉。

### 4.6 CDP 能否直接复用原豆包，以及其它桌面 Agent 是否同样重复

**CDP 接入不要求复制登录、沙盒或运行时。** 对已经开启 CDP 的豆包实例，Bridge 可以连接该实例，调用其原生任务链，并沿用该实例的登录、工作区和本地运行环境。已有[2026-10-29 真机验收](../../verification/2026-10-29-doubao-local-computer.md)明确记录：`.246` 豆包仅带 `--remote-debugging-port=9227`，没有另设 `--user-data-dir`，使用原目录成功完成本地电脑任务及两轮真实 AUN 闭环。这是历史可行性证据，不能代替当前版本的切换验收。

当前普通 CDP 自动恢复选用独立目录，源于 `f107303b`（2026-10-23，修复桌面插件进程归属与自动启动）引入的托管启动方案：从直接带调试参数启动，改成记录托管进程并另设 `desktop-profile`。后续登录迁移修复让副本能够登录，但沿用了这个目录选择。额外 GB 级占用是该启动策略的结果，不能解释为 CDP 的必要成本。

这里要分清两次写入：Bridge 首次复制登录相关文件；豆包把副本当作新用户环境，又自行下载、解压并初始化沙盒和连接器。当前首次复制清单没有整个 `sandbox_runtime`，所以不能把发现的 2GB 多运行环境全部称为“Bridge 复制的 2GB”。但它们确实因额外用户环境而重复产生。把副本改放到 `%LOCALAPPDATA%\Doubao` 下另一个子目录，仍然保留第二套环境，不会消除重复占用；直接复用原 `User Data` 才有机会避免这部分重复。

北京时间约 **21:15**，只读核对 `.225` 的豆包主进程与已声明的 CDP 端点：

| 实例 | PID | 用户目录与 CDP |
| --- | ---: | --- |
| 原豆包窗口 | 19012 | 没有 `--user-data-dir` 或 `--remote-debugging-port` 参数，使用客户端默认目录 |
| Bridge 托管窗口 | 16796 | 使用 `Roaming/agent-bridge/state/doubao/desktop-profile`，CDP `59023` 的 `/json/version` 可达 |

原窗口当前未通过启动参数开启 CDP；不能仅凭它已经登录，就直接连接一个尚未开启的调试端点。复用原目录需要让原客户端以 CDP 参数启动；若窗口已经运行，通常涉及先退出再启动，不能直接给运行中的进程补启动参数。本次没有重启窗口、切换连接或读取登录凭据。

豆包的多进程与多实例还需分别判断：

- 一个客户端内部的渲染、GPU、工具等多个进程，可以属于同一个用户环境，并不需要每个进程复制一份目录。
- 本次已有原窗口和独立副本同时运行、登录副本成功完成任务的证据，说明不同用户目录下同账号多实例在这次验收中可用。
- 上述证据不证明两个独立主实例可以同时读写同一个 `User Data`。是否被单实例机制合并、拒绝或产生数据库锁冲突，尚未验证。为多个任务分别启动主实例也没有在本轮被证明必要；候选方案优先在同一个客户端内按原生会话区分任务，并继续检查并发和人工操作影响。
- 当前共享[桌面恢复代码](../../../src-ts/plugins/desktop-launch.ts)还会清理同用户、同安装路径的匹配旧主进程，因此独立用户目录本身也不能保证人工窗口与托管窗口始终互不影响。

其它桌面 Agent 的实际启动策略如下。此表核对的是源码默认行为；只有触发自动启动时才会创建相应用户目录，不能据此断言每台主机都已有大体积副本。

| 插件 | 默认自动启动使用的数据目录 | 同类重复风险 |
| --- | --- | --- |
| [豆包](../../../src-ts/plugins/doubao/index.ts) | `<state>/doubao/desktop-profile`，复制登录条目后启动 | 已实测重复生成 GB 级本地环境、更新和缓存 |
| [WorkBuddy](../../../src-ts/plugins/workbuddy/index.ts) | `<state>/workbuddy/desktop`；经[专用启动器](../../../src-ts/plugins/workbuddy/desktop-launch.ts)设置 `WORKBUDDY_USER_DATA_DIR` | 同样另建用户环境；本轮未统计其实际体积，没有发现同样的登录复制调用 |
| [ChatGPT 插件](../../../src-ts/plugins/chatgpt/index.ts) | `<state>/chatgpt/desktop-profile` | 同样另建用户环境；本轮未统计其实际体积，没有发现同样的登录复制调用 |
| [千问办公](../../../src-ts/plugins/qwenwork/index.ts)、[DSH](../../../src-ts/plugins/dsh/index.ts)、[ZCode](../../../src-ts/plugins/zcode/index.ts) | 默认只增加 CDP 参数，没有另设用户目录 | 不由这些启动路径新增完整用户目录；客户端自身仍可下载更新和生成缓存，用户自定义启动参数另计 |
| [DSH Chrome](../../../src-ts/plugins/dsh-chrome/index.ts) | Linux 自动启动使用 `~/.local/share/agent-bridge/dsh-chrome-profile` | 有单独浏览器用户目录；这是网页接入，不会因此复制 DSH 桌面程序的沙盒 |
| [Hermes Desktop](../../../src-ts/plugins/hermes/client.ts) | 通过 Python helper 连接 Gateway，沿用配置的 `hermesHome` / `HERMES_HOME` | 没有上述桌面 profile 复制启动链 |
| [飞书桌面](../../../src-ts/plugins/feishu-desktop/client.ts) | 通过 Windows 辅助功能操作现有飞书窗口 | 没有上述桌面 profile 复制启动链 |

候选调整方向为：豆包优先复用原客户端、原目录和原生会话；Bridge 只保存配置、端口和会话绑定，不默认再生成完整桌面环境。WorkBuddy、ChatGPT 是否能这样调整须各自验证，不套用豆包的结论。独立浏览器接入也需与桌面客户端另作判断。

若进入实施，不能只去掉一处 `profileDirectory`：豆包普通 CDP 恢复目前使用独立 profile，而 `recoverSandboxRuntime()` 没有传该参数，并针对默认 `Local/Doubao/User Data` 隔离故障运行时，两条恢复路径的目录策略已经不同。需要一起核对首次启动、重连、沙盒恢复、端口记录、进程退出和旧副本内的工作文件，再决定旧目录如何退役。本轮只记录问题与候选方向，不修改运行行为。

## 五、少改动、少目录的审阅建议

本节是候选布局，尚未实现。

```text
~/agent-bridge/
├── aun/                         # 保持当前独立身份根及 SDK 原有结构
├── state/                       # 复用现有状态子树与文件名
│   ├── aun/                     # 继续共用 config.json，不再按 AID 拆配置目录
│   ├── <插件ID>/                # 仅保存需要的插件配置/状态
│   ├── npm/                     # 复用当前托管插件安装树
│   ├── downloads/               # 复用当前下载暂存位置
│   ├── logs/                    # 复用当前日志位置
│   └── installer/               # 归并原 .mab 的安装器配置和路径记录
└── runtime/                     # 安装器管理的 Node、核心及维护程序
    └── temporary/               # 安装维护临时文件，不另建顶层 temporary
```

选择依据：

| 方式 | 改动与取舍 |
| --- | --- |
| **建议：三个顶层目录，内部沿用现状** | 保留已独立的 `aun`；主要调整默认根和安装维护入口，减少对子模块的改动 |
| 沿用下午的四个顶层目录 | 同样可以复用现状，但 `temporary` 单列对本次减少目录没有必要 |
| 把身份、插件状态、代码、缓存全部扁平合并 | 顶层看似更少，但需改 SDK/插件管理路径，升级和清理更难区分数据归属，不建议 |

`aun/` 和 `state/aun/` 虽然同名，前者属于 SDK 身份库，后者属于 Bridge 插件状态；保留两者比合并数据模型改动小。`npm/` 保存已安装插件，`downloads/` 用于下载和失败恢复，也不为少一个目录直接混合。

目录数量还应通过“不使用的插件不初始化状态”“不复制客户端完整数据”“不把验收和历史备份当固定结构”减少。插件按需安装仍以已有需求为依据，不在这份目录文档中另做系统重写。

这份草案在目录部分收窄下午方案：顶层只保留三个，内部尽量复用。全局 npm 的核心代码仍归 npm prefix 管理；操作系统快捷方式、任务与用户指定的工作项目按其原有约定保存。外部桌面客户端的官方程序与数据继续归各自客户端。

## 六、EvolCore 边界和当前生效状态

新版源码的 AUN 根选择顺序是 `config.aun_path` → `AUN_HOME` → `~/agent-bridge/aun`，不再使用 `EVOLCORE_HOME`，也不加载 `.evolcore` 中的 AID。代码在[身份路径解析](../../../src-ts/plugins/aun/identity-paths.ts)。

但是本次只读检查时，`.225`、`.246` 在线配置的 `aun_path` 仍为 `C:\Users\molian\.evolcore`；`.246` 独立 `~/agent-bridge/aun` 来自此前隔离验收。这说明**已提交的新行为和测试目录存在，不代表在线旧实例已完成切换**。

“去掉 EvolCore 中的内容”在本工程中应落实为停止依赖、读取和写入其目录；不整体移动或删除 `.evolcore`。现有规则是旧身份不迁移、不加载，需要在独立目录新建；本轮未调整任何主机配置，也未操作旧身份库。

## 七、本轮核查范围

- 首轮只读检查了 `.225`、`.246` 指定目录，随后完整遍历 `.225` 的 C、D 两盘普通目录和文件；只获取名称、文件长度、时间等元数据，不跟随符号链接或目录联接，也不挂载虚拟磁盘。
- 配置检查仅获取 `aun_path` 和 Owner 字段名，没有输出 Owner 实际值、管理令牌、数据库或密钥内容。
- EvolCore 只读源码用于核对配置形式，没有修改其工程。
- 本轮交付是现状与候选目录文档；未实施目录迁移、客户端数据清理、插件修复、部署或发布。
- 全盘搜索找到 4.9969 GiB 的豆包总目录和 4.8566 GiB 的通用缓存根；未确认用户记忆中对象的唯一对应关系，未清理任何文件。

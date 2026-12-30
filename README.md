# agent-bridge-aun 动态插件平台

运行时使用 TypeScript/Node.js，实现一个可动态发现、启动、停止、重载和安装插件的 daemon。
源码包含千问办公 `qwenwork`、DeepSeek Harness `dsh`、豆包、WorkBuddy、ZCode、ChatGPT/Codex、本地 CLI、个人助理和管理后台。`agent-bridge-aun` 仅发布后台与维护工具；安装器会分别下载 AUN Core、ABWeb 与桌面 Agent 管理员三个独立 npm 包，再按本机桌面下载其它插件。各插件单独发布、升级，不需要同步发布后台。总包包括安装、迁移脚本和[安装升级迁移卸载说明](docs/安装升级迁移卸载.md)。

## Windows 一条命令安装与维护

需要 Windows x64、Node.js 22.16 或更高版本（含 npm），并已安装、登录需要连接的桌面客户端。[Node.js 官网](https://nodejs.org/)

正式安装命令通过 `npm exec` 从 npm 官方源获取 `agent-bridge-aun@latest`，直接运行 `aba install`，无需全局安装 CLI。

### 让桌面 Agent 执行安装

把本 README 的 GitHub 页面地址交给 WorkBuddy、DSH 等具备网页读取和终端执行能力的桌面 Agent，并附上以下指令：

> 请读取这个仓库的 README，再读取 `skills/agent-bridge-install/SKILL.md`，按其中的说明在当前 Windows 用户下安装 Agent Bridge。先检查环境并执行只读预检，通过后继续正式安装；保留已有配置、会话、AID、Owner 和关联。展示安装进度和实际退出码，最后核对后台健康、实际版本、各桌面插件状态及 AID 关联，报告未完成项目和日志路径。

也可以把安装 Skill 全文直接交给桌面 Agent。[安装 Skill](skills/agent-bridge-install/SKILL.md) · [单文本交付](docs/安装升级迁移卸载.md#单文本交付)

### 在 PowerShell 中安装

先检查环境并运行预检。预检通过后，执行正式安装命令。

```powershell
# 检查 Node.js 和 npm。
node --version
npm --version

# 只读检查本机环境与安装工具。
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install --preview

# 预检通过后正式安装后台及默认插件，并按本机客户端检测结果处理桌面接入。
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install

# 安装完成后核对后台实际地址、进程、版本、插件状态和 AID 关联。
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba status
```

安装器沿用已有 AID、Owner、配置、会话、关联和安装进度。默认允许重启需要建立调试连接的桌面客户端，请先保存工作。需要禁止重启时，在正式命令末尾加 `--no-desktop-restart`。

安装退出码 `0` 表示全部完成，`2` 表示部分未完成，`1` 表示整体错误。确认所需插件为 `ready` 且预期的 AID 关联可用。部分未完成时可查看 `%LOCALAPPDATA%\agent-bridge-aun\maintenance.log` 和结果中列出的日志，再用原命令重试。

### 更新已安装组件

统一更新需使用 `agent-bridge-aun` 1.0.129 或更高版本。先用 `npm view agent-bridge-aun@latest version --registry=https://registry.npmjs.org` 确认版本符合要求，再预览实际安装目标并执行更新。

```powershell
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba update --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba update --json
```

更新会维护已登记的后台、符合更新策略的托管插件和桌面 EXE，保留 AID、Owner、关联和会话。后台健康检查失败时回滚。根据 JSON 报告中的组件 ID，可用 `aba update --retry <组件 ID> --json` 单独重试失败项，或用 `aba update --skip <组件 ID> --json` 在本次报告中暂缓该项。也可以通过相同的 `npm exec` 前缀执行这些命令。

### 卸载并保留数据

需要卸载或保留数据重装时，先预览卸载范围，再执行默认卸载。

```powershell
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba uninstall --preview
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba uninstall
```

默认卸载移除程序并保留配置、会话、AID 私钥及已有绑定。重装时，确认卸载完成后再按上面的安装步骤操作。若 Windows Installer 报告 `3010`，请先重启 Windows 完成清理。

单独安装插件或从源码构建，见[手动安装与源码构建指南](docs/手动安装与源码构建.md)。

## 插件源码与 npm 包

实现源码位于 `src-ts/plugins/<插件ID>/`，npm 包清单与说明位于 `packages/<插件ID>/`，本地运行清单位于 `plugins/<插件ID>/`。每个插件的作用、目录、npm 包名及单独安装方法见[插件目录索引](docs/手动安装与源码构建.md#插件与源码目录索引)。

AUN SDK：[npm `@agentunion/fastaun`](https://www.npmjs.com/package/@agentunion/fastaun) · [公开源码及文档](https://github.com/ModelUnion/aun-sdk-core) · [TypeScript 实现](https://github.com/ModelUnion/aun-sdk-core/tree/main/ts)。依赖由 npm 按锁文件自动安装。

## 源码开发

从 GitHub 下载源码后，先运行 `npm ci` 安装锁定依赖，再运行 `npm test`（包含后台、管理页面和插件包构建及测试）。详细逐步命令以及本地启动方式见[源码构建指南](docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。npm 用户安装与 GitHub 源码构建是两条不同流程。

默认监听 `http://127.0.0.1:26107`，管理页面为 `http://127.0.0.1:26107/abweb/`，管理 API 为 `/api/health`、`/api/plugins`，千问办公的
OpenAI 兼容 API 为 `/v1/models` 和 `/v1/chat/completions`。管理页面位于 `/abweb`。
千问办公支持通过 AUN 输入文件、图片和视频附件，并从本轮“已展示最终文件”收集实际输出附件。输入附件文件名会追加本轮唯一后缀并保留扩展名，以便失败时只清理桥接自己的附件。插件等待生成结束后再回传，输出保留文件名和 MIME 类型；桌面客户端不支持的媒体能力以实际回复为准。

千问办公插件使用 CDP `9228`；没有运行千问办公时，daemon 仍会启动，qwenwork 会显示为失败状态，
可以通过管理 API 重载。

安装后使用 `aba start` 启动。首次升级也可运行 `aba migrate`：后台运行时将迁移请求交给后台处理，后台未运行时直接迁移；完成后删除已迁移的旧目录，仍被桌面使用的目录暂缓处理，发生身份或状态目录冲突时保留两边并报告。旧桥仍可使用 `17893`，不会与管理页面冲突。局域网访问时设置
`AGENT_BRIDGE_HOST=0.0.0.0` 和 `AGENT_BRIDGE_TOKEN`，然后访问
`http://<Windows 主机 IP>:26107/abweb/`。页面使用一次性配置码配对后管理插件；请只在可信网络使用。
如果 26107 被旧的 aba 进程占用，可执行 `aba restart`。Windows 会扫描并结束同一 CLI 安装路径的全部旧 daemon，并重新启动。`aba stop` 只停止 daemon。ABWeb 的后台升级按钮沿用后台单包更新入口。后台更新读取 npmjs 的 `latest`，保留高于该版本的本机安装。
已有 AID 的连接状态由 AUN 插件查询，只有当前已连接的身份才能关联 Agent。
本机 AID 来自独立身份库，默认目录为 `~/.agent-bridge/aun`，可通过 `aun_path` 或 `AUN_HOME` 指定独立目录。当前配置使用默认路径时，旧默认目录 `~/agent-bridge/aun` 首次启动时迁入新位置并保留身份；旧配置指向 `.evolcore` 时不会搬动这份旧默认库。
AUN 默认使用独立身份目录。升级后首次启动或运行 `aba migrate` 时，若旧配置指向 `.evolcore`，AUN 会按本工程的 `created_aids` 和旧版创建账本自动迁移本工程创建的 AID 子目录，恢复这些身份的现有关联；不会搬动或删除 EvolCore 根目录、共享数据或未列入本工程创建账本的身份。
插件启动时只连接本工程在独立目录创建并明确关联的身份。
创建新 AID 必须填写 Owner AID，并安装、启动 AUN 插件；创建与通信由该插件完成。
已连接身份保存在 AUN 插件自身的密钥库和配置中。关联 AID 到 Agent 时，由 AUN 插件直接保持连接并转发来信和回复。
其他 Agent 插件可关联 AUN 插件自己创建的身份，由通道直接转发来信和回复。
Windows 可运行 `start-aba.ps1` 注册并启动 `aba` 登录任务；令牌保存在
`%USERPROFILE%\.agent-bridge\token.txt`，页面输入该令牌即可使用管理 API。

本机打开 `http://127.0.0.1:26107/abweb/` 无需配置码。局域网管理页可用一次性配置码配对。
在 Windows 主机运行 `aba pair`，将显示的 6 位码输入
abweb 的“配置码”栏；配对码 10 分钟有效，只能使用一次，连续输错 5 次后需重新执行
`aba pair`。配对成功后登录有效期为 24 小时，浏览器关闭再打开仍可使用；过期后需重新配对。后台重启及升级不会使配对登录提前失效，会话校验信息保存在状态目录的 `paired-sessions.json` 中，磁盘仅保存令牌哈希及原定过期时间；重启不会延长有效期。本机免配对和手动配置的管理令牌按原有规则使用。配置码只能从 Windows 本机的
`127.0.0.1` 接口取得，远程浏览器不能读取。

环境变量：`AGENT_BRIDGE_PORT`、`AGENT_BRIDGE_HOST`、`AGENT_BRIDGE_TOKEN`、
`AGENT_BRIDGE_PLUGINS_DIR`、`AGENT_BRIDGE_STATE_DIR`。默认插件目录是仓库的 `plugins/`，状态目录
统一为 `~/.agent-bridge/state`，Windows 对应 `%USERPROFILE%\.agent-bridge\state`。

跨会话读取默认 `allowFrom: []`（白名单留空），允许所有 Peer 查询本机各来源的 AUN/飞书归档和插件已提供的原生历史，可通过独立无工具端点总结。归档采集默认关闭；读取范围仍受各插件历史能力限制。个人助理也默认接受所有 Peer、允许调用所有已就绪的普通 Agent；需要限制时可配置名单。配置与 `/sessions` 命令见[跨会话读取说明](docs/cross-session-reading.md)。

## npm 插件

后台包 `agent-bridge-aun` 不再内置插件。安装器先启动控制服务，再安装、启动三个默认插件；检测到本机桌面客户端后，再下载对应桌面插件。手动安装或单独补装时，按[逐步安装指南](docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)执行并核验。直接全局安装后台 npm 包不会完成 AID 创建、桌面关联或健康检查。

三个默认插件与其它 npm 插件统一位于 `~/.agent-bridge/state/npm/<包名>/node_modules/<包名>`。已安装托管包为默认插件的唯一有效来源，后台升级不会带回内置版本。旧内置副本在同版本独立包下载、校验并启动成功后清理；断网或加载失败时保留原副本并记录原因，下次启动重试。源码开发仍使用工程 `plugins/`。安装与发布说明见
[`docs/npm-publishing.md`](docs/npm-publishing.md)。

`aba start` 启动时会查询核心包和托管插件的 npm 最新版本，检查状态保存于 aba 状态目录的
`versions.json`，abweb 的“版本管理”区域可查看。托管插件发现新版本后会自动下载、验证并替换；
升级失败会恢复旧插件并继续启动。核心在启动及运行中定时检查 npmjs，仅升级较低版本，不降级高版本测试包。
后台启动和自动安装、升级桌面插件时只连接已运行的桌面。客户端未运行或用户退出后保留离线状态，收到新的对话任务时才按原 `autoStart` 配置尝试启动。Windows 上的 DSH、千问办公、豆包和 WorkBuddy 在桌面进程仍存在且调试端口断开时，会在空闲期间尝试重连；确认端口连接失败后清理旧实例，并带调试参数重新启动。页面未就绪、正在处理任务或禁用自动启动时不会因此重启。ABWeb 中显式“启动/重启桌面”仍由用户触发。此行为需要后台与桌面插件同时升级到支持该启动上下文的配套版本；旧插件不保证遵循新策略。
旧状态目录暂时无法直接移动时，后台沿用旧目录，运行中每五分钟或下次启动自动重试；显式执行 `aba migrate` 会报告迁移暂缓并返回 `2`，不阻断后台与其它插件按原策略下载更新。跨盘迁移先复制到临时目录，确认副本完整后再切换；真正的数据冲突或迁移失败仍报告错误，避免状态分裂或读取部分副本。

核心先暂存并验证新包与依赖，再备份和更新当前启动目录中的发布文件；保留其他本地文件，新 daemon 健康检查失败时恢复旧文件。Windows 的 `start-aba.ps1` 登录任务、命令行和 ABWeb 共用核心升级器，计划任务不必更换启动路径。全局单独安装的插件暂不自动升级。

插件候选包校验通过后，最多等待旧任务两小时；到期以 `PLUGIN_UPGRADE_WAIT_TIMEOUT` 结束桥接任务，最多再给旧插件五秒清理，然后继续升级，失败仍回滚。升级清理会要求保留桌面进程；千问、豆包和 ChatGPT 需使用支持该选项的配套插件。桌面原生生成可能继续，核心会拦截迟到回复；普通停止和重载不套用此期限。详见[升级等待设计](docs/superpowers/specs/2026-10-30-plugin-upgrade-deadline-design.md)。

可用 `aba status` 查看后台、插件以及 AUN 已连接 AID 和关联 Agent 的状态。AUN 插件自己加载本地
`~/.agent-bridge/aun/AIDs` 并建立连接，由 AUN 插件自身管理身份与连接。
可用 `aba address` 查看后台已通过健康检查的本机 URL，添加 `--json` 可获取 host、port、pid 和 url。

插件更新策略可在 ABWeb 的“版本管理”中选择：默认“自动下载并安装”；“自动下载，手动安装”会把新版本缓存到状态目录并等待页面操作；“手动下载和安装”只检查版本。策略保存在 `state/update-policy.json`，插件下载缓存位于 `state/downloads`。

自动升级信任可在 ABWeb 的“自动升级信任”中设置。npm 提供者 `m2lihui` 默认可信，其他提供者默认不可信；用户可以取消提供者信任，也可以对单个插件设置允许或禁止。插件单独设置优先于提供者设置。信任配置保存在 `state/plugin-trust.json`，npm 发布者信息以 registry 元数据为准；查询失败时插件保持发现状态，但不会自动升级。旧的 `AGENT_BRIDGE_TRUSTED_PACKAGES` 包名名单继续兼容，直到对应提供者或插件存在明确设置。

启动和定期更新会检查已安装及明确允许的插件包。提供者信任只核验发布者，不会自动安装所有可选插件；桌面插件由安装器按实际检测结果下载，其它插件由用户在 ABWeb 中选择安装。已安装包或重复插件 ID 不会被覆盖。

运行时会发现核心包依赖和 `AGENT_BRIDGE_PLUGIN_PACKAGES` 中声明的 npm 包。插件包在自己的
`package.json` 中声明 `agentBridge.plugin`，平台复用统一的 `activate`、`deactivate`、`health`、
`handle` 生命周期。已加载插件可以通过管理 API 重载；新增 npm 包后重启 daemon 最可靠。

abweb 插件目录从 npm 搜索带 `mu-agent-bridge-plugin` 关键词的包，按包元数据中的
`agentBridge.type` 展示 Agent、Channel 和管理插件；安装后以 `plugin.json` 的类型和能力
再次校验，不根据包名推断类型。搜索结果有收录延迟，可在页面直接输入 `agent-bridge-*`
包名安装。已安装插件按清单能力兼容旧版分类。AUN 通道插件包名为 `agent-bridge-auncore`，安装后在 AUN 身份页手动关联每个 AID；未关联的 AID 不会自动投递，关联操作只修改指定 AID。

个人助理的独立 npm 包名为 `agent-bridge-pa`，运行时 ID、源码和数据目录仍用 `personal-assistant`。在 ABWeb 的“已安装插件 → 个人助理 → 配置模型”选择已安装来源：五个桌面 Agent、Codex CLI、Claude CLI，或 OpenAI 兼容接口；列表由后台动态发现。来源未就绪时显示原因并保留原配置。专用 AUN AID 仍关联到 `personal-assistant`，Peer 和可调用 Agent 仍受原白名单限制。详见[个人助理使用说明](packages/personal-assistant/README.md)。

个人助理支持按 AUN Peer 保存长期偏好、加载个人或共享 `SKILL.md`，并在当前会话提炼技能。`/assistant memory` 提供查看、设置、确认和忘记，`/assistant skill` 提供查看、学习、运行、启停与恢复；默认自动提炼为草稿。ABWeb 原配置对话框可设置“技能与习惯”，资料跨新会话和模型来源保留。共享目录由管理员显式配置，内容会对获准访问个人助理的 Peer 可见。

`workbuddy` 插件包名为 `agent-bridge-workbuddy`，显式关联后按对端保持会话。默认问答使用独立的 `@tencent-ai/codebuddy-code` CLI，须单独登录；没有 CLI 时使用桌面端 CDP。CLI 未登录时不会自动切换到桌面账号。个人助理选择 WorkBuddy 桌面模型来源时请设置 `transport: "cdp"`。

`zcode` 插件包名为 `agent-bridge-zcode`，通过 ZCode v4 桌面端 CDP 收发文本。Windows 后台启动或重载插件时，会自动从注册信息和开始菜单查找并带 CDP 参数启动 ZCode；默认端口为 `9231`，可在插件配置设置 `cdpPort`，或使用 `ZCODE_CDP_PORT` 覆盖。插件保护未发送的草稿；已人工启动但未开启 CDP 时，请先从托盘退出再重载。启动参数和会话说明见 [插件文档](packages/zcode/README.md)。

插件仍在 daemon 的同一个 Node.js 进程内运行。修改插件入口依赖后应重启 daemon，避免模块缓存
影响新代码。

源码开发时，工程目录中的 AUN、ABWeb 与 manager 会出现在插件列表。ABWeb 的“安装本地插件”
可填写 **Windows 主机上**包含 `plugin.json` 的目录路径，例如编译后的
`C:\path\to\agent_bridge\packages\dsh`；安装后可在下拉框中启动。源码目录中已发现的千问办公无需再次安装。
“安装 npm 插件”只适用于包已经公开发布的情况。npm 发布令牌仅供发布脚本向 npm 官网认证，
与 abweb 配置码无关；账号锁定期间无需填写发布令牌。

## 开发目录

开发 checkout 仍支持 `plugins/<id>/plugin.json` 平铺目录。设置 `AGENT_BRIDGE_PLUGINS_DIR`
可以使用其他插件目录；这条路径用于本地开发，不是公开 npm 包的安装方式。

WorkBuddy、千问办公、豆包、DSH、DSH Chrome、ZCode 和 ChatGPT 均支持独立的 Ability 注册目录。源码开发可用 `aba ability add <plugin> <path> --name <名称>` 生成默认禁用的扩展模板，完成 handler 后编译进对应插件；AUN 复用统一的能力发布、发现和逐次确认流程。

上述七个插件与 Hermes Desktop 均注册 readiness、`run`、`recent`、`read`、`switch` 和 `new`。注册不代表当前传输支持所有操作：

| 插件 | 任务管理支持范围 |
| --- | --- |
| WorkBuddy | CDP 支持四项管理能力；目录和正文受已加载内容限制，CLI 模式明确返回不支持。 |
| ChatGPT | CDP 支持四项管理能力；目录限已加载侧栏，正文限当前活动会话。 |
| 千问办公 | 原生 CDP 支持四项管理能力；relay 和 CLI 模式明确返回不支持。 |
| 豆包 | 支持四项管理能力；`switch` 只选择后续原生定向执行的会话，不切换桌面显示。 |
| ZCode | 激活后委托 WorkBuddy 的 CDP 实现，支持范围由实际客户端决定。 |
| DSH / DSH Chrome | 均支持四项管理能力；Chrome 网页版目录和正文范围受当前页面限制。 |
| Hermes Desktop | 原生 Gateway 支持四项管理能力；正文仅能读取仍在 Gateway 内存中的会话。 |
| Claude CLI / Codex CLI | 仅支持 `agent/task/run`，不提供 `recent`、`read`、`switch`、`new` 或桌面 readiness。 |

参数、会话选择和临时 ID 限制见[桌面 Agent Ability 使用说明](docs/desktop-agent-ability.md)。

## 旧桥入口

仓库仍保留 Python bridge 作为兼容入口：

- `src/llprobe-qwen-bridge.py`：连接千问办公 CDP `9226`，默认身份 `qwenbg.agentid.cn`
- `src/llprobe-wb-bridge.py`：调用 CodeBuddy CLI

## 准备环境

在 Windows PowerShell 中执行：

```powershell
.\setup.ps1
```

脚本会创建 `.venv` 并安装 `fastaun` 与 `aiohttp`。CodeBuddy 桥还需要已登录的
`@tencent-ai/codebuddy-code` 和 PATH 中的 Node.js。若 CodeBuddy 不在默认 npm
目录，可设置：

```powershell
$env:CODEBUDDY_NPM_DIR = 'C:\path\to\node_modules\@tencent-ai\codebuddy-code'
```

千问工作区默认使用 `%APPDATA%\QwenWorkCN\workspace`，可用 `$env:QWEN_WORKSPACE`
覆盖；AUN 数据默认使用用户目录下的 `.agent-bridge/aun`，可通过 `$env:AUN_HOME` 指定独立目录。
千问 CDP 端口默认为 `9228`，也可用 `$env:QWEN_CDP_PORT` 或 `$env:AGENT_BRIDGE_QWEN_CDP_PORT` 覆盖。守护进程注入端口优先级最高，用来覆盖插件配置中的冲突端口；之后依次读取插件配置、环境变量和默认值。守护进程默认保持监听端口 26107；被其他程序占用时报告错误，仅显式配置 `AGENT_BRIDGE_FALLBACK_PORTS` 才允许回退。豆包和 WorkBuddy 分别使用 `DOUBAO_CDP_PORT`、`WORKBUDDY_CDP_PORT`，也支持对应的 `AGENT_BRIDGE_*_CDP_PORT`。

## 自检与运行

```powershell
.\.venv\Scripts\python.exe src\llprobe-wb-bridge.py --test "你好"
.\.venv\Scripts\python.exe src\llprobe-qwen-bridge.py --probe
.\.venv\Scripts\python.exe src\llprobe-qwen-bridge.py --direct "hi"
.\.venv\Scripts\python.exe src\llprobe-wb-bridge.py --aid <AID>
.\.venv\Scripts\python.exe src\llprobe-qwen-bridge.py --aid <AID>
```

两个桥都只加载已有 AID；首次使用前请先在独立的 `AUN_HOME` 目录中注册身份。

## TypeScript 自检

```powershell
npm install
npm test
npm run self-test -- hi
```

Agent 通过 `AgentRegistry` 注册；DSH 也可以作为动态 `dsh` 插件加载。DeepSeek Harness 不在默认
Windows 路径时，可设置 `DSH_INSTALL_DIR`。

## AUN 身份管理

创建、连接、关联和 AUN 通信统一由独立 `agent-bridge-auncore` 插件完成。安装并启动 AUN 后，在 ABWeb 的“通道 → AUN”创建或选择身份，再将已连接 AID 关联到已启动的 Agent；用 `aba status` 查看状态。创建 AID 时将 Owner 传给 SDK 的注册流程并尝试同步 Owner 名录；注册、连接及名录成功不代表 Owner 双边共识已激活。完整步骤见 [AUN 插件与 AID 身份管理](docs/aun-plugin-identities.md)；给 Codex、Claude Code 直接执行的 CLI 说明见 [使用说明](使用说明.md)。

名录查询由 AUN 插件直接访问 SDK，支持 `aba directory list --self <已连接AID> --format json` 和 `aba directory show <联系人AID或名称> --self <已连接AID> --format json`。旧身份可运行 `aba aun repair-owner <已连接AID> --owner <原OwnerAID> --json` 修复单个 AID，或运行 `aba aun repair-old-aids --json` 检查并修复当前已连接且关联桌面 Agent 的旧 AID。命令只使用新鲜签名核验出的 Owner，不从默认配置猜测或转移到其他 Owner；需 Owner 确认时返回待办状态和操作号。详见[名录与旧身份修复设计](docs/superpowers/specs/2026-11-04-aun-directory-ownership-design.md)。

### 飞书凭据与办公 Agent 关联

在 ABWeb 的“飞书通道 → 手动配置凭据”中填写 App ID、App Secret，并选择“关联办公 Agent”。Secret 使用密码框显示；已保存的密钥保持掩码，不通过状态接口返回。WorkBuddy、千问办公、豆包根据运行后台的机器上是否存在可执行文件检测，文件缺失或插件未就绪的选项置灰。自定义安装位置请在对应插件配置中填写 `executablePath`。

也可以使用 CLI，Secret 在命令执行后隐藏输入，不写在命令参数中：

```bash
aba feishu configure cli_你的应用ID --agent workbuddy
aba feishu agents
aba feishu list
aba feishu bind cli_你的应用ID workbuddy
aba feishu unbind cli_你的应用ID
```

`configure` 保存凭据及可选关联后，需要在 ABWeb 重载飞书插件以连接机器人。非交互终端请使用网页密码框；不要把 Secret 写进命令行、脚本或仓库。

### 本地 CLI Agent

新增两个独立插件：`agent-bridge-codex-cli`（Codex CLI）与 `agent-bridge-claude-cli`（Claude Code CLI），按需独立安装。支持在 abweb 配置、启停及通过通道关联 AID，沿用本机 CLI 的登录和默认模型。详见 [本地 CLI 插件使用说明](docs/local-cli-agents.md)。

Hermes Desktop 原生网关插件：参见 [使用说明](packages/hermes/README.md)。

## 后台更名与独立管理员

常驻后台 npm 包名为 `agent-bridge-aun`，CLI 使用 `aba`、`agent-bridge`，原配置目录、服务标识、单实例锁与插件发现关键词保持兼容。旧 `mu-agent-bridge` 插件依赖声明仍可读取；新插件可声明 `agent-bridge-aun`，旧 `mu-agent-daemon` 依赖键也兼容；同时声明多种约束时必须全部满足。AUN 独立插件改名为 `agent-bridge-auncore`，内部 ID 仍为 `aun`。

“AI管家”仍是 `personal-assistant` / `agent-bridge-pa`，保留模型、技能和记忆。新增“桌面 Agent 管理员”为 `manager` / `agent-bridge-manager`，绑定独立管理 AID，仅提供本机桌面命令及无模型消息透传。配置和全部命令见 [管理员说明](packages/manager/README.md)。

旧后台不能仅凭 npm 包更名发现新地址。已核对的 `mu-agent-bridge@1.0.100` 和 `mu-agent-daemon@1.0.101` 更新器查询 `mu-agent-daemon@latest`；更早版本还可能查询 `mu-agent-bridge`。构建分别在 `dist/packages/legacy-bridge`、`dist/packages/legacy-daemon` 生成同源码过渡包，包声明保留各自旧名称，以通过旧更新器的包名校验。过渡包运行后使用新版更新器查询 `agent-bridge-aun`，相同版本也允许从旧包名切到新包名；物理安装目录保持原路径，避免启动入口失效。

自动升级需先发布新总包，再按发布门槛发布高于旧安装版本的旧名过渡包；只发布新总包或只发布 `mu-agent-bridge`，不能使上述旧后台自动发现更新。这里的构建支持不代表过渡包已经发布，也不代表旧启动脚本、目录迁移与回滚已在所有旧安装上验收。
abweb“版本管理”显示各包 npm 最新版本的“最新更新时间”，取该版本的发布时间；本地化显示，无有效数据时为“未知”，不会用检查时间代替。

默认主包不携带插件，安装器独立下载 AUN、ABWeb 与 manager。安装器仅为本机检测到的桌面客户端下载对应插件；其它可选插件可在 ABWeb 中显式安装。旧 `.mab` 配置首次运行时迁入 `.agent-bridge`，冲突文件保存在 `migration-conflicts/legacy-mab`。

# ABA 一条命令安装与升级方案

## 结论

可以实现，而且“下载一个 CLI，然后让 ABA 编排安装”已经有可用入口。`aba update` 也已经存在，但它目前主要负责升级当前 CLI 所属目录中的后台包，并重启、做健康检查及失败回滚；它不是“升级整套 Agent Bridge”的入口。

建议保留 npm 作为分发和下载入口，在 ABA 内补齐统一的组件编排。首次安装继续复用 `aba install`；日常升级扩展现有 `aba update`，使其在不重建身份、不更改关联的情况下升级整套受管组件。不要把有副作用的完整安装塞进 npm `postinstall`：npm 安装生命周期中隐式停后台、注册任务、改插件或重启客户端，会让普通包管理动作变成不透明的系统操作，也会令审批和失败恢复更难理解。

## 现在已经具备什么

| 能力 | 现状 | 代码位置 |
| --- | --- | --- |
| 从 npm 临时取得最新 ABA 并执行安装器 | 已有；当前 Skill 使用 `npm exec ... aba install`，不需要先全局安装包 | `skills/agent-bridge-install/SKILL.md`、`installer/node/npm-install.ts` |
| 后台下载、载荷切换、启动健康检查和后台回滚 | 已有；拒绝后台降级，并区分 MSI 管理的目录 | `installer/node/npm-install.ts`、`installer/node/windows.ts` |
| 安装默认插件及检测到的桌面 Agent 插件 | 安装流程已有；桌面客户端逐项检测/下载并记录失败；默认插件尚未就绪会让后台安装校验失败并触发后台回滚，错误处理还没有统一成逐组件策略。安装阶段会处理身份和关联 | `installer/node/plugin-packages.ts`、`installer/node/automatic.ts`、`installer/node/npm-install.ts` |
| `aba update` 升级后台 | 已有；按 npm `latest` 检查主包、暂存下载、替换后台、重启并检查健康状态，失败时恢复旧后台 | `src-ts/cli.ts`、`src-ts/core-updater.ts` |
| 后台自动检查插件升级 | 已有；后台维护按信任及 `auto-install`、`download-only`、`manual` 策略处理 | `src-ts/cli.ts`、`src-ts/plugin-manager.ts` |
| 桌面 EXE 及 .NET 运行时下载 | MSI 在线引导已有桌面包校验、运行时探测/单独下载；桌面自身有 `latest` 包升级逻辑 | `installer/online-bootstrap.ps1`、`desktop/AgentBridge.Desktop/DesktopUpdates.cs` |

因此，当前最接近用户所说“一条命令完成安装”的是已存在的：

```text
npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba install
```

它会启动安装器流程，不只是把 npm 包放进缓存。现有文本安装 Skill 已采用此入口；它与实际安装结果的历史记录保存在 `docs/validation/`，每份记录均应按其中标注的主机、执行者和最终退出码判断，不能把一次后台健康或单项补验说成整套安装通过。

## `npm install -g` 与完整安装的区别

```text
npm install -g agent-bridge-aun@latest
```

这条命令安装全局 npm 包、生产依赖和 `aba` 命令入口。主包没有 `postinstall` 安装器生命周期，所以它不会因此自动安装独立插件、登记后台启动任务、创建或关联 AID，也不会安装桌面 EXE。AUN、ABWeb、manager 和各桌面插件是独立 npm 包，不能仅凭主包安装推定它们已经装好。

技术上可以在 `postinstall` 里自动做完整安装，但不推荐：全局 npm install/uninstall 会隐式触发后台停启、身份操作、Windows 任务、安全中心审批和客户端操作；脚本生命周期失败还会与 npm 包安装成败混在一起。更可解释的安全边界是让 `aba install` / `aba update` 作为明确的动作入口。

## 推荐使用方式

### 首次安装或修复安装

继续用上面的单条 `npm exec ... aba install`。它把获取最新版 CLI 与执行安装放在同一条命令中，不要求另外建立项目目录或脚本文件。Node.js 22.16+ 与 npm 是前置条件；Windows 交互任务仍是当前安装跨客户端重启继续运行的机制。

若希望全局保留 `aba` 命令，可以先运行 `npm install -g agent-bridge-aun@latest`，随后显式运行 `aba install`；这仍是两步。把二者串在一个 shell 命令里虽可少一次复制，但本质上仍是先安装 CLI、再运行安装器，并不增加统一安全能力。现有 `npm exec ... aba install` 已把取 CLI 与调用安装器合并成一条可直接复制的命令，因此不需要为“一条命令”改成全局安装。

### 日常统一升级（目标行为，尚未实现）

```text
aba update
```

保留原命令名，但将它扩展为完整受管更新。当前实现不具备以下完整语义，不能把现有 `aba update` 误当作已经完成：它从当前运行 CLI 的包路径更新后台；若从 `npm exec` 临时缓存调用，可能选中缓存目录，而不是已登记的实际后台安装根。因此扩展时必须先定位并核验正式安装，再决定更新目标，不能照搬当前 CLI 目录作为目标。

## 目标升级流程

1. **发现目标及前置检查**：读取本工程 `paths.json`、安装来源清单和后台地址；确认 Node/npm 版本、Windows 架构、正式后台 PID/路径、维护锁及 MSI 所有权。无法唯一确定目标时停止，不猜目录、不动数据。
2. **解析更新清单**：对后台和受管插件查询 npm `latest`；桌面 EXE 查询 `agent-bridge-desktop-win32-x64@latest`。保留 semver 防降级、来源核验、包名/插件 ID 一致性及信任策略。不得从未核验的插件 ID 猜 npm 包。
3. **先下载和校验，再改现场**：使用独立暂存目录执行 npm 下载，禁用包脚本；核对 registry 来源、版本、包清单、依赖/引擎约束和可用完整性摘要。桌面包按 npm `dist.integrity` 校验。所有可下载项先准备好，下载或校验失败时不停止当前后台。
4. **按组件安全切换**：在同一维护锁内处理后台与组件，避免 `aba update`、后台启动自动升级、插件自动升级和另一安装任务同时写同一目录。后台使用现有暂存/健康检查/旧载荷回滚；插件逐项更新，失败保留旧插件并继续其它项。必要时先完成后台健康检查，再按插件兼容约束升级。
5. **桌面及运行时**：桌面包只用 `latest`；检查 EXE 文件清单和完整性后更新。优先复用机器已有且兼容的 .NET 10 runtime；找不到时从官方发布清单获取 Windows x64 runtime，校验 SHA-512 后放入安装器管理的独立目录。若 MSI 拥有安装目录，则沿用 MSI/在线引导边界，不能由 npm CLI 覆盖 Windows Installer 管理的文件。
6. **健康核验和结果报告**：检查后台 `/api/health`、插件状态、桌面包版本及托盘恢复状态。记录各组件的当前/目标版本、成功/失败/跳过原因与日志路径；单项失败可只重试该项或跳过。退出码约定沿用安装器：`0` 全部成功，`2` 部分失败，`1` 全局无法继续。不得把部分成功显示为全部成功。

单命令只是统一入口，不会绕过 DSH/WorkBuddy 的命令安全策略、Windows UAC 或本机对 `schtasks.exe` 等程序的允许规则。应减少不必要的重复任务注册和提权请求，但不能承诺“允许完全访问”自动等于放行某个被拦截程序，也不能把每次授权合并成一次万能授权。

日常 `aba update` 不做首次安装的身份创建步骤：不新建 AID、不改 Owner、不改绑定、不发送聊天测试消息，也不因升级而主动重启办公客户端。只有运行时自身需要替换且现有桌面更新流程要求退出时，先显示目标与影响，再按已经授权的维护机制处理；不扩大到其它客户端进程。

## 必须补齐的功能

1. **正式安装发现和目标路由**：区分全局 npm 包、`npm exec` 缓存、脚本安装目录、MSI 在线安装和旧 MSI；把更新请求转到唯一、受管的实际安装根。旧 MSI 不支持在线载荷时明确要求相应 MSI 升级，不用 CLI 覆盖其文件。
2. **统一更新计划器**：整合后台、AUN/ABWeb/manager、已安装和受信任插件、桌面 EXE。只列实际存在/应受管的组件；尊重第三方插件的信任和自动更新策略，报告被策略留给手动更新的组件。
3. **跨组件互斥与事务边界**：协调启动期后台升级、周期插件升级、桌面更新及安装器任务；先暂存校验，逐组件提交。后台失败可回滚后台；插件失败保持旧版本；不能假装跨多个独立 npm 包有一个文件系统级全局原子回滚。
4. **可恢复的逐项报告**：持久记录请求版本、下载/校验/切换/健康检查阶段及结果；任务级失败不锁死逐项操作。提供 `aba update --retry <组件>` 与 `aba update --skip <组件>`（参数名待实现时定稿），重复执行不重新创建 AID 或重复发送关联消息。
5. **桌面 runtime 对接**：把 MSI 已有的 .NET 10 探测/独立下载/校验能力接到 npm 安装维护入口，复用现有实现或抽取共享 Node 逻辑；不把 .NET 塞进每份桌面 EXE 包，也不把 PowerShell 当作 Node Skill 外部前置。
6. **结果接口与兼容性**：`aba update --json` 输出机器可读的组件报告；已有 `aba update` 不带新参数仍然工作。旧版本的 CLI/启动任务、未联网、registry 返回异常、维护中断、回滚失败、桌面 EXE 被占用、系统 .NET 高于最低版本等都要有明确行为。

## 验收标准

- 一条文本命令能在 Node/npm 已安装的 Windows x64 主机安装/修复后台、所需默认插件及检测到的受管插件；不需要另存脚本文件。
- 对已安装主机运行统一更新只升级受管组件，保留配置、会话、AID、Owner 与绑定；不会再次执行身份初始化。
- 更新目标必须是 `paths.json` 核验过的真实安装，不会把 npm exec 临时目录当正式 daemon 安装根。
- 每个 npm 包先暂存、校验后切换；失败按组件恢复/保留旧版本并继续其它可安全继续项；健康检查失败可回滚后台且明确报告。
- `aba update` 与后台自动更新、桌面更新、Windows 安装任务并发时不会交叉覆盖；MSI 管理边界不会被绕过。
- 兼容的 `.NET 10` runtime 已有时复用；未找到时可联网单独下载并验证，不因机器装有更高的 .NET 10 补丁版本就误判缺失。
- 真实验收覆盖首次安装、已存在旧安装的升级、一个插件故障后其它项继续、单项重试/跳过、后台回滚和桌面托盘恢复。至少先在 `.246` 做隔离真实闭环，再按发布门槛发布或升级其它机器。

## 方案选择

- **推荐：显式 `aba install` / `aba update` 编排。** 保留 npm 作为下载分发层，职责可见，现有安装链和后台回滚可复用；需要补目标发现、全组件计划、桌面 runtime 接入及逐项报告。
- **npm `postinstall` 自动做完整安装。** shell 命令最短，但把提权、计划任务、重启和身份操作藏在包生命周期中，失败表现难区分，用户也难对副作用做明确授权；不推荐。
- **每个包各自升级。** 改动分散且容易出现后台、插件、桌面版本不同步；不符合“一条命令完整处理”的目标；不推荐。

## 范围与不包含项

第一期限定 Windows x64、有 Node.js 22.16+ 和 npm、通过 npm 官方 registry 安装的后台与本工程受管 npm 包。保留现有 MSI 管理界限；本方案不重做 MSI、不改桌面 Agent 自身安装渠道、不自动更新任意第三方未受信任插件，也不要求额外生成 Skill 脚本文件。桌面 Agent 客户端的升级仍由其自身维护。

## 相关现有入口

- `src-ts/cli.ts`：`aba update` 命令分发与当前核心升级调用。
- `src-ts/core-updater.ts`：后台包下载、替换、健康检查和回滚。
- `installer/node/npm-install.ts`：`aba install` 的后台准备、默认插件恢复和安装期插件更新。
- `installer/node/automatic.ts`：检测桌面 Agent、保存身份进度和逐项关联。
- `src-ts/plugin-manager.ts`：插件下载校验、更新策略和包升级。
- `installer/node/desktop-recovery.ts`：后台登录维护任务中的桌面托盘恢复。
- `installer/online-bootstrap.ps1`、`desktop/AgentBridge.Desktop/DesktopUpdates.cs`：现有 MSI 在线桌面包与 .NET runtime 处理参考。
- `package.json`：Node.js `>=22.16.0`、`aba` bin 入口；当前没有 npm 安装生命周期脚本。

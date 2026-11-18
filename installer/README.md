# Windows 自动配置安装器

目标平台：Windows 10/11 x64。

## 构建

EXE 使用 Windows 自带的 .NET Framework C# 编译器，无需 WiX。先运行 `npm run build:packages`，用 `npm pack --pack-destination $env:TMPDIR` 生成候选包，再执行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-installer-exe.ps1 -PackagePath <候选包路径> -SourceCommit <40位源码提交>`。构建必须设置本次 `TMPDIR`，默认产物为 `dist/installer/mu-agent-daemon-<版本>-安装维护.exe`。EXE 内嵌维护菜单、安装向导、自动配置脚本、卸载程序、候选 npm 包和版本/源码/SHA-256 清单，安装时验证完整性与实际安装版本；依赖与缺失的 Node.js 仍需联网下载。可用 `--extract-only <目录>` 解包核对，不执行安装。

在 Windows 安装 WiX Toolset 5+ CLI，并确保 `wix.exe` 位于 PATH。需要 .NET 6 或更高运行时。

在仓库根目录运行 `npm run build:installer`，输出为 `dist/installer/mu-agent-daemon.msi`。MSI 版本号比核心 npm 包的补丁版本高 1，以允许同一核心版本的安装器修订版覆盖升级。

## 使用

双击 Windows EXE 后可选择“安装 / 修复重装”“修改配置”或“卸载”。修改配置会打开本机 ABWeb 管理页；修复重装会复用已有后台和自动关联进度。成功安装后 EXE 会在 Windows“已安装的应用”登记修改、修复和卸载入口，并在 `%LOCALAPPDATA%\Programs\mu-agent-daemon` 保存维护程序。

卸载默认移除 Bridge 后台、项目插件包、插件缓存、启动任务和命令入口，同时保留用户配置、会话数据及 AID 私钥。勾选“同时清除 Bridge 个人数据”后，还会清除 Bridge 配置、插件数据、日志、会话、`.mab` 凭据，以及 AUN 插件记录由本工程创建的 AID 本地密钥；网络上的 AID 注册不会删除，共享密钥库中未由本工程记录创建的身份不受影响。卸载不移除 WorkBuddy、千问办公等桌面客户端，也不会删除系统或用户已有的 Node.js。

双击 MSI 安装，安装完成后启动中文图形配置向导；整个配置过程不需要在命令行窗口输入内容。未卸载时再次双击同一个 MSI 或覆盖升级也会启动向导，无需先卸载。也可以在开始菜单点击“mu-agent-daemon 配置向导”重新配置。卸载和静默安装时不启动向导。

关闭主向导窗口会立即停止本次安装，并强制结束正在运行的 npm 安装进程树；已保存的关联和用户数据保留。再次打开时，会先结束同一用户、同一路径的旧向导及其安装子进程，再重新安装。旧 mab 后台仍在安装前停止并强制结束；不会按进程名批量关闭其它 PowerShell 或 Node.js 程序。

MSI 只包含安装和配置向导，不内嵌 npm 包。每次运行向导都会联网下载最新发布的合并包 `mu-agent-daemon@latest`，优先使用最新版本；若 npm 同步延迟返回低于 `1.0.97` 的旧包，会自动补装最低修复版并复核结果。日志记录实际核心和插件版本。Node.js 仅在缺失或版本过低时下载，最低要求为 22.16.0；npm 安装启用 `--engine-strict`，最新包的依赖声明不兼容时中止安装。

向导只要求填写你的 Owner AID。它自动生成 Bridge 身份并提交归属申请，持续等待远端验签后的新鲜 Owner 共识；批准前不扫描或创建办公 AI 身份。已有唯一 Bridge 时复用它；存在多个 Bridge 或 Owner 不一致时停止并说明原因。

Bridge 获批后关联桌面 Agent 管理员，自动检测已有适配器支持的 WorkBuddy、千问办公、豆包、DSH、DSH Chrome、ChatGPT、ZCode 和 Hermes。尚未关联的客户端使用独立新 AID，以 Bridge 为 Owner；WorkBuddy 使用 `wb` 加 5 位随机数字，千问办公使用 `qw` 加 5 位随机数字，其它客户端沿用各自前缀。复用现有 SDK 归属机制，由 Bridge 自动批准，核验后自动关联，不再显示手工 AID 表格。检测到客户端已有用户 AID 关联时保留并跳过，不创建新身份、不改绑。未安装客户端不创建身份。客户端尚未就绪时记录原因并继续其它项。

完成条件是所有检测到的客户端均完成 Owner 共识和关联回读，或其已有用户关联已保留；成功后自动退出，并在结果中分别显示新关联与保留数量。安装流程不发送模型验证任务。WorkBuddy 需要关闭旧进程并切换 CDP 时仍保留保存工作确认；已就绪的 CDP 客户端直接复用。

进度保存在后台 state 的 `installer-onboarding.json`。在发出创建请求前保存 AID，关闭等待窗口、网络失败或客户端失败后重开向导，均继续原身份，不重复注册。中断后缺少申请事件的下级身份通过既有同 Owner 修复命令恢复。Owner 变化或验签失败不会当作批准。日志保存在 `%LOCALAPPDATA%\mu-agent-bridge\setup.log`。

升级说明：新版只自动连接明确绑定的 AID，不会删除或改写已有显式绑定。若旧配置残留了 `<aid> → qwenwork`，而本机未安装千问办公，升级后仍会提示绑定目标未就绪。请在 ABWeb 的 AUN 身份页解除该 AID 的关联，或运行 `mab aun unbind <aid>`；这只解除指定 AID，不影响其它身份。目标插件不存在时跳过连接并记日志；插件存在但未就绪时保留绑定并记日志。

解绑时若该 AID 还有消息任务执行，会提示等待任务完成后重试，保证最终回复能够回传。绑定已成功解除后，关闭网络连接失败只记警告，不会将解绑误报为失败。

卸载或升级替换旧版时会先按逆序请求本机 mab 停止所有插件，结束 mab 计划任务和后台进程；随后只移除 MSI 安装的启动器和快捷方式。npm 全局包、便携 Node.js、AID、EvolCore 数据和用户配置会保留。

安装步骤日志保存在 `%LOCALAPPDATA%\mu-agent-bridge\setup.log`，失败后可查看具体步骤、错误位置和服务端错误详情。

## 验证记录

2026-10-22 在 `molian@192.168.31.246` 复现了启动前插件更新阻塞的问题：ChatGPT CDP 连接超时并回滚后，后台第 68 秒才开放 API，超过旧向导的 60 秒上限。调整启动顺序后，从 npm 下载正式合并包 `mu-agent-bridge@1.0.40`，执行向导中的后台启动检查，约 2.75 秒内 API 可用且 AUN 就绪；继续观察 83 秒，API 和 AUN 仍保持可用。AID 流程修复后的 MSI `1.0.41` 已在 `molian@192.168.31.192` 构建，并上传至 `C:\Users\molian\Desktop\mu-agent-bridge.msi`，SHA-256 为 `2857080C8C75D7375BF63BFBC2480719BA4D2FE37ED82AFA11E0DC8166BFEF85`。此次只验证后台启动和 MSI 内容，没有执行 AID 创建、绑定或消息发送。

在已安装 WiX 的 Windows 测试机的交互桌面中运行 `powershell -NoProfile -ExecutionPolicy Bypass -File tests/windows-msi.test.ps1`，使用独立产品标识和仅记录启动次数的向导验证首次安装、重复运行、修复、升级、卸载及静默安装。SSH 的会话 0 会使 MSI 自动转为静默模式，无法验证界面启动向导。测试不运行真实 npm 安装或 AID 配置，MSI 详细日志保留在脚本输出的临时目录。

已在 `molian@192.168.31.192` 上使用 WiX 5.0.2 编译 MSI；静默安装和卸载退出码均为 0，启动器随安装/卸载创建和删除，`.evolcore/AIDs` 保留。

2026-10-23 在 `.246` 检查到千问办公安装于 `%LOCALAPPDATA%\Programs\QwenWorkCN\1.3.2-26101704\QwenWorkCN.exe`，旧版向导未搜索版本子目录。修复后在 `.246` 直接验证客户端路径发现和安装检测均成功；未启动客户端或修改 AID。Windows 回归测试覆盖四类客户端的版本目录，以及旧配置路径更新到较新文件。下载入口窗口改为置顶并在显示时激活。安装器 `1.0.42` 已上传至 `C:\Users\molian\Desktop\mu-agent-bridge.msi`，SHA-256 为 `528855703BA20660D5D8EC4D00F863B86452B4A59A54176E8026FAFC7D309C7B`。

该机 Node.js 为 22.16.0，npm 为 10.9.2。WorkBuddy 的 CDP 健康检查为 ready，但发送验证消息返回“WorkBuddy 发送按钮不可用”，消息验证尚未通过。Node.js 缺失的全新 Windows 环境和交互安装界面尚未实测。

2026-10-23 安装器 `1.0.43` 在 `.192` 使用 WiX 7 构建，Windows PowerShell 5.1 检测回归通过：覆盖四类客户端的数字版本和构建号比较（高版本文件时间更旧）、任意目录名称、旧配置更新及旧文件已删除后的重新检测。在 `.246` 无配置路径和已有配置路径两种情况下均识别到千问办公；未运行完整向导。MSI 解包后的脚本与工作区脚本 SHA-256 一致，单个安装包已上传至 `C:\Users\molian\Desktop\mu-agent-bridge-1.0.43.msi`，SHA-256 为 `2827D090BEE72FE8D296032C61A684F6343821A28DD852FC81BAE13562BFBFF6`。本轮 MSI 生命周期测试经 SSH 执行，日志显示 `UILevel=2`，首次安装的向导启动断言失败；交互桌面中的重复安装、升级和向导启动尚未复测。

2026-10-23 在 `.246` 确认关联成功后的验证失败源于请求没有携带会话标识，WorkBuddy 已恢复活动逻辑会话而拒绝匿名请求。向导改为每次生成独立会话标识，并支持连续配置不同 App、排除本次已关联 AID、失败后继续其它 App。Windows PowerShell 5.1 回归覆盖两项成功、首项验证失败仍继续第二项、重复运行会话标识不复用和排除 AID 后的新建与加载。在 `.246` 通过现有后台连续发送两次独立会话验证消息，均收到“安装验证成功”；第二次直接执行新版向导的验证代码。未重新创建或更改 AID 绑定，未代运行完整安装向导。相关 Node.js 测试 80 项通过、1 项因 Linux 平台跳过（对应 PowerShell 回归已在 Windows 单独通过）。安装器 `1.0.44` 在 `.192` 构建、解包确认脚本一致后，上传至 `C:\Users\molian\Desktop\mu-agent-bridge-1.0.44.msi`，SHA-256 为 `1A01693A25D9B085B4D1101921261B08EEB2C11E909F0D4A35580BC33FB74867`，桌面旧版已移除。完整多 App 交互安装与升级界面尚未复测。

关联时优先使用 EvolCore 的官方命令。`ec` 不存在或命令失败时，仅将本次选择的 AID 配置以临时文件加重命名的方式更新为 `enabled=false`、`active_baseagent=ecagent` 和相应的本地路由，保留其它字段。EvolCore 未运行时，下次启动直接使用新配置；仍有运行实例时必须重载成功，否则关联报告失败，避免原 Agent 继续回复。

## 真机关联回归脚本

`tests/windows-aid-takeover-live.test.ps1 -Aid 209530905.agentid.cn` 在真实后台调用与安装器相同的关联接口，要求测试前该 AID 为 `enabled=true`、`active_baseagent=claude`，且 WorkBuddy 已就绪。脚本先备份 EvolCore 所选配置和 AUN 配置，再检查关联是否停用 Claude、设置正确 ecagent 路由，以及其它 AID 配置哈希是否不变；最后恢复备份、重载并核对哈希。脚本不创建 AID、不向 peer 发消息，需明确选择测试身份后运行。

包更名后保留原用户目录与任务名；向导切换前将旧包和命令入口移动到同目录 `.migration-*` 备份，新后台与启动任务确认前失败会恢复，成功后备份保留供人工回滚。

# Windows MSI 安装与维护

当前 MSI 只包含在线下载引导脚本和无控制台宿主，不内嵌桌面 EXE、Node.js、后台、插件、手机共享或维护模块。安装时用 Windows 自带 PowerShell 优先复用已有的 x64 Node.js 22.16.0 或更高版本及 npm（含当前安装目录内的版本），仅缺少时下载并校验官方 Node.js 22 系列最新运行时，再通过 npm 下载 `agent-bridge-desktop-win32-x64@latest`。桌面包的 `payload/` 提供桌面界面，`setup.zip` 提供首次安装配套。全部就绪后继续原来的 Avalonia 安装向导；目录选择、快捷方式、扫描 Agent、创建 AID 与勾选关联的交互保持不变。

在线 MSI 从 npm `stable` 下载精简桌面，复用现有 .NET 10；缺少时单独下载并校验到安装根目录的 `dotnet-runtime/`，不把运行时放入桌面 EXE 载荷，不修改用户全局环境变量。旧 1.0.156/158 更新器仍查询 `latest`，因此 1.0.170 兼容过渡包临时携带完整运行时与四个旧版必需根文件；过渡版升级到 `stable` 前保留该运行时。精简版 1.0.171 不带 .NET，不能覆盖 `latest`。

客户机不需要预装 Node.js、npm、.NET 或 TypeScript；支持 Windows 10/11 x64，需要系统 Windows PowerShell 及联网访问 nodejs.org、npm、微软 .NET 官方下载源与 AUN 服务。下载过程在初始化之前，直接在 MSI“正在执行操作”窗口显示当前文件名、总大小、已下载大小、速度和百分比，绿色进度条按当前文件的实际下载比例推进，切换文件时重新计数，约每秒更新；历史记录写入维护日志，独立运行下载脚本时仍提供可复制日志窗口。服务器未返回长度时显示“总大小未知”，不伪造百分比，不弹终端窗口。MSI 版本只表示下载引导版本，实际桌面、后台与插件以安装时的正式 npm 版本为准。下载失败停止安装，不使用内嵌旧包替代。

`WindowsHost.cpp` 只封装 Node.js 未直接提供的 Windows 用户 SID、进程核验、注册表、系统打开和 UAC 接口。辅助程序静态链接，不需要额外安装 .NET 或 C++ 运行库。`uninstall.ps1` 随下载的桌面配套和安装技能提供独立卸载入口；MSI 的维护动作使用 Node.js。其它旧 PowerShell 安装文件供既有安装器兼容和回归参考。

## 独立安装与卸载脚本

`npm run build:packages` 生成 `dist/agent-bridge-install/`，包含 `install.cjs`、`uninstall.cjs`、`plugins.cjs` 及完整辅助文件。可将整个目录单独交付，不包含后台或插件副本。用户已有 Node.js/npm 时执行 `node install.cjs` 完成后台、三个默认插件和桌面接入，执行 `node uninstall.cjs` 卸载并保留配置和身份；先加 `--preview` 可预检。

只维护默认插件时，后台运行后执行 `node plugins.cjs install` 或 `node plugins.cjs uninstall`，支持 `--preview`。详细行为见[安装升级迁移卸载说明](../docs/安装升级迁移卸载.md)。

## 构建

npm 总包随包提供 `dist/skills/agent-bridge-install` 和 `dist/skills/agent-bridge-migrate`，用户可直接按主包 README 运行，不必单独安装 Skill。`npm run build:packages` 复用这里的 TypeScript 安装器，并校验 `native/windows-host.exe` 与 `WindowsHost.cpp` 的源码、二进制哈希。辅助程序源码变更后，用下方构建命令重新生成 `installer/native/windows-host.exe` 及其 `.json`，一并提交；不得只更改校验值。

Linux 开发机准备 MinGW-w64 后，在会话 `TMPDIR` 编译辅助程序：

```sh
node scripts/build-installer-native.mjs "$TMPDIR/windows-host.exe"
node scripts/build-msi-progress.mjs "$TMPDIR/msi-progress.dll"
```

Windows 构建机安装 Node.js、项目开发依赖和 WiX 6 或 7，并设置本次构建的 `TMPDIR`。将辅助程序、MSI 进度 DLL 及各自 `.json` 校验清单放在同一目录并复制到构建机，再运行：

```text
node scripts/build-installer.mjs --source-commit <40位安装器源码提交> --installer-version <独立MSI版本> --native-helper <windows-host.exe> --output <新版.msi>
```

构建不再接收 `--node-archive`、`--desktop` 或 `--desktop-portable` 内嵌载荷。构建器核验下载宿主源码及二进制哈希，只将引导脚本写入文件表。安装阶段从 Node.js 官方校验清单解析版本并校验 SHA-256；下载器先解析 npm latest 元数据，实时下载桌面归档并核验 registry 的 SHA-512 完整性摘要，再交给 npm 离线安装，随后逐文件核对桌面与配套清单。下载与验证在暂存目录完成后才切换程序文件，切换失败恢复原文件，后续 MSI 事务失败也恢复切换前的配套，安装提交后才清理备份；数据目录、身份和授权不参与切换。同名安装包已存在时停止，不覆盖已交付版本。

Windows 上运行 `powershell -NoProfile -ExecutionPolicy Bypass -File tests/windows-msi-progress.test.ps1 -Msi <新版.msi>`，通过只打开安装会话、不执行安装来验证 MSI 下载状态转发、中文、子进程失败与取消。下载器回归使用 `tests/windows-online-bootstrap.test.ps1`。

桌面 npm 发布前仍构建完整便携配套，再执行 `node scripts/build-desktop-npm.mjs <桌面目录> <空输出目录> <完整便携目录>`。发布包包含原有 `payload/` 和新的 `setup.zip`，配套归档不重复包含桌面或 Node 运行时。两部分必须来自同一源码提交，包含完整手机共享组件；缺少 `setup.zip` 的历史桌面包不能用于此新版在线 MSI 的首次安装。在线程序文件由安装器登记并在原卸载流程完成后清理。

### WorkBuddy 在线安装 Skill（推荐）

将完整的 `agent-bridge-install` 技能目录交给 WorkBuddy，加载其中的 `SKILL.md` 后执行 `scripts/install.cjs`。后台、插件及生产依赖直接从 npm 下载；技能 ZIP 只带安装工具，不带 Node.js、npm、旧后台或插件副本。客户机需要已有 Node.js 22.16 或更高版本及 npm，WorkBuddy 自带环境满足时可直接复用。

开发机运行 `npm run build` 后，使用源码匹配的 Windows 辅助程序生成交付物：

```text
node scripts/build-workbuddy-install-skill.mjs <windows-host.exe> <全新输出目录> <40位源码提交> <安装工具版本>
```

输出目录包含完整技能目录和 `agent-bridge-install.zip`。直接给 WorkBuddy 的指令见 [普通文本说明](WorkBuddy自动安装说明.txt)。技能先预检环境、管理员和归属，下载并核验后台后才切换安装；健康失败回滚原载荷，下载失败不停止原后台。配置、会话、AID 和已有关联保留，审批与办公 AI 自动关联继续复用原安装器。

使用 `--aid <管理员AID>` 指定管理员；全新安装省略时自动生成。全新安装省略 `--owner` 时以自身为 Owner，已有安装沿用原归属。`--create workbuddy=<新建AID>`、`--bind qwenwork=<已有本地AID>`、`--skip doubao` 分别指定桌面身份处理方式。默认启用自启动；关闭时加 `--no-autostart`。安装默认允许重启需要建立调试连接的办公客户端；不需要时加 `--no-desktop-restart`。调用方可以是 DSH、WorkBuddy、其它桌面 Agent 或 SSH。

新生成的管理员 AID 为 `bridge-xxxxxx.agentid.cn`，后缀为六位随机小写字母或数字。只有注册服务明确拒绝名称已被占用时，安装器才更换自动生成的名称，最多重试五次，并在 `maintenance.log` 记录原名称、新名称与次数。手填名称、旧安装进度和现有身份保持原值；网络失败或创建结果不明时停止。自身 Owner 随新名称更新，外部 Owner 不变。

Skill 需在安装流程改变时重新构建，后台及插件发布新版本不需要重新打包 Skill。身份注册和外部 Owner 审批仍需联网；npm 下载失败时停止并保留日志。退出码 `0` 为完成、`2` 为部分关联未完成、`1` 为中断。

### 旧版兼容：WorkBuddy 对话离线安装脚本

以下方式仅供已有离线载荷兼容，不能从新版在线 MSI 提取后台。它生成可由 WorkBuddy 的 Node.js 直接运行的 `.mjs` 和配套 `.zip`，不会生成 EXE 或 MSI，也不会调用 `msiexec`。脚本校验完整载荷和 Owner 进度后，停止 Bridge、复制后台运行文件，再运行 TypeScript 自动配置流程；状态目录、AID、关联、日志和原 MSI 维护入口保留。脚本与载荷必须放在同一目录。

在 Linux 构建环境可直接从已验收 MSI 提取并生成脚本：

```text
node scripts/build-workbuddy-install-script.mjs --msi <现有版本-Bridge安装维护.msi> --source-commit <本次脚本源码提交> --installer-version <脚本版本> --output-dir <输出目录>
```

构建前运行 `npm run build`。该命令需要 `msiextract` 和 7-Zip；如载荷已提取，可改用 `--payload <载荷根目录>`。生成器校验辅助程序源码、后台包名和版本，换入本次编译的安装器并记录独立脚本版本。客户机需在 WorkBuddy 命令环境中提供 Node.js 22.16 或更高版本；无需 npm、TypeScript 或 7-Zip。脚本通过 Windows 自带的 `System.IO.Compression.ZipFile` 两参数接口解压载荷，以兼容 Windows PowerShell 5.1。

生成后先以 `--preview` 验证载荷和自检；它不停止后台或覆盖安装文件。正式执行时，将下面这段指令直接粘贴到 WorkBuddy 对话中并替换脚本路径与 Owner AID；WorkBuddy 应在本机终端运行该命令，实时显示最终 Bridge AID 和各办公 AI 的关联进度：

推荐使用上方在线安装 Skill；以下指令仅用于已准备配套载荷的离线安装。

```text
请在本机使用 Node.js 运行这个 Agent Bridge 安装脚本，Owner AID 是 <自己的Owner-AID>。运行命令：node "<桌面路径>\agent-bridge-install.mjs" --owner <自己的Owner-AID>。保留已有 AID 与办公 Agent 关联；默认允许重启需要开启调试连接的办公客户端。等待 Bridge 获得 Owner 批准后，继续自动查找并关联办公 AI。完成后汇报 Bridge AID、各办公 AI 结果和日志路径。
```

上述旧版离线脚本仍须显式提供 Owner AID，并在 Owner 端批准 Bridge；新版在线脚本采用上文的默认自身 Owner 流程。已有进度与关联保留，失败重试复用原 AID。默认允许重启需要建立调试连接的办公客户端，已就绪连接直接复用。其它客户端明确返回 CDP 失败时，只停止对应插件和已核验路径下的同用户进程，再启动一次；重启失败不循环尝试。`--no-desktop-restart` 禁止安装器主动重启，旧 `--allow-workbuddy-restart` 参数保持兼容。

脚本正式安装由一次性 Windows 任务独立执行；调用方办公客户端重启后仍继续安装。控制台会显示进度日志和结果文件路径，任务结束后自动移除，日志保留在 `%LOCALAPPDATA%\agent-bridge-aun\install-runs`。预检不会创建任务或重启客户端。

默认会登记 `aba` 登录启动任务，并迁移已核验的旧 `mab` 任务。若选择 `--no-autostart`，安装器会核验并移除本工程的 `aba` 与旧 `mab` 任务，随后立即启动后台；重启电脑后可执行 `aba start`，停止用 `aba stop`，重启后台用 `aba restart`。

退出代码 `0` 表示完成，`2` 表示后台安装完成但部分办公 AI 关联未完成，`1` 表示安装中断。AI 管家绑定留到以后在 ABWeb 完成。

脚本日志位于 `%LOCALAPPDATA%\agent-bridge-aun\workbuddy-install.log`，自动配置详情位于同目录 `maintenance.log`。

卸载时，在 Windows 构建机生成独立清理 EXE：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-workbuddy-uninstall-exe.ps1 -OutputPath <输出目录>\AgentBridge-Uninstall.exe
```

构建产物是可双击运行的 Windows 图形程序，内嵌本工程卸载脚本，由 Windows 自带的 PowerShell 执行，不需要安装目录保留 Node.js 或卸载入口。它会扫描 npm 全局目录、实际 npm 前缀、后台进程、启动任务、`.agent-bridge/paths.json`、旧 `.mab/paths.json`、本地载荷和状态目录中的插件。AUN 身份、后台状态、安装器配置和令牌统一放在 `%USERPROFILE%\.agent-bridge`；旧 `.mab` 文件首次运行时迁入此目录，冲突副本放入 `migration-conflicts/legacy-mab`。默认保留用户配置、会话和 AID 私钥，可勾选清除办公 Agent 关联及本工程用户数据和创建的 AID 私钥；清理时保留未记录创建的共享 AID。载荷清单与包名、版本核验通过后，扫描器删除已知程序文件并保留未知目录；新 MSI 自动委托 Windows Installer，旧 MSI 使用 Windows 原卸载入口。允许勾选删除同版本离线安装脚本和 ZIP。其它 npm 工具和办公应用保留。卸载日志位于 `%LOCALAPPDATA%\agent-bridge-uninstall.log`。

将生成的 `AgentBridge-Uninstall.exe` 放在桌面等方便找到的位置。需要同时删除安装脚本和载荷 ZIP 时，再把 `agent-bridge-install.mjs` 和 `agent-bridge-payload.zip` 放在 EXE 同一目录；仍兼容清理带版本号的旧文件名。用户双击 EXE，检查预览和清理选项，再点击“卸载并清理”并确认；程序不会卸载、退出或重启办公 AI 应用。命令行参数 `--verify-install` 仅输出扫描预览，不执行卸载。

图形卸载器和独立脚本使用同一套扫描与清理逻辑。安装技能提供 `node scripts/uninstall.cjs --preview` 只读预览，正式卸载运行 `node scripts/uninstall.cjs`。只有用户明确选择才添加 `--remove-data=1` 清除本工程数据与创建的本地密钥，或用 `--remove-bindings=1` 仅解除办公关联。MSI 也可执行 `%LOCALAPPDATA%\agent-bridge-aun\uninstall.ps1`，对应参数为 `-Preview`、`-RemoveUserData` 和 `-RemoveBindings`；无需再手工删除程序目录。

## 用户流程与诊断

MSI 使用三步配置：联网下载并启动后台、设置管理员 AID 与 Owner、为检测到的桌面 Agent 选择新建或绑定已有本地身份（也可暂不绑定）。全新管理员默认以自身为 Owner，选择外部 Owner 时等待本人协议批准；已保存身份和归属不可借续装修改。办公 AID 的 Owner 为管理员；所有自动新建 AID 统一为“名称-六位小写字母数字.agentid.cn”，例如 `workbuddy-a1b2c3.agentid.cn`、`qwenwork-d4e5f6.agentid.cn`、`bridge-g7h8j9.agentid.cn`，手机共享身份也使用相同规则。也可填写指定 AID。已有短名称、长名称及其关联保留，中断后使用原进度继续。完成页显示实际安装与关联结果，AI 管家可日后在 ABWeb 绑定。

桌面 Agent 绑定后，以管理员 AID 作为测试发送端，向该桌面身份发送一条带随机校验码的加密消息。只有目标在原请求、原话题下回复正确校验码才显示“消息测试通过”，并显示实际回复；仅投递成功不算通过。已有绑定首次补验，已通过且关联时间未变的项目续装不重发。等待两分钟未通过时保留绑定与请求号，重试只查询原请求；发送结果未知且未取得请求号时停止自动重发，须先核对日志。此测试会在桌面应用中产生一个测试会话。

从 Windows 开始菜单打开“agent-bridge-aun 安装维护”，或再次运行与本机已安装版本相同的 MSI，可修改配置、修复重装或卸载。运行更高版本的 MSI 会进入升级页。升级、修复和卸载在 Windows 检查文件占用前尝试停止后台，释放包内文件。若仍有程序占用，安装窗口会列出占用程序，提示保存工作并关闭后继续。入口损坏或缺失时仍允许 MSI 恢复文件。卸载默认保留个人数据，可分别选择清除办公 AID 关联及清除个人数据。其它办公客户端及共享 AID 保留。

向导逐项显示后台安装、Bridge 审批、客户端发现及各办公 Agent 的关联进度，并显示已处理数量和最终结果。单个办公 Agent 失败会继续其它项目，最终显示“安装完成，部分关联或消息测试未完成”，列出失败项与具体错误；可以直接完成，或点击“重试未完成项”。重试复用原 AID、保留成功关联，不重复安装或停止后台；Owner 共识异常仍中止自动配置。页面日志只显示本次执行，完整历史保留在维护日志中。

向导提供复制错误、下载诊断日志、打开日志目录。维护日志位于 `%LOCALAPPDATA%\agent-bridge-aun\maintenance.log`，单文件最多 2 MiB；后台输出位于 `.agent-bridge\state\logs\daemon-output.log`，当前文件与一份轮转合计最多 4 MiB。状态目录暂缓迁移时，后台输出仍在实际使用的旧状态目录下。MSI 开启详细日志，失败页显示实际日志路径并提供打开按钮。客户不能远程时，请发送这些日志定位，不凭 Windows Installer 的通用报错认定具体原因。

安装日志会逐条记录 Bridge AID、Owner AID、`operation_id`、提交时间、审批查询结果和最终共识。只有出现“Owner 请求已提交”并带有效 `operation_id` 才表示绑定请求已取得发送凭证；“Owner 请求发送结果未确认”表示脚本没有拿到可核对的发送结果，不能解释为 Owner 尚未回复。续装会记录原身份恢复和是否复用凭证，缺少凭证的单边归属会停止等待并提示先在 Owner 端核对，不会自动重发。

## 验证

```sh
npm test
```

Windows 真机设置 `MAB_INSTALLER_NATIVE_HELPER` 为辅助程序的绝对路径后，运行 `dist/tests-ts/installer-node-windows.test.js`。设置 `MAB_WIX_EXE` 为 WiX 程序路径后，运行 `dist/tests-ts/installer-node-msi.test.js`。后者使用独立产品标识，在空 PATH 下验证真实 MSI 安装、修复、升级与带清理选项的卸载，不卸载用户的正式安装。

本轮指定真机为 `.193`。验收须覆盖在线下载、管理员与桌面身份选择、续装、默认保留数据卸载、明确清除数据卸载以及 MSI 文件归属。`installer-uninstall-script.test.ts` 在 Windows PowerShell 中运行隔离目录验证；其它环境可通过 `MAB_INSTALLER_POWERSHELL` 指定可用 PowerShell，仅验证扫描与参数传递，不替代真机 MSI 验收。

MSI 在线安装器从 npm 安装 `agent-bridge-aun@latest`，拒绝携带插件副本的主包，再通过后台版本接口更新已安装插件至 registry 最新版本。插件包与主包分别发布；安装器不固定历史版本号，也不覆盖已下载的插件载荷。安装日志显示 npm 执行入口、实际下载命令（包含 `--prefix` 目录、包名、目标版本、registry 和安装选项），插件下载期间同步显示后台命令及 npm 错误；界面中的具体版本号表示本轮查询到的 `latest` 结果。

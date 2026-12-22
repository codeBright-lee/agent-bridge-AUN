import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("Windows 迁移回滚中途失败后可重试且原任务无需重注册", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-installer-rollback.test.ps1"]);
  assert.match(stdout, /回滚重试验证通过/);
});

test("Windows 关闭向导会结束安装子进程，清理残留后可再次启动", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-installer-exit.test.ps1"]);
  assert.match(stdout, /向导退出、安装子进程清理和重复启动验证通过/);
});

test("Windows 向导识别自定义安装目录并保存 DSH 真实路径", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-installer-detection.test.ps1"]);
  assert.match(stdout, /自定义安装目录检测验证通过/);
  assert.match(stdout, /DSH GUI 配置验证通过/);
});

test("Windows 安装向导隔离旧后台并固定 AUN 请求端口", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-installer.test.ps1"]);
  assert.match(stdout, /验证通过/);
});

test("Windows 安装器独立安装默认插件、桌面按需发现并提供 per-user 卸载", async () => {
  const [wxs, setup, launcher, build, uninstall, maintenance, qwenPlugin, workbuddyPlugin] = await Promise.all([
    readFile("installer/Product.wxs", "utf8"),
    readFile("installer/setup.ps1", "utf8"),
    readFile("installer/launch.vbs", "utf8"),
    readFile("scripts/build-installer.ps1", "utf8"),
    readFile("installer/uninstall.ps1", "utf8"),
    readFile("installer/launcher.ps1", "utf8"),
    readFile("plugins/qwenwork/plugin.json", "utf8"),
    readFile("plugins/workbuddy/plugin.json", "utf8"),
  ]);
  assert.match(wxs, /Scope="perUser"/);
  assert.match(wxs, /On="uninstall"/);
  assert.match(wxs, /LaunchWizard/);
  assert.match(wxs, /runtime\\node\.exe/);
  assert.doesNotMatch(wxs, /wscript\.exe|\.vbs/);
  for (const action of wxs.matchAll(/<CustomAction[^>]*powershell\.exe[^>]*\/>/g)) {
    if (action[0].includes('Property="DownloadDesktop"')) assert.match(wxs, /Id="DownloadDesktop"[^>]*DllEntry="RunWithProgress"/);
    else assert.match(action[0], /BinaryRef="WindowsHost"[^>]*run-hidden/);
    assert.match(action[0], /online-bootstrap\.ps1/);
  }
  assert.match(wxs, /<CustomAction Id="CleanupBridge"[^>]*Execute="deferred"[^>]*Return="check"/);
  assert.match(wxs, /<Custom Action="CleanupBridge" Before="RemoveFiles" Condition="REMOVE=&quot;ALL&quot; AND NOT UPGRADINGPRODUCTCODE"/);
  assert.match(wxs, /<ComponentGroupRef Id="NodePayload"/);
  assert.match(wxs, /Id="RemoveBindings" Type="CheckBox"[^>]*Property="BRIDGE_REMOVE_BINDINGS"/);
  assert.match(wxs, /Id="RemoveData" Type="CheckBox"[^>]*Property="BRIDGE_REMOVE_DATA"/);
  assert.match(wxs, /清除 AID 与办公 Agent 的关联/);
  assert.match(uninstall, /api\/plugins/);
  assert.match(uninstall, /Stop-Process/);
  assert.match(uninstall, /node_modules.*mu-agent-.*bridge.*daemon/);
  assert.match(uninstall, /RemoveUserData/);
  assert.match(uninstall, /created_aids/);
  assert.match(maintenance, /安装 \/ 修复重装/);
  assert.match(maintenance, /修改配置/);
  assert.match(maintenance, /同时清除 Bridge 个人数据/);
  assert.match(maintenance, /UninstallString/);
  assert.match(maintenance, /ModifyPath/);
  assert.match(launcher, /msi-maintenance\.ps1/);
  assert.match(launcher, /WindowStyle Hidden/);
  assert.match(build, /build-installer\.mjs/);
  assert.match(build, /NativeHelperPath/);
  assert.match(setup, /22\.16\.0/);
  assert.match(setup, /\$activeNodeVersion -lt \[version\]'22\.16\.0'/);
  assert.match(setup, /node-v\$version-win-x64\.zip/);
  assert.match(setup, /Environment\]::SetEnvironmentVariable\('Path', \$userPath, 'User'\)/);
  assert.match(setup, /Get-Command npm\.cmd/);
  assert.match(setup, /function Get-NpmGlobalDirectory/);
  assert.match(setup, /Get-NpmGlobalDirectory \$npmCommand\.Source 'prefix'/);
  assert.match(setup, /Get-NpmGlobalDirectory \$npmCommand\.Source 'root'/);
  assert.doesNotMatch(setup, /\(& \$npmCommand\.Source (?:prefix|root) --global \| Out-String\)/);
  assert.match(setup, /@\(\$nodeDirectory, \$npmDirectory, \$npmPrefix\)/);
  assert.match(setup, /agent-bridge-aun@\{1\} --engine-strict/);
  assert.match(setup, /--prefer-online/);
  assert.match(setup, /npm 安装遇到版本尚未同步或文件占用.*重试/);
  assert.doesNotMatch(setup, /agent-bridge-aun@\d+\.\d+\.\d+/);
  assert.match(await readFile("installer/automatic.ps1", "utf8"), /api\/agents\/availability/);
  assert.match(setup, /function Find-AgentExecutable/);
  assert.match(setup, /function Update-BridgeScheduledTask/);
  assert.match(setup, /dist\\skills\\agent-bridge-install\\scripts\\plugins\.cjs/);
  assert.match(setup, /\$pluginInstaller install 2>&1/);
  assert.match(setup, /默认插件安装失败/);
  assert.match(setup, /function Remove-OldBridgeInstallations/);
  assert.match(setup, /function Read-SetupJsonFile/);
  assert.match(setup, /ConvertFrom-Json -InputObject \$json/);
  assert.doesNotMatch(setup, /Get-Content[^\n]*ConvertFrom-Json/);
  assert.match(setup, /schtasks\.exe \/End \/TN \$entry\.Name/);
  assert.doesNotMatch(setup, /Disable-ScheduledTask -TaskName 'mab'/);
  assert.match(setup, /AgentBridgeUserRoot/);
  assert.match(setup, /\.agent-bridge/);
  assert.match(setup, /Move-LegacyMabConfig/);
  assert.match(setup, /清理旧 mab 目录/);
  assert.match(setup, /CheckedListBox/);
  assert.match(setup, /DataGridViewComboBoxColumn/);
  assert.match(setup, /\[void\]\$grid\.EndEdit\(\)/);
  assert.match(setup, /\$grid\.Rows\.Add\(\$true, \$aid, \$null\)/);
  assert.match(setup, /显示详细信息/);
  assert.match(setup, /WizardBusyTimer/);
  assert.match(setup, /timer\.Interval = 120/);
  assert.match(setup, /◴/);
  assert.match(setup, /function Wait-WizardTask/);
  assert.match(setup, /DownloadFileTaskAsync/);
  assert.match(setup, /while \(-not \$process\.HasExited\)/);
  assert.match(setup, /Application\]::DoEvents\(\)/);
  assert.match(setup, /环境与桥接服务/);
  assert.match(setup, /Get-ChildItem -LiteralPath \$root -Filter \$fileName -File -Recurse/);
  assert.match(setup, /api\/plugins\/\$agent\/config/);
  assert.doesNotMatch(setup, /TopMost = \$true/);
  assert.match(setup, /BringToFront\(\)/);
  assert.match(setup, /Invoke-AutomaticSetup \$port \$stateRoot/);
  for (const id of ["qwenwork", "doubao", "workbuddy", "dsh"]) assert.ok(setup.includes(id), "缺少 Agent " + id);
  assert.match(setup, /choices\[0\]\.message\.content/);
  assert.match(setup, /existingBinding/);
  assert.match(qwenPlugin, /https:\/\/qwenwork\.cn\/download/);
  assert.match(workbuddyPlugin, /"displayName": "WorkBuddy"/);
  assert.match(workbuddyPlugin, /https:\/\/www\.workbuddy\.ai\//);
});

test("ABWeb 管理页面只展示 aba 命令入口", async () => {
  const page = await readFile("src-ts/plugins/abweb/public/index.html", "utf8");
  assert.match(page, /ABA 管理/);
  assert.match(page, /运行 aba pair 获取/);
  assert.doesNotMatch(page, /mab/);
});

test("MSI 重复安装时打开向导，卸载和静默运行时跳过", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  const condition = wxs.match(/<Custom Action="LaunchWizard"[^>]*Condition="([^"]+)"/);
  assert.ok(condition, "缺少启动向导的执行条件");
  assert.equal(condition[1], "NOT REMOVE AND NOT UPGRADINGPRODUCTCODE AND BRIDGE_ACTION&lt;&gt;&quot;modify&quot;");
  assert.match(wxs, /<Custom Action="LaunchWizard" After="ExecuteAction"/);
  assert.match(wxs, /<Dialog Id="MaintenanceDlg"/);
  assert.match(wxs, /<Dialog Id="RemoveConfirmDlg"/);
  assert.match(wxs, /<Custom Action="LaunchConfiguration" After="LaunchWizard" Condition="BRIDGE_ACTION=&quot;modify&quot; AND NOT REMOVE"/);
});

test("MSI 仅提供在线下载引导并保留可选关联清理", async () => {
  const build = await readFile("scripts/build-installer.mjs", "utf8");
  const maintenance = await readFile("installer/node/entry.ts", "utf8");
  const uninstall = await readFile("installer/node/windows.ts", "utf8");
  assert.match(build, /sourceCommit: options\["source-commit"\]/);
  assert.match(build, /packaging: "msi-bootstrap"/);
  assert.doesNotMatch(build, /options\.package|--ignore-scripts/);
  assert.match(build, /Bridge安装维护\.msi/);
  assert.match(build, /online-bootstrap\.ps1/);
  assert.match(maintenance, /argv.includes\("--remove-bindings=1"\)/);
  assert.match(uninstall, /async uninstall\(removeData: boolean, removeBindings: boolean\)/);
  assert.match(uninstall, /api\/plugins\/aun\/unbind/);
  assert.match(uninstall, /officeIds.includes/);
});

test("Windows 卸载时先停止插件再结束 aba 后台", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-uninstall.test.ps1"]);
  assert.match(stdout, /卸载清理验证通过/);
});

test("Windows 卸载支持保留或清除 Bridge 个人数据", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-uninstall-options.test.ps1"]);
  assert.match(stdout, /卸载数据、关联保留与清除选项验证通过/);
});

test("Windows MSI 维护入口保留清理参数并等待真实进程退出", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-msi-entry.test.ps1"]);
  assert.match(stdout, /维护入口四组清理参数验证通过/);
  assert.match(stdout, /真实进程退出等待验证通过/);
  assert.match(stdout, /Windows PowerShell 真实 Node.js 文件清理验证通过/);
});

test("Windows 安装完成后可跳过管家绑定，或打开现有 ABWeb 流程", { skip: process.platform !== "win32" || process.env.MAB_INTERACTIVE_TESTS !== "1" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-installer-completion.test.ps1"]);
  assert.match(stdout, /管家绑定跳过、关闭和打开 ABWeb 验证通过/);
});

test("Windows 登记修改、修复、卸载及开始菜单入口", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-maintenance.test.ps1"]);
  assert.match(stdout, /安装维护入口验证通过/);
});

test("向导后台启动服务并提供缺失客户端的下载和重试入口", async () => {
  const setup = await readFile("installer/setup.ps1", "utf8");
  assert.doesNotMatch(setup, /& mab\.cmd start/);
  assert.match(setup, /Start-Process/);
  assert.match(setup, /AddSeconds\(180\)/);
  assert.match(setup, /System.Windows.Forms.LinkLabel/);
  assert.match(setup, /重新检测/);
  for (const domain of ["qwenwork.cn/download", "www.doubao.com", "www.workbuddy.ai", "download.deepseek.com/desktop/dsh-latest-windows-x64.exe"]) assert.ok(setup.includes(domain));
});

test("先等待 Bridge 审批，再自动扫描和关联办公 AI", async () => {
  const setup = await readFile("installer/setup.ps1", "utf8");
  const automatic = await readFile("installer/automatic.ps1", "utf8");
  const main = setup.slice(setup.indexOf('\ntry {\n    Initialize-WizardGui'));
  assert.match(main, /Invoke-AutomaticSetup/);
  assert.doesNotMatch(main, /Show-BindingPlan|Resolve-SetupAid|Invoke-GuiBindingPlan|Show-AgentDownloads/);
  const approve = automatic.indexOf('Wait-AutomaticOwner $state.bridgeAid $state.ownerAid $Port');
  const detect = automatic.indexOf('$agents = @(Get-AutomaticAgents $Port)');
  assert.ok(automatic.includes("if ($Id -ne 'workbuddy' -and $current.status -eq 'ready') {"));
  assert.ok(approve > 0 && detect > approve);
  assert.match(automatic, /'create', \$entry.aid, '--owner', \$state.bridgeAid/);
  assert.match(automatic, /\$clientBindings = @\(\$currentBindings\.bindings\.psobject\.Properties \| Where-Object \{ \[string\]\$_.Value -eq \$id \}\)/);
  assert.match(automatic, /function New-AutomaticAgentAid/);
  assert.match(automatic, /\$Id \+ '-' \+ \(-join \(1\.\.6/);
  assert.match(automatic, /AID_NAME_TAKEN/);
  assert.match(setup, /\$failure\.Data\['AunData'\] = \$result\.data/);
  assert.doesNotMatch(automatic, /'workbuddy' \{ 'wb' \}|\bqw\d{5}/);
  assert.match(automatic, /Wait-AutomaticOwner \$entry.aid \$state.bridgeAid/);
  assert.match(automatic, /Set-AutomaticBinding \$entry.aid \$id/);
  assert.match(automatic, /installer-onboarding.json/);
  assert.match(setup, /新 AID（示例：workbuddy11\.agentid\.cn）/);
  assert.match(setup, /Owner AID（示例：lihui7\.agentid\.cn）/);
  assert.match(setup, /\$InstalledIds -contains \$_.Id/);
  assert.match(setup, /尚未就绪/);
  assert.match(setup, /AID 关联状态回读不一致/);
  assert.match(setup, /setup\.log/);
  assert.match(setup, /Write-SetupLog/);
  assert.match(setup, /包括已有 CDP 进程/);
  assert.match(setup, /taskkill\.exe \/PID/);
  assert.match(setup, /function Stop-BridgeDaemons/);
  assert.match(setup, /api\/plugins\/aun\/commands/);
  const bindingFlow = setup.slice(setup.indexOf('function Invoke-GuiBindingPlan'), setup.indexOf('\ntry {\n    Initialize-WizardGui'));
  assert.match(bindingFlow, /api\/plugins\/aun\/identities/);
  assert.match(bindingFlow, /Method Patch -Uri "http:\/\/127\.0\.0\.1:\$port\/api\/plugins\/\$agent\/aid"/);
  assert.doesNotMatch(bindingFlow, /Invoke-AunCommand @\('(?:list|bind)'/);
  assert.doesNotMatch(setup, /Invoke-Mab/);
  assert.match(setup, /Read-Host '输入 YES 关闭 WorkBuddy 并以 CDP 模式重启'\)\.Trim\(\) -ne 'YES'/);
  assert.doesNotMatch(setup, /-cne 'YES'/);
  assert.match(setup, /qwenwork\.cn\/download/);
  assert.match(setup, /选择本机已有 AID/);
  assert.match(setup, /IdentityConflictError/);
  assert.match(setup, /返回 AID 输入步骤/);
  assert.match(setup, /MessageBox\]::Show\(\$script:WizardForm, \$message, 'AID 已注册'/);
  assert.match(setup, /transport = 'cdp'/);
  assert.match(setup, /workbuddy\/stop/);
  assert.match(setup, /workbuddy\/restart-desktop/);
  const prepare = setup.slice(setup.indexOf('function Initialize-WorkbuddyCdp'), setup.indexOf('function Invoke-GuiBindingPlan'));
  assert.doesNotMatch(prepare, /taskkill|Stop-Process|cdpReady/);
});

test("Windows 自动安装行为回归", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-installer-automatic.test.ps1"]);
  assert.match(stdout, /审批等待、自动创建关联与重复运行验证通过/);
  assert.match(stdout, /客户端失败后继续及原身份恢复验证通过/);
  assert.match(stdout, /Owner 变化停止验证通过/);
  assert.match(stdout, /已有桌面 Agent 关联保留且不创建新 AID 验证通过/);
  assert.match(stdout, /关联写入时阻止覆盖用户新增绑定验证通过/);
  assert.match(stdout, /已就绪客户端保留配置、未就绪和路径更新后正常启动验证通过/);
  assert.match(stdout, /WorkBuddy 实际 CDP 复用、CLI 切换与接口错误详情验证通过/);
});

test("EXE 内嵌候选包并等待向导退出后清理资源", async () => {
  const bootstrap = await readFile("installer/Bootstrap.cs", "utf8");
  const build = await readFile("scripts/build-installer-exe.ps1", "utf8");
  const setup = await readFile("installer/setup.ps1", "utf8");
  assert.match(bootstrap, /GetManifestResourceStream\("payload.zip"\)/);
  assert.match(bootstrap, /child.WaitForExit\(\)/);
  assert.match(bootstrap, /GetEnvironmentVariable\("TMPDIR"\)/);
  assert.match(build, /sourceCommit = \$SourceCommit/);
  assert.match(build, /\[Console\]::OutputEncoding = \[Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.match(build, /Get-FileHash -LiteralPath \$package -Algorithm SHA256/);
  assert.match(build, /launcher\.ps1/);
  assert.match(build, /uninstall\.ps1/);
  assert.match(setup, /installedPackage.version -ne \$bundle.version/);
});

test("Windows 启动脚本优先新后台，关闭向导与失败共享迁移恢复入口", async () => {
  const startup = await readFile("start-aba.ps1", "utf8");
  const setup = await readFile("installer/setup.ps1", "utf8");
  assert.match(startup, /Register-ScheduledTask -TaskName 'aba'/);
  assert.match(setup, /Restore-BridgeMigration\s*\[Environment\]::Exit\(0\)/);
  assert.match(setup, /BridgeMigrationPaths.*ReadAllBytes/);
  assert.match(setup, /WriteAllBytes\(\$script:BridgeMigrationPaths/);
});

test("Windows 旧安装迁移白名单同时识别新总包与两个旧包名", async () => {
  for (const file of ["installer/setup.ps1", "installer/uninstall.ps1"]) {
    const source = await readFile(file, "utf8");
    assert.ok(source.includes("(?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)"), file);
    assert.ok(!source.includes("[\\\\/]mu-agent-(?:bridge|daemon)"), file);
  }
});

test("安装器源码不再包含 WorkBuddy 或千问的五位 AID 生成特例", async () => {
  const automatic = await readFile("installer/node/automatic.ts", "utf8");
  assert.match(automatic, /\$\{id\}-\$\{randomInt\(36 \*\* 6\)/);
  assert.doesNotMatch(automatic, /randomInt\(10000, 100000\)|`wb\$\{|`qw\$\{/);
});

test("Windows 新旧启动任务核验与单次授权迁移", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-startup-tasks.test.ps1"]);
  assert.match(stdout, /新旧启动任务归属核验与单次授权迁移验证通过/);
});

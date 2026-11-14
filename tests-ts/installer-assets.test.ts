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

test("Windows 安装包包括中文向导、四类 Agent 和 per-user 卸载定义", async () => {
  const [wxs, setup, launcher, build, uninstall, qwenPlugin, workbuddyPlugin] = await Promise.all([
    readFile("installer/Product.wxs", "utf8"),
    readFile("installer/setup.ps1", "utf8"),
    readFile("installer/launch.vbs", "utf8"),
    readFile("scripts/build-installer.ps1", "utf8"),
    readFile("installer/uninstall.ps1", "utf8"),
    readFile("plugins/qwenwork/plugin.json", "utf8"),
    readFile("plugins/workbuddy/plugin.json", "utf8"),
  ]);
  assert.match(wxs, /Scope="perUser"/);
  assert.match(wxs, /On="uninstall"/);
  assert.match(wxs, /LaunchWizard/);
  assert.match(wxs, /launch\.vbs/);
  assert.match(wxs, /Source="\$\(var\.SourceDir\)\\uninstall\.ps1"/);
  assert.match(wxs, /<CustomAction Id="CleanupBridge"[^>]*Execute="deferred"[^>]*Return="ignore"/);
  assert.match(wxs, /<Custom Action="CleanupBridge" Before="RemoveFiles" Condition="REMOVE=&quot;ALL&quot;"/);
  assert.match(uninstall, /api\/plugins/);
  assert.match(uninstall, /Stop-Process/);
  assert.match(uninstall, /node_modules.*mu-agent-.*bridge.*daemon/);
  assert.match(launcher, /setup\.ps1/);
  assert.match(launcher, /WindowStyle Hidden/);
  assert.match(build, /ProductVersion=\$installerVersion/);
  assert.match(build, /\$packageVersion\.Build \+ 1/);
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
  assert.match(setup, /mu-agent-daemon@\{1\} --engine-strict/);
  assert.match(setup, /--prefer-online/);
  assert.match(setup, /npm 安装遇到版本尚未同步或文件占用.*重试/);
  assert.doesNotMatch(setup, /mu-agent-daemon@\d+\.\d+\.\d+/);
  assert.match(setup, /api\/agents\/availability/);
  assert.match(setup, /function Find-AgentExecutable/);
  assert.match(setup, /function Update-MabScheduledTask/);
  assert.match(setup, /function Remove-OldBridgeInstallations/);
  assert.match(setup, /function Read-SetupJsonFile/);
  assert.match(setup, /ConvertFrom-Json -InputObject \$json/);
  assert.doesNotMatch(setup, /Get-Content[^\n]*ConvertFrom-Json/);
  assert.match(setup, /schtasks\.exe \/End \/TN mab/);
  assert.doesNotMatch(setup, /Disable-ScheduledTask -TaskName 'mab'/);
  assert.match(setup, /\.mab[\\\\]paths\.json/);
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
  assert.match(setup, /Invoke-AunCommand @\('list'\)/);
  assert.match(setup, /自动解除未安装千问办公的残留绑定/);
  assert.match(setup, /Invoke-AunCommand @\('unbind', \[string\]\$binding\.Name\)/);
  for (const id of ["qwenwork", "doubao", "workbuddy", "dsh"]) assert.ok(setup.includes(id), "缺少 Agent " + id);
  assert.match(setup, /choices\[0\]\.message\.content/);
  assert.match(setup, /existingBinding/);
  assert.match(qwenPlugin, /https:\/\/qwenwork\.cn\/download/);
  assert.match(workbuddyPlugin, /"displayName": "WorkBuddy"/);
  assert.match(workbuddyPlugin, /https:\/\/www\.workbuddy\.ai\//);
});

test("MSI 重复安装时打开向导，卸载和静默运行时跳过", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  const condition = wxs.match(/<Custom Action="LaunchWizard"[^>]*Condition="([^"]+)"/);
  assert.ok(condition, "缺少启动向导的执行条件");
  assert.equal(condition[1], "NOT REMOVE AND NOT UPGRADINGPRODUCTCODE");
  assert.match(wxs, /<InstallUISequence>\s*<Custom Action="LaunchWizard" After="ExecuteAction"/);
});

test("Windows 卸载时先停止插件再结束 mab 后台", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-uninstall.test.ps1"]);
  assert.match(stdout, /卸载清理验证通过/);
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

test("先检测并显示缺失 App，再配置 AID，最后单独绑定 Agent", async () => {
  const setup = await readFile("installer/setup.ps1", "utf8");
  const selectAid = setup.indexOf("$aid = Resolve-SetupAid");
  const detect = setup.indexOf("$agents = Invoke-RestMethod");
  const bind = setup.indexOf("Invoke-GuiBindingPlan @(");
  assert.ok(detect > 0 && detect < selectAid && selectAid < bind);
  assert.match(setup, /新 AID（示例：workbuddy11\.agentid\.cn）/);
  assert.match(setup, /Owner AID（示例：lihui7\.agentid\.cn）/);
  assert.match(setup, /\$readyAgents.Count -lt 4/);
  assert.match(setup, /\$InstalledIds -contains \$_.Id/);
  assert.match(setup, /尚未就绪/);
  assert.match(setup, /AID 关联失败/);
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
  assert.match(setup, /确认改为 \$agent？输入 YES 继续\"\)\.Trim\(\) -ne 'YES'/);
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

test("Windows 启动脚本优先新后台，关闭向导与失败共享迁移恢复入口", async () => {
  const startup = await readFile("start-mab.ps1", "utf8");
  const setup = await readFile("installer/setup.ps1", "utf8");
  assert.match(startup, /@\('mu-agent-daemon', 'mu-agent-bridge'\)/);
  assert.match(setup, /Restore-BridgeMigration\s*\[Environment\]::Exit\(0\)/);
  assert.match(setup, /BridgeMigrationPaths.*ReadAllBytes/);
  assert.match(setup, /WriteAllBytes\(\$script:BridgeMigrationPaths/);
});

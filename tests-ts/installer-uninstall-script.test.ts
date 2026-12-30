import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const powershell = process.env.MAB_INSTALLER_POWERSHELL ?? (process.platform === "win32" ? "powershell.exe" : undefined);

test("总包卸载入口可直接说明用法并拒绝未支持选项", async () => {
  const entry = "skills/agent-bridge-install/scripts/uninstall.cjs";
  const { stdout } = await promisify(execFile)(process.execPath, [entry, "--help"]);
  assert.match(stdout, /默认保留配置、会话和 AID 私钥/);
  await assert.rejects(promisify(execFile)(process.execPath, [entry, "--unknown"]), /不支持的卸载参数/);
});

test("独立卸载脚本统一清理已核验程序，并由 Windows Installer 移除 MSI 文件", async () => {
  const source = await readFile("installer/uninstall.ps1", "utf8");
  assert.match(source, /function Get-BridgeProgramInstallation/);
  assert.match(source, /function Invoke-BridgeMsiUninstall/);
  assert.match(source, /Remove-BridgeProgramFiles \$plan/);
  assert.doesNotMatch(source, /\/api\/plugins\/[^"']+\/stop/, "独立卸载不得调用会关闭桌面 Agent 的插件停止接口");
  assert.ok(source.indexOf("if ($Preview)") < source.lastIndexOf("Invoke-BridgeMsiUninstall $plan"));
});

test("独立卸载验证预览、完整程序清理、缺清单保留和 MSI 参数传递", { skip: !powershell }, async () => {
  assert.ok(process.env.TMPDIR, "测试必须使用会话 TMPDIR");
  const root = await mkdtemp(join(process.env.TMPDIR, "bridge-uninstall-script-"));
  const fixture = join(root, "verify.ps1");
  const script = resolve("installer/uninstall.ps1").replace(/'/g, "''");
  try {
    await writeFile(fixture, `\uFEFF
$ErrorActionPreference = 'Stop'
$env:USERPROFILE = Join-Path $PSScriptRoot 'profile'
$env:APPDATA = Join-Path $PSScriptRoot 'roaming'
$env:LOCALAPPDATA = Join-Path $PSScriptRoot 'local'
$env:AGENT_BRIDGE_STATE_DIR = Join-Path $env:USERPROFILE '.agent-bridge/state'
$install = Join-Path $env:LOCALAPPDATA 'agent-bridge-aun'
$global:fixtureMsi = $null
$global:fixtureStarted = @()
$global:fixtureMsiExitCode = 0
$global:fixtureMobileCalls = 0
$global:fixtureMobileExit = 0
function Get-Command { return $null }
function Get-CimInstance { return @() }
function Get-ScheduledTask { return $null }
function Get-ItemProperty { return $global:fixtureMsi }
function Test-Path {
  param([string]$LiteralPath, [string]$PathType)
  if ($LiteralPath -like 'HKCU:*') { return $false }
  if ($PathType) { return Microsoft.PowerShell.Management\\Test-Path -LiteralPath $LiteralPath -PathType $PathType }
  return Microsoft.PowerShell.Management\\Test-Path -LiteralPath $LiteralPath
}
function Start-Process {
  param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  if (-not $Wait -or -not $PassThru) { throw '未等待 MSI 卸载完成。' }
  $global:fixtureStarted += [pscustomobject]@{ FilePath = $FilePath; Arguments = @($ArgumentList) }
  return [pscustomobject]@{ ExitCode = $global:fixtureMsiExitCode }
}
function Invoke-FixtureNode {
  param($entry, $operation, $target, $state)
  if ($operation -ne 'stop-mobile-for-uninstall' -or $target -ne $install -or $state -ne $env:AGENT_BRIDGE_STATE_DIR) { throw '手机共享卸载未使用核验后的目录。' }
  if (-not (Test-Path -LiteralPath (Join-Path $install 'runtime/node.exe'))) { throw '未在清理 Node.js 之前停止手机共享。' }
  $global:fixtureMobileCalls++
  $global:LASTEXITCODE = $global:fixtureMobileExit
}
function Write-Fixture {
  Remove-Item -LiteralPath (Join-Path $install 'install-source.json') -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force (Join-Path $install 'app/node_modules/agent-bridge-aun'), (Join-Path $install 'runtime'), (Join-Path $install 'node'), (Join-Path $install 'unknown-tool'), (Join-Path $env:AGENT_BRIDGE_STATE_DIR 'aun'), (Join-Path $env:USERPROFILE '.agent-bridge/aun/AIDs/created.agentid.cn') | Out-Null
  [IO.File]::WriteAllText((Join-Path $install 'app/node_modules/agent-bridge-aun/package.json'), '{"name":"agent-bridge-aun","version":"1.0.108"}')
  New-Item -ItemType Directory -Force (Join-Path $install 'temporary') | Out-Null
  foreach ($name in @('runtime/node.exe', 'node/entry.js', 'windows-host.exe', 'script-files.json', 'temporary/keep.txt', 'unknown-tool/keep.txt', 'maintenance.log', 'workbuddy-install.log')) { [IO.File]::WriteAllText((Join-Path $install $name), '测试程序文件') }
  $helperHash = (Get-FileHash -LiteralPath (Join-Path $install 'windows-host.exe') -Algorithm SHA256).Hash
  [IO.File]::WriteAllText((Join-Path $install 'bundle.json'), ('{"version":"1.0.108","installerVersion":"1.0.112","packaging":"script","sourceCommit":"' + ('a' * 40) + '","nativeSha256":"' + $helperHash + '"}'))
  [IO.File]::WriteAllText((Join-Path $env:AGENT_BRIDGE_STATE_DIR 'aun/config.json'), '{"created_aids":["created.agentid.cn"]}')
  [IO.File]::WriteAllText((Join-Path $env:USERPROFILE '.agent-bridge/aun/AIDs/created.agentid.cn/key'), '隔离身份占位文件')
}
Write-Fixture
New-Item -ItemType Directory -Force (Join-Path $install 'mobile/server') | Out-Null
[IO.File]::WriteAllText((Join-Path $install 'mobile/server/bin.mjs'), '隔离进程占位')
$preview = & '${script}' -Preview -NodeExecutable 'Invoke-FixtureNode' | Out-String
if (-not $preview.Contains('程序文件')) { throw '预览未说明程序文件清理。' }
if (-not (Test-Path -LiteralPath (Join-Path $install 'runtime/node.exe'))) { throw '预览修改了程序文件。' }
if ($global:fixtureMobileCalls) { throw '预览停止了手机共享。' }
$global:fixtureMobileExit = 1
$mobileRejected = $false
try { & '${script}' -SkipRegistryCleanup -NodeExecutable 'Invoke-FixtureNode' | Out-Null } catch { $mobileRejected = $true }
if (-not $mobileRejected -or -not (Test-Path -LiteralPath (Join-Path $install 'bundle.json'))) { throw '手机共享停止失败仍删了安装文件。' }
$global:fixtureMobileExit = 0
& '${script}' -SkipRegistryCleanup -NodeExecutable 'Invoke-FixtureNode' | Out-Null
if ($global:fixtureMobileCalls -ne 2) { throw '正式卸载未尝试停止手机共享。' }
foreach ($name in @('app', 'runtime', 'node', 'temporary', 'windows-host.exe', 'script-files.json', 'bundle.json')) {
  if (Test-Path -LiteralPath (Join-Path $install $name)) { throw ('未删除程序文件：' + $name) }
}
if (-not (Test-Path -LiteralPath (Join-Path $install 'unknown-tool/keep.txt'))) { throw '误删未知程序。' }
if (-not (Test-Path -LiteralPath (Join-Path $install 'maintenance.log'))) { throw '默认卸载误删安装日志。' }
if (-not (Test-Path -LiteralPath (Join-Path $env:AGENT_BRIDGE_STATE_DIR 'aun/config.json'))) { throw '默认卸载误删配置。' }
if (-not (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.agent-bridge/aun/AIDs/created.agentid.cn/key'))) { throw '默认卸载误删 AID 私钥。' }
Write-Fixture
& '${script}' -RemoveUserData -SkipRegistryCleanup | Out-Null
if (Test-Path -LiteralPath $env:AGENT_BRIDGE_STATE_DIR) { throw '明确清除后仍保留本工程状态数据。' }
if (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.agent-bridge/aun/AIDs/created.agentid.cn')) { throw '明确清除后仍保留本工程创建的密钥。' }
foreach ($name in @('maintenance.log', 'workbuddy-install.log')) {
  if (Test-Path -LiteralPath (Join-Path $install $name)) { throw ('明确清除后仍保留旧日志：' + $name) }
}
Write-Fixture
Remove-Item -LiteralPath (Join-Path $install 'bundle.json')
& '${script}' -SkipRegistryCleanup | Out-Null
if (-not (Test-Path -LiteralPath (Join-Path $install 'runtime/node.exe'))) { throw '缺清单时删除未核验程序。' }
Write-Fixture
Remove-Item -LiteralPath (Join-Path $install 'app') -Recurse -Force
$bundlePath = Join-Path $install 'bundle.json'
$bundle = Get-Content -LiteralPath $bundlePath -Raw -Encoding UTF8 | ConvertFrom-Json
$bundle.nativeSha256 = '0' * 64
[IO.File]::WriteAllText($bundlePath, ($bundle | ConvertTo-Json -Depth 4))
$rejectedRetry = $false
try { & '${script}' -Preview | Out-Null } catch { $rejectedRetry = $true }
if (-not $rejectedRetry) { throw '中断卸载重试未拒绝错误的辅助程序摘要。' }
$bundle.nativeSha256 = (Get-FileHash -LiteralPath (Join-Path $install 'windows-host.exe') -Algorithm SHA256).Hash
[IO.File]::WriteAllText($bundlePath, ($bundle | ConvertTo-Json -Depth 4))
& '${script}' -SkipRegistryCleanup | Out-Null
if (Test-Path -LiteralPath $bundlePath) { throw '已核验辅助程序摘要后，中断卸载仍未清理。' }
Write-Fixture
[IO.File]::WriteAllText((Join-Path $install 'install-source.json'), '{"packaging":"msi-online"}')
$global:fixtureMsi = [pscustomobject]@{ ProductCode = '{A1234567-1234-1234-1234-123456789ABC}'; InstallLocation = $install }
& '${script}' -Preview | Out-Null
if ($global:fixtureStarted.Count) { throw 'MSI 预览执行了卸载。' }
& '${script}' -RemoveUserData -RemoveBindings | Out-Null
if ($global:fixtureStarted.Count -ne 1) { throw '没有且仅有一次调用 MSI 卸载。' }
$arguments = $global:fixtureStarted[0].Arguments -join ' '
foreach ($value in @('/x', $global:fixtureMsi.ProductCode, 'BRIDGE_REMOVE_DATA=1', 'BRIDGE_REMOVE_BINDINGS=1')) {
  if (-not $arguments.Contains($value)) { throw ('MSI 卸载遗漏参数：' + $value) }
}
if (-not (Test-Path -LiteralPath (Join-Path $install 'runtime/node.exe'))) { throw '脚本手删了 MSI 运行时。' }
$global:fixtureMsiExitCode = 3010
$reboot = & '${script}' | Out-String
if (-not $reboot.Contains('需要重启 Windows') -or -not $reboot.Contains('3010')) { throw 'MSI 卸载需要重启时未报告状态。' }
$global:fixtureMsi = $null
. '${script}' -LibraryOnly
foreach ($directoryName in @('agent-bridge-aun', 'mu-agent-bridge')) {
    $install = Join-Path $env:LOCALAPPDATA $directoryName
    Write-Fixture
    $cli = Join-Path $install 'app/node_modules/agent-bridge-aun/dist/src-ts/cli.js'
    New-Item -ItemType Directory -Force (Split-Path $cli -Parent) | Out-Null
    [IO.File]::WriteAllText($cli, '隔离入口占位')
    $command = '"{0}" "{1}" daemon' -f (Join-Path $install 'runtime/node.exe'), (Join-Path $install 'node/entry.js')
    if ((Get-MabCli $command) -ne $cli) { throw ('未识别新旧安装启动入口：' + $directoryName) }
    $program = Get-BridgeProgramInstallation $install
    if (-not $program.Files.Count) { throw ('未识别新旧安装程序：' + $directoryName) }
}
'独立卸载脚本隔离验证通过。'
`, "utf8");
    const { stdout } = await promisify(execFile)(powershell!, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fixture], { maxBuffer: 1024 * 1024 });
    assert.match(stdout, /独立卸载脚本隔离验证通过/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

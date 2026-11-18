# 验证真实 MSI 维护入口传递清理参数，并用无业务子进程验收退出等待。
$ErrorActionPreference = 'Stop'
if (-not $env:TMPDIR) { throw '请设置本次测试的 TMPDIR。' }
$repository = Split-Path $PSScriptRoot -Parent
$root = Join-Path $env:TMPDIR ('mab-msi-entry-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $root | Out-Null
$previousLocalAppData = $env:LOCALAPPDATA
$previousMarker = $env:MAB_MSI_ENTRY_MARKER
try {
    Copy-Item -LiteralPath (Join-Path $repository 'installer\msi-maintenance.ps1') -Destination $root
    # 模拟与正式入口相同的点加载参数覆盖，验证卸载请求不会变回 install 或丢失选项。
    [IO.File]::WriteAllText((Join-Path $root 'launcher.ps1'), @'
param([string]$Operation = 'install', [switch]$DefinitionsOnly)
. (Join-Path $PSScriptRoot 'uninstall.ps1') -LibraryOnly
'@, [Text.Encoding]::UTF8)
    [IO.File]::WriteAllText((Join-Path $root 'uninstall.ps1'), @'
param([switch]$RemoveUserData, [switch]$RemoveBindings, [switch]$LibraryOnly)
if ($LibraryOnly) { return }
@{ data = [bool]$RemoveUserData; bindings = [bool]$RemoveBindings } | ConvertTo-Json | Set-Content -LiteralPath $env:MAB_MSI_ENTRY_MARKER -Encoding UTF8
'@, [Text.Encoding]::UTF8)
    $env:LOCALAPPDATA = Join-Path $root 'localappdata'
    $env:MAB_MSI_ENTRY_MARKER = Join-Path $root 'options.json'
    foreach ($entry in @(@{ data = ''; bindings = '' }, @{ data = ''; bindings = '1' }, @{ data = '1'; bindings = '' }, @{ data = '1'; bindings = '1' })) {
        $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Operation uninstall -RemoveUserData "{1}" -RemoveBindings "{2}"' -f (Join-Path $root 'msi-maintenance.ps1'), $entry.data, $entry.bindings
        $child = Start-Process powershell.exe -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
        if ($child.ExitCode -ne 0) { throw 'MSI 维护入口执行失败。' }
        $actual = [IO.File]::ReadAllText($env:MAB_MSI_ENTRY_MARKER) | ConvertFrom-Json
        if ($actual.data -ne ($entry.data -eq '1') -or $actual.bindings -ne ($entry.bindings -eq '1')) { throw 'MSI 维护入口丢失了清理选项。' }
    }
    'MSI 维护入口四组清理参数验证通过。'
} finally {
    $env:LOCALAPPDATA = $previousLocalAppData
    $env:MAB_MSI_ENTRY_MARKER = $previousMarker
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

. (Join-Path $repository 'installer\uninstall.ps1') -LibraryOnly
$node = Get-Command node.exe -ErrorAction Stop
$cleanupFixture = Join-Path $env:TMPDIR ('中文 清理测试-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force (Join-Path $cleanupFixture '内层目录') | Out-Null
[IO.File]::WriteAllText((Join-Path $cleanupFixture '内层目录\数据.json'), '{"测试":true}', [Text.Encoding]::UTF8)
try {
    Remove-BridgePath $cleanupFixture
    if (Test-Path -LiteralPath $cleanupFixture) { throw '真实 Node.js 未删除包含中文和空格的目录。' }
    if (@(Get-ChildItem -LiteralPath $env:TMPDIR -Filter 'uninstall-cleanup-*.cjs').Count) { throw '卸载清理临时脚本没有删除。' }
    'Windows PowerShell 真实 Node.js 文件清理验证通过。'
} finally { if (Test-Path -LiteralPath $cleanupFixture) { Remove-Item -LiteralPath $cleanupFixture -Recurse -Force } }
$process = Start-Process -FilePath $node.Source -ArgumentList '-e "setInterval(()=>{},1000)"' -WindowStyle Hidden -PassThru
try {
    Start-Sleep -Milliseconds 300
    $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)"
    Stop-MabForUninstall ([pscustomobject]@{ State = [pscustomobject]@{ Address = $null }; Processes = @($current); OwnsTask = $false })
    if (-not $process.WaitForExit(5000)) { throw '无业务子进程未能退出。' }
    'Windows 真实进程退出等待验证通过。'
} finally { if (-not $process.HasExited) { $process.Kill() }; $process.Dispose() }

# 使用模拟 API 和进程表验证卸载清理，不接触真实后台进程。
$ErrorActionPreference = 'Stop'
if (-not $env:TMPDIR) { throw '请设置本次测试的 TMPDIR。' }
$stateRoot = Join-Path $env:TMPDIR ('mab-uninstall-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stateRoot | Out-Null
$previousStateDirectory = $env:AGENT_BRIDGE_STATE_DIR
$env:AGENT_BRIDGE_STATE_DIR = $stateRoot
[IO.File]::WriteAllText((Join-Path $stateRoot 'daemon-address.json'), '{"port":51234,"pid":1234}', [Text.Encoding]::UTF8)
$script:requests = @()
$script:stoppedProcesses = @()
$script:endedTask = $false
$script:unregisteredTask = $false
$script:failPlugin = 'qwenwork'
$script:processHandle = [pscustomobject]@{ Id = 1234; HasExited = $false; Disposed = $false; Waited = $false }
$script:processHandle | Add-Member ScriptMethod WaitForExit { param($Timeout) $this.Waited = $true; $this.HasExited = $true; return $true }
$script:processHandle | Add-Member ScriptMethod Refresh { }
$script:processHandle | Add-Member ScriptMethod Dispose { $this.Disposed = $true }

function Get-Command { param($Name, $ErrorAction) return $null }
function Get-ScheduledTask { param($TaskName, $ErrorAction) return [pscustomobject]@{ Actions = @([pscustomobject]@{ Execute = 'node.exe'; Arguments = '"C:\Users\molian\node_modules\mu-agent-bridge\dist\src-ts\cli.js" start' }) } }
function Stop-ScheduledTask { param($TaskName, $ErrorAction) $script:endedTask = $true }
function Unregister-ScheduledTask { param($TaskName, $Confirm, $ErrorAction) $script:unregisteredTask = $true }
function Get-CimInstance {
    param([string]$ClassName, [string]$Filter, $ErrorAction)
    if ($ClassName -ne 'Win32_Process') { throw '未按后台进程类型检查。' }
    if ($Filter -eq "ProcessId = 1234") {
        return [pscustomobject]@{ Name = 'node.exe'; ProcessId = 1234; ParentProcessId = 0; CommandLine = 'node.exe "C:\Users\molian\node_modules\mu-agent-bridge\dist\src-ts\cli.js" start' }
    }
    if ($Filter -eq "Name = 'node.exe'") {
        return [pscustomobject]@{ Name = 'node.exe'; ProcessId = 1234; ParentProcessId = 0; CommandLine = 'node.exe "C:\Users\molian\node_modules\mu-agent-bridge\dist\src-ts\cli.js" start' }
    }
    throw "未预期的进程过滤器：$Filter"
}
function Invoke-RestMethod {
    param([string]$Method, [string]$Uri, [int]$TimeoutSec)
    $script:requests += "$Method $Uri"
    if ($Method -eq 'Get') { return @{ plugins = @(@{ id = 'aun' }, @{ id = 'workbuddy' }, @{ id = 'qwenwork' }) } }
    if ($Uri -match "/$($script:failPlugin)/stop$") { throw '模拟插件关闭失败' }
}
function Stop-Process {
    param($InputObject, [switch]$Force, [string]$ErrorAction)
    if (-not $Force -or $InputObject.Id -ne 1234) { throw 'mab 后台没有强制结束。' }
    if ($script:requests.Count -ne 4) { throw '尚未尝试停止全部插件就结束了后台。' }
    $script:stoppedProcesses += $InputObject.Id
    $InputObject.HasExited = $true
}
function Get-Process { param([int]$Id, $ErrorAction) return $script:processHandle }
function Wait-Process { throw '卸载应等待已核验的进程句柄。' }

try {
    . (Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\uninstall.ps1') -LibraryOnly
    $plan = [pscustomobject]@{
        State = [pscustomobject]@{ Address = [pscustomobject]@{ port = 51234; pid = 1234 } }
        Processes = @([pscustomobject]@{ ProcessId = 1234; CommandLine = 'node.exe "C:\Users\molian\node_modules\mu-agent-bridge\dist\src-ts\cli.js" start' })
        Tasks = @('aba', 'mab')
    }
    Stop-MabForUninstall $plan -RemoveTask
    $expected = @(
        'Get http://127.0.0.1:51234/api/plugins',
        'Post http://127.0.0.1:51234/api/plugins/qwenwork/stop',
        'Post http://127.0.0.1:51234/api/plugins/workbuddy/stop',
        'Post http://127.0.0.1:51234/api/plugins/aun/stop'
    )
    if (($script:requests -join "`n") -ne ($expected -join "`n")) { throw "插件停止请求顺序错误：$($script:requests -join ', ')" }
    if (($script:stoppedProcesses -join ',') -ne '1234') { throw 'mab 后台进程没有被结束。' }
    if (-not $script:processHandle.Waited -or -not $script:processHandle.Disposed) { throw '没有等待并释放已结束的进程句柄。' }
    if (-not $script:endedTask -or -not $script:unregisteredTask) { throw '没有结束并删除 mab 计划任务。' }
    '卸载清理验证通过。'
} finally {
    Remove-Item Function:Get-Command, Function:Get-ScheduledTask, Function:Stop-ScheduledTask, Function:Unregister-ScheduledTask, Function:Get-CimInstance, Function:Invoke-RestMethod, Function:Stop-Process, Function:Get-Process, Function:Wait-Process -ErrorAction SilentlyContinue
    $env:AGENT_BRIDGE_STATE_DIR = $previousStateDirectory
    Remove-Item -LiteralPath $stateRoot -Recurse -Force -ErrorAction SilentlyContinue
}

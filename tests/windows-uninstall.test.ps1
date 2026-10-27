# 使用模拟 API 和进程表验证卸载清理，不接触真实后台进程。
$ErrorActionPreference = 'Stop'
$stateRoot = Join-Path $env:TEMP ('mab-uninstall-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stateRoot | Out-Null
$previousStateDirectory = $env:AGENT_BRIDGE_STATE_DIR
$env:AGENT_BRIDGE_STATE_DIR = $stateRoot
[IO.File]::WriteAllText((Join-Path $stateRoot 'daemon-address.json'), '{"port":51234,"pid":1234}', [Text.Encoding]::UTF8)
$script:requests = @()
$script:stoppedProcesses = @()
$script:endedTask = $false
$script:failPlugin = 'qwenwork'

function Get-CimInstance {
    param([string]$ClassName, [string]$Filter)
    if ($ClassName -ne 'Win32_Process' -or $Filter -ne 'ProcessId = 1234') { throw '未按后台 PID 检查进程。' }
    return [pscustomobject]@{ Name = 'node.exe'; ProcessId = 1234; CommandLine = 'node.exe "C:\Users\molian\node_modules\mu-agent-bridge\dist\src-ts\cli.js" start' }
}
function Invoke-RestMethod {
    param([string]$Method, [string]$Uri, [int]$TimeoutSec)
    $script:requests += "$Method $Uri"
    if ($Method -eq 'Get') { return @{ plugins = @(@{ id = 'aun' }, @{ id = 'workbuddy' }, @{ id = 'qwenwork' }) } }
    if ($Uri -match "/$($script:failPlugin)/stop$") { throw '模拟插件关闭失败' }
}
function Stop-Process {
    param([int]$Id, [switch]$Force, [string]$ErrorAction)
    if (-not $Force) { throw 'mab 后台没有强制结束。' }
    if ($script:requests.Count -ne 4) { throw '尚未尝试停止全部插件就结束了后台。' }
    $script:stoppedProcesses += $Id
}
function schtasks.exe { $script:endedTask = $true; $global:LASTEXITCODE = 0 }

try {
    . (Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\uninstall.ps1')
    $expected = @(
        'Get http://127.0.0.1:51234/api/plugins',
        'Post http://127.0.0.1:51234/api/plugins/qwenwork/stop',
        'Post http://127.0.0.1:51234/api/plugins/workbuddy/stop',
        'Post http://127.0.0.1:51234/api/plugins/aun/stop'
    )
    if (($script:requests -join "`n") -ne ($expected -join "`n")) { throw "插件停止请求顺序错误：$($script:requests -join ', ')" }
    if (($script:stoppedProcesses -join ',') -ne '1234') { throw 'mab 后台进程没有被结束。' }
    if (-not $script:endedTask) { throw '没有结束 mab 计划任务。' }

    $script:requests = @()
    $script:stoppedProcesses = @()
    $script:endedTask = $false
    $script:failPlugin = 'none'
    foreach ($invalidCommand in @(
        'node.exe C:\other\server.js',
        'node.exe -e "C:\node_modules\mu-agent-bridge\dist\src-ts\cli.js start"',
        'node.exe C:\node_modules\mu-agent-bridge\dist\src-ts\cli.js.backup start',
        'node.exe C:\node_modules\mu-agent-bridge\dist\src-ts\cli.js stop'
    )) {
        function Get-CimInstance { return [pscustomobject]@{ Name = 'node.exe'; ProcessId = 1234; CommandLine = $invalidCommand } }
        . (Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\uninstall.ps1')
        if ($script:stoppedProcesses.Count -ne 0 -or $script:requests.Count -ne 0 -or $script:endedTask) { throw "清理动作处理了不匹配的后台进程：$invalidCommand" }
    }
    Write-Output '卸载清理验证通过。'
} finally {
    $env:AGENT_BRIDGE_STATE_DIR = $previousStateDirectory
    Remove-Item -LiteralPath $stateRoot -Recurse -Force -ErrorAction SilentlyContinue
}

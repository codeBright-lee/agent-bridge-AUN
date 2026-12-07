# 在隔离目录重现缺少 bundle.json、后台未启动时的安装发现和清理。
$ErrorActionPreference = 'Stop'
if (-not $env:TMPDIR) { throw '请设置本次测试的 TMPDIR。' }
$root = Join-Path $env:TMPDIR ('bridge-scan-' + [guid]::NewGuid().ToString('N'))
$previous = @{}
foreach ($name in @('USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'AGENT_BRIDGE_STATE_DIR')) { $previous[$name] = [Environment]::GetEnvironmentVariable($name) }
try {
    $env:USERPROFILE = Join-Path $root 'profile'
    $env:APPDATA = Join-Path $root 'roaming'
    $env:LOCALAPPDATA = Join-Path $root 'local'
    $env:AGENT_BRIDGE_STATE_DIR = Join-Path $env:APPDATA 'agent-bridge\state'
    $global = Join-Path $env:APPDATA 'npm\node_modules\mu-agent-daemon'
    $bundled = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge\app\node_modules\agent-bridge-aun'
    $plugin = Join-Path $env:AGENT_BRIDGE_STATE_DIR 'npm\agent-bridge-qwenwork\node_modules\agent-bridge-qwenwork'
    $unrelated = Join-Path $env:APPDATA 'npm\node_modules\unrelated-tool'
    $userData = Join-Path $env:USERPROFILE '.agent-bridge'
    $remnant = Join-Path $env:APPDATA 'npm\node_modules\mu-agent-bridge'
    $cachedRemnant = Join-Path $env:AGENT_BRIDGE_STATE_DIR 'npm\agent-bridge-doubao\node_modules\agent-bridge-doubao'
    New-Item -ItemType Directory -Force $remnant | Out-Null
    New-Item -ItemType Directory -Force $cachedRemnant | Out-Null
    [IO.File]::WriteAllText((Join-Path $cachedRemnant 'keep.txt'), '未核验的插件残留', [Text.Encoding]::UTF8)
    [IO.File]::WriteAllText((Join-Path $remnant 'keep.txt'), '无法核验归属的残留', [Text.Encoding]::UTF8)
    foreach ($entry in @(@{path=$global;name='mu-agent-daemon'}, @{path=$bundled;name='agent-bridge-aun'}, @{path=$plugin;name='agent-bridge-qwenwork'}, @{path=$unrelated;name='unrelated-tool'})) {
        New-Item -ItemType Directory -Force $entry.path | Out-Null
        [IO.File]::WriteAllText((Join-Path $entry.path 'package.json'), (@{name=$entry.name;version='1.0.1'} | ConvertTo-Json), [Text.Encoding]::UTF8)
    }
    $plugins = @('agent-bridge-pa', 'agent-bridge-cc-tunnel', 'agent-bridge-codex-tunnel', 'agent-bridge-feishu-desktop')
    foreach ($name in $plugins) {
        $path = Join-Path $env:APPDATA "npm\node_modules\$name"
        New-Item -ItemType Directory -Force $path | Out-Null
        [IO.File]::WriteAllText((Join-Path $path 'package.json'), (@{name=$name;version='1.0.1'} | ConvertTo-Json), [Text.Encoding]::UTF8)
    }
    New-Item -ItemType Directory -Force $userData | Out-Null
    [IO.File]::WriteAllText((Join-Path $userData 'keep.txt'), '保留的插件数据', [Text.Encoding]::UTF8)
    $shim = Join-Path $env:APPDATA 'npm\mab.cmd'
    [IO.File]::WriteAllText($shim, '@echo off' + "`r`n" + ':: mu-agent-bridge-msi' + "`r`n" + 'node entry.js cli %*', [Text.Encoding]::UTF8)
    function Get-Command { return $null }
    function Get-ScheduledTask { return $null }
    function Get-CimInstance { return @() }
    $scriptPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\uninstall.ps1'
    . $scriptPath -LibraryOnly
    $install = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge'
    $cli = Join-Path $bundled 'dist\src-ts\cli.js'
    New-Item -ItemType Directory -Force (Split-Path $cli) | Out-Null
    [IO.File]::WriteAllText($cli, '', [Text.Encoding]::UTF8)
    if ((Get-MabCli ('"{0}" "{1}" daemon' -f (Join-Path $install 'runtime\node.exe'), (Join-Path $install 'node\entry.js'))) -ne $cli) { throw '未识别 MSI 的后台启动任务入口。' }
    $renamed = Join-Path $root 'renamed-npm\node_modules\mu-agent-bridge'
    New-Item -ItemType Directory -Force (Join-Path $renamed 'dist\src-ts'), (Join-Path $env:USERPROFILE '.mab') | Out-Null
    [IO.File]::WriteAllText((Join-Path $renamed 'package.json'), '{"name":"mu-agent-daemon","version":"1.0.100"}', [Text.Encoding]::UTF8)
    $renamedCli = Join-Path $renamed 'dist\src-ts\cli.js'
    [IO.File]::WriteAllText($renamedCli, '', [Text.Encoding]::UTF8)
    [IO.File]::WriteAllText((Join-Path $env:USERPROFILE '.mab\paths.json'), (@{cli=$renamedCli} | ConvertTo-Json), [Text.Encoding]::UTF8)
    $plan = New-BridgeUninstallPlan
    foreach ($path in @($global, $bundled, $plugin, $renamed)) {
        if (@($plan.Packages.Root) -notcontains $path) { throw "无清单扫描遗漏安装包：$path" }
    }
    foreach ($name in $plugins) {
        if (@($plan.Packages.Name) -notcontains $name) { throw "扫描遗漏已发布插件：$name" }
    }
    $marker = Join-Path $install 'installer-ui.json'
    [IO.File]::WriteAllText($marker, (@{port=51234;token=('a' * 64)} | ConvertTo-Json), [Text.Encoding]::UTF8)
    $script:closedUi = $false
    $uiState = @{ timeout = $true }
    function Invoke-RestMethod {
        param($Method, $Uri, $Headers, $TimeoutSec, $ErrorAction)
        if ($uiState.timeout) { throw [Net.WebException]::new('模拟安装界面超时', [Net.WebExceptionStatus]::Timeout) }
        if ($Uri -eq 'http://127.0.0.1:51234/close' -and $Method -eq 'Post' -and $Headers['x-installer-token'] -eq ('a' * 64)) { $script:closedUi = $true; Remove-Item -LiteralPath $marker; return @{ok=$true} }
        if ($Uri -eq 'http://127.0.0.1:51234/state' -and $script:closedUi) { throw [Net.WebException]::new('测试安装界面已退出。', [Net.WebExceptionStatus]::ConnectFailure) }
        throw "未预期的请求：$Method $Uri"
    }
    $output = & $scriptPath -Preview | Out-String
    if ($script:closedUi -or -not (Test-Path -LiteralPath $marker)) { throw '只读预览关闭了安装界面。' }
    foreach ($path in @($global, $bundled, $plugin, $userData, $remnant)) {
        if (-not $output.Contains($path)) { throw "预览遗漏目录：$path" }
        if (-not (Test-Path -LiteralPath $path)) { throw "预览修改了目录：$path" }
    }
    $rejected = $false
    try { Close-BridgeInstallerUi } catch { $rejected = $true }
    if (-not $rejected) { throw '安装界面超时时错误继续卸载。' }
    $uiState.timeout = $false
    & $scriptPath -SkipRegistryCleanup | Out-Null
    if (Test-Path -LiteralPath $marker) { throw '卸载前未关闭安装界面。' }
    foreach ($path in @($global, $bundled, $plugin, $renamed)) {
        if (Test-Path -LiteralPath $path) { throw "未清理本工程包：$path" }
    }
    if (-not (Test-Path -LiteralPath $unrelated)) { throw '误删其它 npm 工具。' }
    if (-not (Test-Path -LiteralPath (Join-Path $remnant 'keep.txt'))) { throw '缺少包清单时误删了未核验的文件。' }
    if (-not (Test-Path -LiteralPath (Join-Path $cachedRemnant 'keep.txt'))) { throw '误删未核验的插件缓存残留。' }
    if (-not (Test-Path -LiteralPath (Join-Path $userData 'keep.txt'))) { throw '默认卸载误删用户数据。' }
    if (Test-Path -LiteralPath $shim) { throw '未清理 MSI 命令入口。' }
    foreach ($name in $plugins) {
        if (Test-Path -LiteralPath (Join-Path $env:APPDATA "npm\node_modules\$name")) { throw "未清理已发布插件：$name" }
    }
    '无清单目录扫描、只读预览与隔离卸载验证通过。'
} finally {
    Remove-Item Function:Get-Command, Function:Get-ScheduledTask, Function:Get-CimInstance, Function:Invoke-RestMethod -ErrorAction SilentlyContinue
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}

# 只执行向导中的函数和后台等待逻辑，不安装软件、不结束真实进程。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
$setupPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\setup.ps1'
$source = [IO.File]::ReadAllText($setupPath).Replace("`r`n", "`n")
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($setupPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
foreach ($name in @('Read-SetupJsonFile', 'Stop-BridgeDaemons', 'Invoke-WizardNpmInstall', 'Get-NpmGlobalDirectory', 'Update-MabScheduledTask', 'Invoke-AunCommand', 'Show-AidChooser', 'Resolve-SetupAid', 'Find-AgentExecutable', 'Test-AgentInstalled', 'Get-AgentDownloadList')) {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if (-not $definition) { throw "缺少向导函数：$name" }
    Invoke-Expression $definition.Extent.Text
}
function Write-SetupLog { param($Message) $script:setupMessages += [string]$Message }

# npm.cmd 可能被 CMD AutoRun 注入欢迎词；路径解析必须忽略这些非路径行。
$npmPathFixture = Join-Path $env:TEMP ('npm-path-' + [guid]::NewGuid().ToString('N'))
$npmRootFixture = Join-Path $npmPathFixture 'node_modules'
New-Item -ItemType Directory -Force $npmRootFixture | Out-Null
try {
    $npmFixture = Join-Path $npmPathFixture 'npm.cmd'
    $script:setupMessages = @()
    [IO.File]::WriteAllText($npmFixture, "@echo off`r`necho ========================================`r`necho   CMD 终端已美化`r`necho $npmRootFixture`r`nexit /b 0`r`n", [Text.Encoding]::ASCII)
    foreach ($operation in @('prefix', 'root')) {
        if ((Get-NpmGlobalDirectory $npmFixture $operation) -ne [IO.Path]::GetFullPath($npmRootFixture)) { throw 'npm 路径解析没有过滤 CMD 欢迎词。' }
    }
    if (($script:setupMessages -join "`n") -notmatch '输出包含额外文本') { throw 'npm 过滤结果未记入日志。' }
    [IO.File]::WriteAllText($npmFixture, "@echo off`r`necho no-directory`r`nexit /b 0`r`n", [Text.Encoding]::ASCII)
    $failed = $false
    try { Get-NpmGlobalDirectory $npmFixture 'root' } catch { $failed = $true }
    if (-not $failed) { throw 'npm 没有返回目录时必须停止安装。' }
    'npm 全局路径污染回归验证通过。'
} finally { Remove-Item -LiteralPath $npmPathFixture -Recurse -Force }

# 用真实 cmd 子进程验证 npm 标准错误流的警告不触发 PowerShell 提前中止。
$installStart = $source.IndexOf("    Write-SetupLog '步骤：下载并安装最新合并 npm 包 mu-agent-bridge@latest。'")
$installEnd = $source.IndexOf("    Write-SetupLog 'npm 包安装完成。'", $installStart)
if ($installStart -lt 0 -or $installEnd -lt 0) { throw '缺少 npm 安装流程。' }
$installFlow = $source.Substring($installStart, $installEnd - $installStart)
$npmFixtureRoot = Join-Path $env:TEMP ('npm 输出测试 ' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $npmFixtureRoot | Out-Null
try {
    $npmCommand = [pscustomobject]@{ Source = (Join-Path $npmFixtureRoot 'npm.cmd') }
    $modulesRoot = Join-Path $npmFixtureRoot 'node_modules'
    $bridgeRoot = Join-Path $modulesRoot 'mu-agent-bridge'
    New-Item -ItemType Directory -Force $bridgeRoot | Out-Null
    $bridgeCli = Join-Path $bridgeRoot 'dist\src-ts\cli.js'
    [IO.File]::WriteAllText((Join-Path $bridgeRoot 'package.json'), '{"name":"mu-agent-bridge","version":"1.0.71"}')
    foreach ($exitCode in @(0, 23)) {
        $script:setupMessages = @()
        [IO.File]::WriteAllText($npmCommand.Source, "@echo off`r`necho changed 92 packages`r`necho npm warn install-scripts test-warning 1>&2`r`necho warning-details 1>&2`r`nexit /b $exitCode`r`n", [Text.Encoding]::ASCII)
        $installFailed = $false
        try { Invoke-Expression $installFlow }
        catch {
            $installFailed = $true
            if ($exitCode -eq 0) { throw "npm 警告导致成功安装被误判为失败：$($_.Exception.Message)" }
            if ($_.Exception.Message -notmatch '23') { throw 'npm 安装失败没有保留真实退出码。' }
        }
        if ($installFailed -ne ($exitCode -ne 0)) { throw 'npm 安装结果与真实退出码不一致。' }
        $messages = $script:setupMessages -join "`n"
        if ($messages -notmatch 'changed 92 packages' -or $messages -notmatch 'test-warning' -or $messages -notmatch 'warning-details') { throw 'npm 输出没有完整写入详细日志。' }
    }
    # npm 的 latest 尚未同步时，必须自动补装满足安装器要求的核心版本。
    $metadata = Join-Path $bridgeRoot 'package.json'
    $commandLog = Join-Path $npmFixtureRoot 'commands.log'
    $fixture = @'
@echo off
echo %* >> "COMMAND_LOG"
if "%3"=="mu-agent-bridge@1.0.71" (
  echo {"name":"mu-agent-bridge","version":"1.0.71"} > "PACKAGE_JSON"
) else (
  echo {"name":"mu-agent-bridge","version":"1.0.70"} > "PACKAGE_JSON"
)
exit /b 0
'@
    [IO.File]::WriteAllText($npmCommand.Source, $fixture.Replace('COMMAND_LOG', '%~dp0commands.log').Replace('PACKAGE_JSON', '%~dp0node_modules\mu-agent-bridge\package.json').Replace("`n", "`r`n"), [Text.Encoding]::ASCII)
    Invoke-Expression $installFlow
    if ((Read-SetupJsonFile $metadata).version -ne '1.0.71') { throw 'npm 返回旧 latest 后没有自动补装修复版核心。' }
    if ((Get-Content -LiteralPath $commandLog -Raw) -notmatch 'mu-agent-bridge@1.0.71') { throw '没有请求安装最低修复版本。' }
    [IO.File]::WriteAllText($npmCommand.Source, $fixture.Replace('1.0.71', '1.0.70').Replace('COMMAND_LOG', '%~dp0commands.log').Replace('PACKAGE_JSON', '%~dp0node_modules\mu-agent-bridge\package.json').Replace("`n", "`r`n"), [Text.Encoding]::ASCII)
    $failed = $false
    try { Invoke-Expression $installFlow } catch {
        $failed = $true
        if ($_.Exception.Message -notmatch '补装后核心版本仍低于') { throw }
    }
    if (-not $failed) { throw '补装后版本仍旧时不应进入关联步骤。' }

} finally { Remove-Item -LiteralPath $npmFixtureRoot -Recurse -Force }

$previousLocalAppData = $env:LOCALAPPDATA
$previousProgramFiles = $env:ProgramFiles
$previousProgramFilesX86 = ${env:ProgramFiles(x86)}
$previousDshInstallDir = $env:DSH_INSTALL_DIR
$fixtureRoot = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
try {
    $env:LOCALAPPDATA = $fixtureRoot
    $env:ProgramFiles = Join-Path $fixtureRoot 'Program Files'
    ${env:ProgramFiles(x86)} = Join-Path $fixtureRoot 'Program Files (x86)'
    # 只比较夹具版本，避免真机注册表和运行中的客户端参与候选排序。
    function Get-CimInstance { @() }
    function Get-ItemProperty { @() }
    function Get-PSDrive { @() }
    $cases = @(
        @{ Id = 'qwenwork'; Directory = 'QwenWorkCN'; File = 'QwenWorkCN.exe' },
        @{ Id = 'doubao'; Directory = 'Doubao'; File = 'Doubao.exe' },
        @{ Id = 'workbuddy'; Directory = 'WorkBuddy'; File = 'WorkBuddy.exe' },
        @{ Id = 'dsh'; Directory = 'DeepSeek Harness'; File = 'DeepSeek Harness.exe' }
    )
    foreach ($case in $cases) {
        $productRoot = Join-Path $fixtureRoot "Programs\$($case.Directory)"
        $oldVersionDirectory = Join-Path $productRoot '1.3.9-26101801'
        $middleVersionDirectory = Join-Path $productRoot '1.3.10-26101601'
        $latestVersionDirectory = Join-Path $productRoot '1.3.10-26101704'
        New-Item -ItemType Directory -Force $oldVersionDirectory | Out-Null
        New-Item -ItemType Directory -Force $middleVersionDirectory | Out-Null
        New-Item -ItemType Directory -Force $latestVersionDirectory | Out-Null
        $oldExecutable = Join-Path $oldVersionDirectory $case.File
        New-Item -ItemType File -Force $oldExecutable | Out-Null
        New-Item -ItemType File -Force (Join-Path $middleVersionDirectory $case.File) | Out-Null
        $latestExecutable = Join-Path $latestVersionDirectory $case.File
        New-Item -ItemType File -Force $latestExecutable | Out-Null
        [IO.File]::SetLastWriteTimeUtc($oldExecutable, [DateTime]::UtcNow)
        [IO.File]::SetLastWriteTimeUtc($latestExecutable, [DateTime]::UtcNow.AddYears(-1))
        $found = Find-AgentExecutable $case.Id $null
        if ($found -ne $latestExecutable) { throw "未检测到最高版本目录中的客户端：$($case.Id)" }
        $found = Find-AgentExecutable $case.Id $oldExecutable
        if ($found -ne $latestExecutable) { throw "未从旧目录配置更新到最高版本客户端：$($case.Id)" }

        Rename-Item -LiteralPath $oldVersionDirectory -NewName 'release-older'
        Rename-Item -LiteralPath $latestVersionDirectory -NewName 'build-current'
        Remove-Item -LiteralPath $middleVersionDirectory -Recurse -Force
        $oldExecutable = Join-Path $productRoot "release-older\$($case.File)"
        $latestExecutable = Join-Path $productRoot "build-current\$($case.File)"
        [IO.File]::SetLastWriteTimeUtc($oldExecutable, [DateTime]::UtcNow.AddYears(-1))
        [IO.File]::SetLastWriteTimeUtc($latestExecutable, [DateTime]::UtcNow)
        if ((Find-AgentExecutable $case.Id $null) -ne $latestExecutable) { throw "未检测到任意目录名称的客户端：$($case.Id)" }
        if ((Find-AgentExecutable $case.Id $oldExecutable) -ne $latestExecutable) { throw "未从任意目录名称的旧配置更新客户端：$($case.Id)" }
        if ((Find-AgentExecutable $case.Id (Join-Path $productRoot "missing\$($case.File)")) -ne $latestExecutable) { throw "旧配置文件已删除时未重新检测客户端：$($case.Id)" }
    }
    $workbuddyAiRoot = Join-Path $fixtureRoot 'Programs\WorkBuddyAI'
    New-Item -ItemType Directory -Force $workbuddyAiRoot | Out-Null
    $workbuddyAiExecutable = Join-Path $workbuddyAiRoot 'WorkBuddyAI.exe'
    New-Item -ItemType File -Force $workbuddyAiExecutable | Out-Null
    if ((Find-AgentExecutable 'workbuddy' $null) -ne $workbuddyAiExecutable) { throw '未识别 WorkBuddyAI.exe 客户端。' }
    function Invoke-RestMethod { param($Uri, $TimeoutSec) return @{ executablePath = '' } }
    foreach ($case in $cases) {
        if (-not (Test-AgentInstalled $case.Id 51111 @())) { throw "客户端安装检测未识别版本目录：$($case.Id)" }
    }
    function Invoke-RestMethod { param($Uri, $TimeoutSec) return @{ executablePath = '' } }
    function Find-AgentExecutable { return $null }
    if (Test-AgentInstalled 'dsh' 51111 @(@{ id = 'dsh'; available = $false; reason = '插件未就绪' })) { throw 'DSH 插件未就绪但桌面程序不存在时被误判为已安装。' }
    if (Test-AgentInstalled 'dsh' 51111 @(@{ id = 'dsh'; available = $true; reason = '' })) { throw 'DSH 插件已就绪但桌面程序不存在时被误判为已安装。' }
    $downloadList = @(Get-AgentDownloadList @('workbuddy'))
    if (($downloadList | Where-Object Id -eq 'workbuddy').Installed -ne $true) { throw '下载列表没有显示已安装的 WorkBuddy 名称状态。' }
    if (($downloadList | Where-Object Id -eq 'dsh').Installed -ne $false) { throw '下载列表没有显示缺失的 DSH 名称状态。' }
    if (($downloadList.Name -join ',') -ne '千问办公,豆包,WorkBuddy,DeepSeek Harness（DSH）') { throw '下载列表没有完整显示四个办公客户端名称。' }
    if (($downloadList | Where-Object Id -eq 'doubao').Url -ne 'https://www.doubao.com/download') { throw '豆包入口没有指向官方桌面客户端下载页。' }
    if (($downloadList | Where-Object Id -eq 'dsh').Url -ne 'https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe') { throw 'DSH 入口没有指向官方最新版 Windows 安装包。' }
}
finally {
    Remove-Item Function:\Get-CimInstance, Function:\Get-ItemProperty, Function:\Get-PSDrive
    $env:LOCALAPPDATA = $previousLocalAppData
    $env:ProgramFiles = $previousProgramFiles
    ${env:ProgramFiles(x86)} = $previousProgramFilesX86
    $env:DSH_INSTALL_DIR = $previousDshInstallDir
    Remove-Item -LiteralPath $fixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$cli = 'C:\Users\molian\node_modules\mu-agent-bridge\dist\src-ts\cli.js'
$doubled = $cli.Replace('\', '\\')
$script:unpackedRoot = Join-Path $env:TEMP ('mab-unpacked-' + [guid]::NewGuid().ToString('N'))
$script:unpackedCli = Join-Path $script:unpackedRoot 'package\dist\src-ts\cli.js'
$script:unrelatedCli = Join-Path $script:unpackedRoot 'other\dist\src-ts\cli.js'
foreach ($entry in @(@{ Cli = $script:unpackedCli; Name = 'mu-agent-bridge' }, @{ Cli = $script:unrelatedCli; Name = 'other-app' })) {
    New-Item -ItemType Directory -Force (Split-Path $entry.Cli) | Out-Null
    New-Item -ItemType File -Force $entry.Cli | Out-Null
    $packageRoot = Split-Path (Split-Path (Split-Path $entry.Cli -Parent) -Parent) -Parent
    @{ name = $entry.Name; version = '1.0.66' } | ConvertTo-Json | Set-Content (Join-Path $packageRoot 'package.json') -Encoding UTF8
}
function Get-CimInstance {
    @(
        @{ ProcessId = 11; CommandLine = "node.exe `"$doubled`" start" },
        @{ ProcessId = 12; CommandLine = "node.exe `"$cli`" --serve" },
        @{ ProcessId = 13; CommandLine = "node.exe `"$cli`" stop" },
        @{ ProcessId = 14; CommandLine = 'node.exe C:\other\cli.js start' },
        @{ ProcessId = 15; CommandLine = 'node.exe C:\workbuddy\server.js' },
        @{ ProcessId = 16; CommandLine = "node.exe -e `"$cli start`"" },
        @{ ProcessId = 17; CommandLine = "node.exe `"$cli.backup`" start" },
        @{ ProcessId = 18; CommandLine = $null },
        @{ ProcessId = 19; CommandLine = "node.exe `"$script:unpackedCli`" start" },
        @{ ProcessId = 20; CommandLine = "node.exe `"$script:unrelatedCli`" start" }
    ) | ForEach-Object { [pscustomobject]$_ }
}
# 模拟强杀返回后进程延迟退出，以及首次强杀未生效的情况。
$script:stopped = @()
$script:forced = @()
$script:waited = @()
$script:killMode = 'delayed'
$script:daemonProcesses = @{}
function Get-ScheduledTask { return $null }
function Get-Process {
    param([int]$Id)
    $item = $script:daemonProcesses[$Id]
    if ($item -and -not $item.HasExited) { return $item }
}
function Wait-Process {
    param([int]$Id, [object]$InputObject, [int]$Timeout)
    if ($Timeout -le 0) { throw '未设置进程退出等待上限。' }
    if (-not $InputObject) { $InputObject = $script:daemonProcesses[$Id] }
    $script:waited += $InputObject.Id
    if ($script:killMode -eq 'delayed') { $InputObject.HasExited = $true }
}
function Stop-Process {
    param([int]$Id, [object]$InputObject, [switch]$Force)
    if (-not $Force) { throw '残留后台未被强制结束。' }
    if ($script:killMode -eq 'blocked') { throw '模拟无权结束进程' }
    if (-not $InputObject) { $InputObject = $script:daemonProcesses[$Id] }
    $script:forced += $InputObject.Id
    $InputObject.HasExited = $true
}
function taskkill.exe {
    if ($args -contains '/T') { throw '关闭后台时不应关闭桌面子进程。' }
    $processId = [int]$args[1]
    $script:stopped += $processId
    $global:LASTEXITCODE = 0
    if ($script:killMode -eq 'gone') {
        $script:daemonProcesses[$processId].HasExited = $true
        $global:LASTEXITCODE = 128
    }
    if ($script:killMode -eq 'fallback') { throw '模拟 taskkill 失败' }
}
foreach ($mode in @('delayed', 'fallback', 'gone')) {
    $script:killMode = $mode
    $script:stopped = @(); $script:forced = @(); $script:waited = @()
    $script:daemonProcesses = @{ 11 = [pscustomobject]@{ Id = 11; HasExited = $false }; 12 = [pscustomobject]@{ Id = 12; HasExited = $false }; 19 = [pscustomobject]@{ Id = 19; HasExited = $false } }
    Stop-BridgeDaemons $cli
    if (($script:stopped -join ',') -ne '11,12,19') { throw '旧后台筛选结果错误。' }
    if ($script:OldBridgeRoots -contains (Split-Path (Split-Path (Split-Path $script:unpackedCli -Parent) -Parent) -Parent)) { throw '停止旧测试后台不应删除用户测试目录。' }
    if ($script:daemonProcesses[19].HasExited -ne $true) { throw '旧解包目录后台没有结束。' }
    if ($script:daemonProcesses[11].HasExited -ne $true -or $script:daemonProcesses[12].HasExited -ne $true) { throw "旧后台尚未退出就继续安装：$mode" }
    if ($mode -eq 'delayed' -and ($script:waited -join ',') -ne '11,12,19') { throw '首次强杀后没有等待退出。' }
    if ($mode -eq 'fallback' -and ($script:forced -join ',') -ne '11,12,19') { throw '首次强杀失败后没有自动补充强杀。' }
    if ($mode -ne 'fallback' -and $script:forced.Count) { throw '已退出进程不应再次强杀。' }
}
$script:killMode = 'blocked'
$script:daemonProcesses = @{ 11 = [pscustomobject]@{ Id = 11; HasExited = $false } }
$failed = $false
try { Stop-BridgeDaemons $cli } catch { $failed = $true }
if (-not $failed) { throw '确实无法结束旧后台时不应继续删除安装目录。' }
Remove-Item Function:Get-Process, Function:Wait-Process, Function:Stop-Process, Function:Get-ScheduledTask
Remove-Item -LiteralPath $script:unpackedRoot -Recurse -Force

# 原任务权限不足时需提权修正旧入口，不能继续保留旧版启动路径。
$script:BridgeTask = [pscustomobject]@{ Settings = [pscustomobject]@{ Enabled = $true } }
function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) return [pscustomobject]@{} }
function Set-ScheduledTask { throw '拒绝访问' }
function Enable-ScheduledTask { throw '拒绝访问' }
$script:repairCalls = 0
$script:repairExit = 0
function Start-Process {
    param($FilePath, [string[]]$ArgumentList, $Verb, [switch]$Wait, [switch]$PassThru)
    if ($Verb -ne 'RunAs' -or -not $Wait -or -not $PassThru) { throw '计划任务修正未请求提权并等待结果。' }
    $script:repairCalls++
    $encoded = ($ArgumentList -join ' ') -split ' ' | Select-Object -Last 1
    $repair = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
    $repairErrors = $null; $repairTokens = $null
    [void][Management.Automation.Language.Parser]::ParseInput($repair, [ref]$repairTokens, [ref]$repairErrors)
    if ($repairErrors.Count -or $repair -notmatch 'Set-ScheduledTask' -or $repair -notmatch 'Enable-ScheduledTask') { throw '提权任务脚本无效。' }
    return [pscustomobject]@{ ExitCode = $script:repairExit }
}
$script:setupMessages = @()
Update-MabScheduledTask 'C:\node.exe' $cli
if ($script:repairCalls -ne 1) { throw '计划任务更新失败后没有提权修正旧入口。' }
$script:repairExit = 1
$failed = $false
try { Update-MabScheduledTask 'C:\node.exe' $cli } catch { $failed = $true }
if (-not $failed) { throw '旧启动任务未修正时不应继续安装。' }
Remove-Item Function:Start-Process
$script:BridgeTask = $null

$script:failure = $false
function Invoke-RestMethod {
    param($Method, $Uri, $ContentType, $Body, $TimeoutSec)
    if ($Uri -ne 'http://127.0.0.1:51111/api/plugins/aun/commands') { throw "请求了错误的后台：$Uri" }
    if ($Method -ne 'Post' -or $ContentType -notmatch 'charset=utf-8') { throw '请求方法或编码错误。' }
    $request = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json
    if ($request.protocolVersion -ne 1 -or ($request.argv -join ',') -ne 'bind,test.agentid.cn,workbuddy') { throw 'AUN 命令参数错误。' }
    if ($script:failure) {
        $record = New-Object Management.Automation.ErrorRecord ([Exception]'HTTP 400'), 'TestHttpError', 'InvalidOperation', $null
        $record.ErrorDetails = New-Object Management.Automation.ErrorDetails '{"ok":false,"message":"目标 Agent 不存在或尚未就绪"}'
        throw $record
    }
    return @{ ok = $true; data = @{ aid = 'test.agentid.cn'; agent = 'workbuddy' } }
}
$result = Invoke-AunCommand @('bind', 'test.agentid.cn', 'workbuddy') 51111
if (-not $result.ok -or $result.data.agent -ne 'workbuddy') { throw 'AUN 命令结果错误。' }
$script:failure = $true
$failed = $false
try { Invoke-AunCommand @('bind', 'test.agentid.cn', 'workbuddy') 51111 | Out-Null }
catch {
    $failed = $true
    if ($_.Exception.Message -notmatch '目标 Agent 不存在或尚未就绪' -or $_.Exception.Message -notmatch '51111') { throw '中文错误或请求端口丢失。' }
}
if (-not $failed) { throw 'HTTP 失败被错误标记为成功。' }

# 地址文件仍指向旧进程时继续等待，并等待本次进程的 AUN 插件就绪。
$start = $source.IndexOf("    Write-SetupLog '步骤：启动桥接后台。'")
$end = $source.IndexOf('    $list = Invoke-AunCommand', $start)
if ($start -lt 0 -or $end -lt 0) { throw '未找到后台启动逻辑。' }
function Get-Command { [pscustomobject]@{ Source = 'C:\node.exe' } }
function Start-Process { [pscustomobject]@{ Id = 301 } }
$bridgeCli = 'C:\Users\molian\node_modules\mu-agent-bridge\dist\src-ts\cli.js'
$script:addressReads = 0
function Read-SetupJsonFile {
    param([string]$Path)
    $script:addressReads++
    $json = if ($script:addressReads -eq 1) { '{"pid":999,"port":50000}' } else { '{"pid":301,"port":51111}' }
    return ConvertFrom-Json -InputObject $json
}
$script:healthReads = 0
function Invoke-RestMethod {
    param($Uri)
    if ($Uri -ne 'http://127.0.0.1:51111/api/plugins') { throw '查询了旧进程的状态。' }
    $script:healthReads++
    $status = if ($script:healthReads -eq 1) { 'starting' } else { 'ready' }
    return @{ plugins = @(@{ id = 'aun'; status = $status }) }
}
function Start-Sleep { }
Invoke-Expression $source.Substring($start, $end - $start)
if ($port -ne 51111 -or $script:addressReads -ne 3 -or $script:healthReads -ne 2) { throw '后台等待逻辑没有忽略旧进程或未等待 AUN 就绪。' }

$script:aidChoice = '1'
$script:aidChoiceReads = 0
$script:promptIndex = 0
function Read-Host {
    param([string]$Prompt)
    $script:aidChoiceReads++
    return $script:aidChoice
}
function Read-Value {
    param([string]$Prompt)
    $value = $script:promptValues[$script:promptIndex]
    $script:promptIndex++
    return $value
}
$script:createAttempts = @()
$script:conflictAid = 'taken.agentid.cn'
$script:failOtherCreate = $false
function Invoke-AunCommand {
    param([string[]]$Arguments, [int]$Port)
    if ($Arguments[0] -ne 'create') { throw '测试中收到非预期 AUN 命令。' }
    $script:createAttempts += $Arguments[1]
    if ($script:failOtherCreate) { throw 'Owner AID 格式无效。' }
    if ($Arguments[1] -eq $script:conflictAid) { throw 'AUN 命令失败：IdentityConflictError: AID 已在服务器注册。' }
    return @{ ok = $true }
}
$localAid = Resolve-SetupAid @{ data = @{ aids = @('local.agentid.cn') } } 51111
if ($localAid -ne 'local.agentid.cn' -or $script:aidChoiceReads -ne 0 -or $script:promptIndex -ne 0 -or $script:createAttempts.Count -ne 0) { throw '本机已有 AID 未被自动复用。' }

$script:aidChoice = ''
$script:promptValues = @('taken.agentid.cn', 'owner.agentid.cn', 'new.agentid.cn', 'owner.agentid.cn')
$script:promptIndex = 0
$script:createAttempts = @()
$selectedAid = Resolve-SetupAid @{ data = @{ aids = @() } } 51111
if ($selectedAid -ne 'new.agentid.cn' -or ($script:createAttempts -join ',') -ne 'taken.agentid.cn,new.agentid.cn') { throw '远端 AID 冲突后没有返回输入步骤。' }

$script:promptValues = @('invalid.agentid.cn', 'owner.agentid.cn')
$script:promptIndex = 0
$script:failOtherCreate = $true
$failed = $false
try { Resolve-SetupAid @{ data = @{ aids = @() } } 51111 | Out-Null }
catch { $failed = $_.Exception.Message -match 'Owner AID 格式无效' }
if (-not $failed) { throw '非重名创建错误没有保留并返回。' }

$script:failOtherCreate = $false
$script:promptIndex = 0
$script:promptValues = @('local.agentid.cn', 'another.agentid.cn', 'owner.agentid.cn')
$script:createAttempts = @()
$selectedAid = Resolve-SetupAid @{ data = @{ aids = @('local.agentid.cn') } } 51111 -ExcludedAids @('local.agentid.cn')
if ($selectedAid -ne 'another.agentid.cn' -or ($script:createAttempts -join ',') -ne 'another.agentid.cn' -or $script:promptIndex -ne 3) { throw '继续关联时复用了已绑定的 AID 或错误读取了 Owner。' }
$script:promptIndex = 0
$selectedAid = Resolve-SetupAid @{ data = @{ aids = @('local.agentid.cn', 'another.agentid.cn') } } 51111 -ExcludedAids @('local.agentid.cn')
if ($selectedAid -ne 'another.agentid.cn' -or $script:promptIndex -ne 0) { throw '没有自动加载剩余可用的 AID。' }

# 在实际配置流程中隔离验证会话，且单个客户端失败后仍能继续配置下一个客户端。
$start = $source.IndexOf('    $remainingAgents = @($readyAgents)')
$end = $source.LastIndexOf("`n}`ncatch {")
if ($start -lt 0 -or $end -le $start) { throw '缺少多客户端连续关联流程。' }
$bindingFlow = $source.Substring($start, $end - $start)
$bindingFlow = $bindingFlow.Replace('$usedAids = @()', "`$usedAids = @('first.agentid.cn')")
function Initialize-WorkbuddyCdp { }
function Find-AgentExecutable { return $null }
$script:verificationSessions = @()
function Invoke-RestMethod {
    param($Method, $Uri, $ContentType, $Body, $TimeoutSec, $Headers)
    if ($Uri -match '/v1/chat/completions$') {
        $session = $Headers['x-evolcore-session-id']
        if (-not $session -or $script:verificationSessions -contains $session) { throw '安装验证没有使用独立的新会话。' }
        $script:verificationSessions += $session
        if ($script:failFirstVerification -and $Uri -match '/workbuddy/') { throw '模拟 WorkBuddy 验证失败' }
        return @{ choices = @(@{ message = @{ content = '安装验证成功' } }) }
    }
    if ($Uri -match '/api/plugins/aun/identities$') { return @{ bindings = $script:testBindings } }
    if ($Uri -match '/api/plugins/([^/]+)/aid$') {
        $agentId = $Matches[1]
        $request = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json
        $script:testBindings[$request.aid] = $agentId
        return @{ ok = $true }
    }
    if ($Uri -match '/api/plugins$') { return @{ plugins = @(@{ id = 'workbuddy'; status = 'ready' }, @{ id = 'qwenwork'; status = 'ready' }) } }
    if ($Uri -match '/api/plugins/([^/]+)/config$') {
        $id = $Matches[1]
        $identity = @($script:testBindings.Keys | Where-Object { $script:testBindings[$_] -eq $id }) | Select-Object -First 1
        return @{ aid = $identity }
    }
    return @{}
}
function Invoke-AunCommand {
    param([string[]]$Arguments, [int]$Port)
    if ($Arguments[0] -eq 'list') { return @{ data = @{ aids = @('first.agentid.cn', 'second.agentid.cn'); bindings = $script:testBindings } } }
    if ($Arguments[0] -ne 'bind') { throw '非预期命令。' }
    $script:testBindings[$Arguments[1]] = $Arguments[2]
    return @{ ok = $true }
}
function Resolve-SetupAid {
    param($ListResult, $Port, $ExcludedAids)
    if ($ExcludedAids -notcontains 'first.agentid.cn') { throw '继续配置时未排除刚关联的 AID。' }
    return 'second.agentid.cn'
}
function Read-Value { return '1' }
function Read-Host { return 'YES' }
foreach ($failFirst in @($false, $true)) {
    $script:failFirstVerification = $failFirst
    $script:testBindings = @{}
    $readyAgents = @(@{ id = 'workbuddy'; displayName = 'WorkBuddy' }, @{ id = 'qwenwork'; displayName = '千问办公' })
    $aid = 'first.agentid.cn'
    $port = 51111
    $caught = $false
    try { Invoke-Expression $bindingFlow }
    catch {
        $caught = $true
        if (-not $failFirst -or $_.Exception.Message -notmatch '验证未完成') { throw }
    }
    if ($caught -ne $failFirst) { throw '安装结果没有反映验证失败。' }
    if ($script:testBindings['first.agentid.cn'] -ne 'workbuddy' -or $script:testBindings['second.agentid.cn'] -ne 'qwenwork') { throw '多个客户端未分别关联不同的 AID。' }
}
if ($script:verificationSessions.Count -ne 4) { throw '重复运行或失败后没有继续验证其它客户端。' }
if ($source -notmatch 'Group-Object Agent') { throw '关联计划没有拒绝同一办公客户端重复分配。' }
'Windows 安装向导回归验证通过。'

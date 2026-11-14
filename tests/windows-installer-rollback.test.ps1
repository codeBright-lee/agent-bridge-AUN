# 只提取恢复函数；真实文件夹夹具与计划任务替身均不触碰在线服务。
$ErrorActionPreference = 'Stop'
$setupPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\setup.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($setupPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Restore-BridgeMigration' }, $true)
Invoke-Expression $definition.Extent.Text
function Write-SetupLog { param($Message) }
$root = Join-Path $env:TEMP ('mab-rollback-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $root | Out-Null
try {
    $script:BridgeMigrationComplete = $false
    $script:BridgeMigrationInstalling = $true
    $script:BridgeMigrationNewRoot = Join-Path $root 'daemon'
    $shim = Join-Path $root 'mab.cmd'
    $daemonBackup = $script:BridgeMigrationNewRoot + '.backup'
    $shimBackup = $shim + '.backup'
    New-Item -ItemType Directory $script:BridgeMigrationNewRoot, $daemonBackup | Out-Null
    [IO.File]::WriteAllText((Join-Path $daemonBackup 'old.txt'), '旧后台')
    [IO.File]::WriteAllText($shimBackup, '旧命令')
    $script:BridgeMigrationBackups = @(@{Path=$shim; Backup=$shimBackup}, @{Path=$script:BridgeMigrationNewRoot; Backup=$daemonBackup})
    $script:BridgeTask = $null
    $script:failMove = $true
    function Move-Item {
        param($LiteralPath, $Destination, $ErrorAction)
        if ($script:failMove -and $LiteralPath -eq $shimBackup) { throw '模拟中途文件占用' }
        Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination -ErrorAction Stop
    }
    $failed = $false
    try { Restore-BridgeMigration } catch { $failed = $_.Exception.Message -match '模拟中途文件占用' }
    if (-not $failed) { throw '没有触发恢复中途失败。' }
    $script:failMove = $false
    Restore-BridgeMigration
    if (-not (Test-Path -LiteralPath (Join-Path $script:BridgeMigrationNewRoot 'old.txt'))) { throw '重复恢复误删了已经恢复的旧后台。' }
    if ([IO.File]::ReadAllText($shim) -ne '旧命令' -or $script:BridgeMigrationBackups.Count) { throw '备份没有逐项恢复并消费。' }
    Remove-Item Function:Move-Item

    # 更新被拒绝时任务没有变化，恢复不能再次要求注册权限。
    $script:BridgeTask = [pscustomobject]@{Settings=[pscustomobject]@{Enabled=$true}}
    $script:BridgeTaskXml = '<Task>旧入口</Task>'
    $script:started = 0
    function Export-ScheduledTask { param($TaskName) return $script:BridgeTaskXml }
    function Register-ScheduledTask { throw '未改变的任务不应重新注册' }
    function Start-ScheduledTask { param($TaskName) $script:started++ }
    Restore-BridgeMigration
    if ($script:started -ne 1) { throw '原任务没有恢复启动。' }
    # 任务已改变且直接恢复无权时，使用与更新相同的提权路径。
    $script:BridgeTask = [pscustomobject]@{Settings=[pscustomobject]@{Enabled=$true}}
    function Export-ScheduledTask { param($TaskName) return '<Task>新入口</Task>' }
    $script:elevations = 0
    function Start-Process {
        param($FilePath, $ArgumentList, $Verb, [switch]$Wait, [switch]$PassThru, $ErrorAction)
        if ($Verb -ne 'RunAs' -or -not $Wait -or -not $PassThru) { throw '恢复任务未等待管理员授权结果。' }
        $encoded = ($ArgumentList -split ' ')[-1]
        $repair = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
        if ($repair -notmatch 'Register-ScheduledTask') { throw '提权脚本没有恢复原任务。' }
        $script:elevations++
        return [pscustomobject]@{ExitCode=0}
    }
    Restore-BridgeMigration
    if ($script:elevations -ne 1 -or $script:started -ne 2) { throw '受保护任务没有提权恢复后启动。' }
    'Windows 安装回滚重试验证通过。' 
} finally { Microsoft.PowerShell.Management\Remove-Item -LiteralPath $root -Recurse -Force }

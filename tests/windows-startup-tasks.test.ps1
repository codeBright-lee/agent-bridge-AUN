# 仅以替身验证计划任务迁移，不登记或删除本机任务。
$ErrorActionPreference = 'Stop'
$repository = Split-Path $PSScriptRoot -Parent
$env:USERPROFILE = Join-Path $env:TEMP ('aba-startup-fixture-' + [guid]::NewGuid().ToString('N'))
. (Join-Path $repository 'installer\uninstall.ps1') -LibraryOnly
$script:foreign = $false
$script:absent = $false
$script:legacyAction = $null
function Get-ScheduledTask {
    param($TaskName, $ErrorAction)
    if ($script:absent) { return }
    $actions = @([pscustomobject]@{ Execute = 'node.exe'; Arguments = '"C:\fixture\node_modules\agent-bridge-aun\dist\src-ts\cli.js" start' })
    if ($script:legacyAction) { $actions = @($script:legacyAction) }
    if ($script:foreign -and $TaskName -eq 'mab') { $actions += [pscustomobject]@{ Execute = 'other.exe'; Arguments = '' } }
    return [pscustomobject]@{ Actions = $actions }
}
$tasks = @(Get-BridgeStartupTasks -Strict)
if (($tasks.Name -join ',') -ne 'aba,mab') { throw '未同时发现新旧启动任务。' }
$script:foreign = $true
$failed = $false
try { Get-BridgeStartupTasks -Strict | Out-Null } catch { $failed = $_.Exception.Message -match '不属于' }
if (-not $failed) { throw '安装时没有阻止修改混有其它入口的任务。' }
if ((@(Get-BridgeStartupTasks).Name -join ',') -ne 'aba') { throw '卸载扫描没有保留其它程序的任务。' }
$script:foreign = $false
try {
    $scriptFile = Join-Path $env:USERPROFILE 'start-aba.ps1'
    $node = Join-Path $env:USERPROFILE 'runtime\node.exe'
    $package = Join-Path $env:USERPROFILE 'node_modules\agent-bridge-aun'
    $cli = Join-Path $package 'dist\src-ts\cli.js'
    New-Item -ItemType Directory -Force (Split-Path $node -Parent), (Split-Path $cli -Parent), (Join-Path $env:USERPROFILE '.agent-bridge') | Out-Null
    [IO.File]::WriteAllText($node, '仅核验路径，不执行')
    [IO.File]::WriteAllText($cli, '仅核验路径，不执行')
    [IO.File]::WriteAllText((Join-Path $package 'package.json'), '{"name":"agent-bridge-aun","version":"1.0.123"}')
    [IO.File]::WriteAllText((Join-Path $env:USERPROFILE '.agent-bridge\paths.json'), (@{ node = $node; cli = $cli } | ConvertTo-Json))
    $command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{0}" -Run' -f $scriptFile
    if ((Get-MabCli $command) -ne $cli) { throw '未识别已删除脚本的遗留后台启动任务。' }
    $script:legacyAction = [pscustomobject]@{ Execute = 'powershell.exe'; Arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Run' -f $scriptFile }
    if ((@(Get-BridgeStartupTasks -Strict).Name -join ',') -ne 'aba,mab') { throw '安装扫描没有识别新旧名称的遗留 PowerShell 任务。' }
    [IO.File]::WriteAllText($scriptFile, '不执行或解析旧脚本')
    if ((Get-MabCli $command) -ne $cli) { throw '任务迁移不应依赖旧脚本内容。' }
    if (Get-MabCli ($command.Replace('start-aba.ps1', '其它程序.ps1'))) { throw '不应迁移其它程序的任务。' }
    if (Get-MabCli ($command.Replace('-ExecutionPolicy Bypass ', ''))) { throw '不应迁移参数与固定旧入口不符的任务。' }
    [IO.File]::WriteAllText((Join-Path $package 'package.json'), '{"name":"其它程序"}')
    if (Get-MabCli $command) { throw '旧路径清单指向其它包时未保留任务。' }
    [IO.File]::WriteAllText((Join-Path $package 'package.json'), '{"name":"agent-bridge-aun","version":"1.0.123"}')
    Remove-Item -LiteralPath $node
    New-Item -ItemType Directory $node | Out-Null
    if (Get-MabCli $command) { throw '同名目录不能代替 Node 程序。' }
    Remove-Item -LiteralPath $node
    [IO.File]::WriteAllText($node, '仅核验路径，不执行')
    Remove-Item -LiteralPath $cli
    New-Item -ItemType Directory $cli | Out-Null
    if (Get-MabCli $command) { throw '同名目录不能代替后台入口。' }
} finally { $script:legacyAction = $null; Remove-Item -LiteralPath $env:USERPROFILE -Recurse -Force }
$script:absent = $true
function Get-CimInstance { return @() }
$plan = New-BridgeUninstallPlan -StopOnly
if ($plan.Tasks.Count -ne 0) { throw '没有计划任务时不应生成空名称或申请管理员授权。' }
$script:absent = $false
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $repository 'installer\setup.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Update-BridgeScheduledTask' }, $true)
Invoke-Expression $definition.Extent.Text
function Write-SetupLog { param($Message) }
$script:BridgeTasks = @([pscustomobject]@{ Name = 'mab'; Xml = '<Task><Actions><Exec><Command>node.exe</Command><Arguments>"old.js" start</Arguments><WorkingDirectory>C:\old</WorkingDirectory></Exec></Actions></Task>' })
$script:registered = @(); $script:removed = @()
function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force, $ErrorAction) $script:registered += [pscustomobject]@{ Name = $TaskName; Xml = $Xml } }
function Unregister-ScheduledTask { param($TaskName, $Confirm, $ErrorAction) $script:removed += $TaskName }
Update-BridgeScheduledTask 'C:\node.exe' 'C:\fixture\dist\src-ts\cli.js'
if ($script:registered.Count -ne 1 -or $script:registered[0].Name -ne 'aba' -or ($script:removed -join ',') -ne 'mab') { throw '没有先登记 aba 再移除旧 mab 任务。' }
$xml = [xml]$script:registered[0].Xml
if ($xml.Task.Actions.Exec.Command -ne 'C:\node.exe' -or $xml.Task.Actions.Exec.Arguments -ne '"C:\fixture\dist\src-ts\cli.js" start') { throw '迁移后的后台入口错误。' }
$script:elevations = 0
function Register-ScheduledTask { throw '模拟拒绝访问' }
function Start-Process {
    param($FilePath, $ArgumentList, $Verb, [switch]$Wait, [switch]$PassThru, $ErrorAction)
    if ($Verb -ne 'RunAs' -or -not $Wait -or -not $PassThru) { throw '未等待管理员授权结果。' }
    $command = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String(($ArgumentList -split ' ')[-1]))
    if ($command -notmatch 'Register-ScheduledTask.*aba' -or $command -notmatch 'Unregister-ScheduledTask.*mab') { throw '未将新旧任务修改合并为一次授权。' }
    $script:elevations++
    return [pscustomobject]@{ ExitCode = 0 }
}
Update-BridgeScheduledTask 'C:\node.exe' 'C:\fixture\dist\src-ts\cli.js'
if ($script:elevations -ne 1) { throw '权限不足时没有只请求一次授权。' }
'Windows 新旧启动任务归属核验与单次授权迁移验证通过。'

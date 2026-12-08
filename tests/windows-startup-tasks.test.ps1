# 仅以替身验证计划任务迁移，不登记或删除本机任务。
$ErrorActionPreference = 'Stop'
$repository = Split-Path $PSScriptRoot -Parent
$env:USERPROFILE = Join-Path $env:TEMP ('aba-startup-fixture-' + [guid]::NewGuid().ToString('N'))
. (Join-Path $repository 'installer\uninstall.ps1') -LibraryOnly
$script:foreign = $false
$script:absent = $false
function Get-ScheduledTask {
    param($TaskName, $ErrorAction)
    if ($script:absent) { return }
    $actions = @([pscustomobject]@{ Execute = 'node.exe'; Arguments = '"C:\fixture\node_modules\agent-bridge-aun\dist\src-ts\cli.js" start' })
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

# 为已有桥接后台任务启用异常退出后的自动重启；不修改启动命令和身份配置。
param([string]$TaskName = 'mab')

$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName $TaskName
$backupRoot = Join-Path $env:LOCALAPPDATA 'agent-bridge-aun\task-backups'
New-Item -ItemType Directory -Force $backupRoot | Out-Null
$backup = Join-Path $backupRoot ("{0}-{1}.xml" -f $task.TaskName, (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
Export-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath | Set-Content -LiteralPath $backup -Encoding UTF8

$settings = $task.Settings
$settings.ExecutionTimeLimit = 'PT0S'
$settings.RestartCount = 999
$settings.RestartInterval = 'PT1M'
$settings.StartWhenAvailable = $true
$settings.DisallowStartIfOnBatteries = $false
$settings.StopIfGoingOnBatteries = $false
$settings.MultipleInstances = 2 # 已运行时忽略重复启动，避免多个后台抢占端口。
Set-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath
Write-Output "已启用后台异常恢复：失败后每分钟重启，最多重试 999 次，不限制单次运行时长。"
Write-Output "原任务定义已保存到：$backup"

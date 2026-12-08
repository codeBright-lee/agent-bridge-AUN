param([switch]$Run)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:USERPROFILE '.agent-bridge'
$legacyRoot = Join-Path $env:USERPROFILE '.mab'
New-Item -ItemType Directory -Force $root | Out-Null
if (Test-Path -LiteralPath $legacyRoot) {
  if ((Get-Item -LiteralPath $legacyRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "旧安装配置目录是链接，未迁移：$legacyRoot" }
  foreach ($entry in @(Get-ChildItem -LiteralPath $legacyRoot -Force)) {
    $target = Join-Path $root $entry.Name
    if (-not (Test-Path -LiteralPath $target)) { Move-Item -LiteralPath $entry.FullName -Destination $target -ErrorAction Stop; continue }
    if (-not $entry.PSIsContainer -and -not (Get-Item -LiteralPath $target -Force).PSIsContainer -and (Get-FileHash -LiteralPath $entry.FullName).Hash -eq (Get-FileHash -LiteralPath $target).Hash) { Remove-Item -LiteralPath $entry.FullName -Force; continue }
    $conflicts = Join-Path $root 'migration-conflicts\legacy-mab'
    New-Item -ItemType Directory -Force $conflicts | Out-Null
    $backup = Join-Path $conflicts $entry.Name
    if (Test-Path -LiteralPath $backup) { $backup += '.' + [guid]::NewGuid().ToString('N') }
    Move-Item -LiteralPath $entry.FullName -Destination $backup -ErrorAction Stop
  }
  Remove-Item -LiteralPath $legacyRoot -Force -ErrorAction Stop
  if (Test-Path -LiteralPath $legacyRoot) { throw "旧安装配置目录删除失败，迁移未完成：$legacyRoot" }
}
$tokenFile = Join-Path $root 'token.txt'
if (-not (Test-Path $tokenFile)) { [guid]::NewGuid().ToString('N') | Set-Content -Path $tokenFile -NoNewline }
$pathsFile = Join-Path $root 'paths.json'

function Find-MabCli {
  $globalRoot = (npm root -g).Trim()
  foreach ($packageName in @('agent-bridge-aun', 'mu-agent-daemon', 'mu-agent-bridge')) {
    $candidate = Join-Path $globalRoot ($packageName + '\dist\src-ts\cli.js')
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  throw '请先安装 agent-bridge-aun npm 包'
}

if ($Run) {
  try {
    $cli = Find-MabCli
    $paths = @{ node = (Get-Command node.exe).Source; cli = $cli }
    $paths | ConvertTo-Json | Set-Content $pathsFile
    $env:AGENT_BRIDGE_HOST = '0.0.0.0'
    $env:AGENT_BRIDGE_PORT = '26107'
    $env:AGENT_BRIDGE_TOKEN = (Get-Content $tokenFile -Raw).Trim()
    $daemonLog = Join-Path $root 'daemon.log'
    $errorLog = Join-Path $root 'daemon-error.log'
    # 版本比较、升级、健康检查与失败回滚统一由核心入口负责。
    $daemon = Start-Process -FilePath $paths.node -ArgumentList @("`"$($paths.cli)`"", 'start') -PassThru -Wait -WindowStyle Hidden -RedirectStandardOutput $daemonLog -RedirectStandardError $errorLog
    exit $daemon.ExitCode
  } catch {
    $_ | Out-String | Add-Content (Join-Path $root 'startup-error.log')
    exit 1
  }
}

$cli = Find-MabCli
@{ node = (Get-Command node.exe).Source; cli = $cli } | ConvertTo-Json | Set-Content $pathsFile
$script = $MyInvocation.MyCommand.Path
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -Run"
$account = (whoami).Trim()
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Highest
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([timespan]::Zero)
Register-ScheduledTask -TaskName 'aba' -Action $action -Principal $principal -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'aba'
Write-Host 'aba 已提交到计划任务'
Write-Host '管理页面：http://127.0.0.1:26107/abweb/'
Write-Host "令牌位置：$tokenFile"

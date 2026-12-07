param([switch]$Run)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:USERPROFILE '.mab'
New-Item -ItemType Directory -Force $root | Out-Null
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
Register-ScheduledTask -TaskName 'mab' -Action $action -Principal $principal -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'mab'
Write-Host 'mab 已提交到计划任务'
Write-Host '管理页面：http://127.0.0.1:26107/abweb/'
Write-Host "令牌位置：$tokenFile"

param([switch]$Run)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:USERPROFILE '.mab'
New-Item -ItemType Directory -Force $root | Out-Null
$tokenFile = Join-Path $root 'token.txt'
if (-not (Test-Path $tokenFile)) { [guid]::NewGuid().ToString('N') | Set-Content -Path $tokenFile -NoNewline }
$pathsFile = Join-Path $root 'paths.json'

if ($Run) {
  try {
    Get-Process node -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -and $_.Path -eq (Get-Command node.exe).Source
    } | ForEach-Object {
      try {
        $commandLine = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)").CommandLine
        if ($commandLine -match 'mu-agent-bridge[\\/]dist[\\/]src-ts[\\/]cli\.js.*\b(start|restart)\b') {
          Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
      } catch {}
    }
    $globalRoot = (npm root -g).Trim()
    $packageRoot = Join-Path $globalRoot 'mu-agent-bridge'
    $backup = Join-Path $root 'mu-agent-bridge.backup'
    $updateLog = Join-Path $root 'update.log'
    if (Test-Path $backup) { Remove-Item $backup -Recurse -Force }
    if (Test-Path $packageRoot) { Copy-Item $packageRoot $backup -Recurse -Force }
    npm update -g mu-agent-bridge *>> $updateLog
    if ($LASTEXITCODE -ne 0) {
      if (Test-Path $backup) { Remove-Item $packageRoot -Recurse -Force -ErrorAction SilentlyContinue; Copy-Item $backup $packageRoot -Recurse -Force }
      throw '核心更新失败，已恢复旧版本'
    }
    $cli = Join-Path $packageRoot 'dist\src-ts\cli.js'
    if (-not (Test-Path $cli)) { throw '核心包更新后找不到 CLI' }
    $paths = @{ node = (Get-Command node.exe).Source; cli = $cli }
    $paths | ConvertTo-Json | Set-Content $pathsFile
    $env:AGENT_BRIDGE_HOST = '0.0.0.0'
    $env:AGENT_BRIDGE_PORT = '26107'
    $env:AGENT_BRIDGE_TOKEN = (Get-Content $tokenFile -Raw).Trim()
    $daemonLog = Join-Path $root 'daemon.log'
    $errorLog = Join-Path $root 'daemon-error.log'
    $daemon = Start-Process -FilePath $paths.node -ArgumentList @($paths.cli, 'start') -PassThru -WindowStyle Hidden -RedirectStandardOutput $daemonLog -RedirectStandardError $errorLog
    $healthy = $false
    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep -Seconds 1
      try { $result = Invoke-RestMethod 'http://127.0.0.1:26107/api/health' -TimeoutSec 2; if ($result.status -eq 'ok') { $healthy = $true; break } } catch {}
      if ($daemon.HasExited) { break }
    }
    if (-not $healthy) {
      if (-not $daemon.HasExited) { Stop-Process -Id $daemon.Id -Force }
      if (Test-Path $backup) { Remove-Item $packageRoot -Recurse -Force -ErrorAction SilentlyContinue; Copy-Item $backup $packageRoot -Recurse -Force }
      throw '新核心健康检查失败，已恢复旧版本；请查看 daemon-error.log'
    }
    Remove-Item $backup -Recurse -Force -ErrorAction SilentlyContinue
    exit 0
  } catch {
    $_ | Out-String | Add-Content (Join-Path $root 'startup-error.log')
    exit 1
  }
}

$globalRoot = (npm root -g).Trim()
$cli = Join-Path $globalRoot 'mu-agent-bridge\dist\src-ts\cli.js'
if (-not (Test-Path $cli)) { throw '请先安装 mu-agent-bridge npm 包' }
@{ node = (Get-Command node.exe).Source; cli = $cli } | ConvertTo-Json | Set-Content $pathsFile
$script = $MyInvocation.MyCommand.Path
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -Run"
$account = (whoami).Trim()
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Highest
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
Register-ScheduledTask -TaskName 'mab' -Action $action -Principal $principal -Trigger $trigger -Force | Out-Null
Start-ScheduledTask -TaskName 'mab'
Write-Host 'mab 已提交到计划任务'
Write-Host '管理页面：http://127.0.0.1:26107/abweb/'
Write-Host "令牌位置：$tokenFile"

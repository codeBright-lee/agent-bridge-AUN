# 卸载前优雅停止本机 mab 插件，再结束仍存活的 mab 后台。
$ErrorActionPreference = 'SilentlyContinue'

$stateRoot = if ($env:AGENT_BRIDGE_STATE_DIR) { $env:AGENT_BRIDGE_STATE_DIR } else { Join-Path $env:APPDATA 'agent-bridge\state' }
$addressPath = Join-Path $stateRoot 'daemon-address.json'
$address = $null
try { $address = Get-Content -LiteralPath $addressPath -Raw | ConvertFrom-Json } catch { return }
if (-not $address -or [int]$address.port -le 0 -or [int]$address.pid -le 0) { return }
$process = $null
try { $process = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$address.pid)" } catch { return }
$commandLine = [string]$process.CommandLine
$arguments = @([regex]::Matches($commandLine, '"([^"]*)"|(\S+)') | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value } })
$cliPath = if ($arguments.Count -gt 1) { $arguments[1].Replace('/', '\') } else { '' }
if ($arguments.Count -lt 3 -or $cliPath -notmatch '(?i)\\node_modules\\mu-agent-(?:bridge|daemon)\\dist\\src-ts\\cli\.js$' -or $arguments[2] -notin @('start', '--serve')) { return }
$daemonHost = if ($address.host -and $address.host -notin @('0.0.0.0', '::')) { [string]$address.host } else { '127.0.0.1' }
$base = "http://$daemonHost`:$([int]$address.port)"

try {
    $plugins = @(Invoke-RestMethod -Method Get -Uri "$base/api/plugins" -TimeoutSec 5).plugins
    $plugins = @($plugins | Where-Object { $_.id })
    [array]::Reverse($plugins)
    foreach ($plugin in $plugins) {
        try { Invoke-RestMethod -Method Post -Uri "$base/api/plugins/$([uri]::EscapeDataString([string]$plugin.id))/stop" -TimeoutSec 15 | Out-Null } catch { }
    }
} catch { }

try { & schtasks.exe /End /TN mab | Out-Null } catch { }
try { Stop-Process -Id ([int]$address.pid) -Force -ErrorAction SilentlyContinue } catch { }

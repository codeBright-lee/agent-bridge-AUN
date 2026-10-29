# 历史 CLI 人工验收脚本；不用于启动当前 DSH 桌面 CDP 插件。
$ErrorActionPreference = 'Stop'
$env:DSH_INSTALL_DIR = 'D:\Programs\DeepSeek Harness'
$env:DSH_HOME = 'C:\Users\M2LIH\.dsh'
$root = 'C:\Users\M2LIH\agent_bridge-dsh-run'
$task = '请只回复：DSH 通信测试成功。'
$psi = [System.Diagnostics.ProcessStartInfo]::new()
$psi.FileName = 'C:\nvm4w\nodejs\node.exe'
$psi.Arguments = '"' + (Join-Path $root 'dist\src-ts\cli.js') + '" --self-test "' + $task + '"'
$psi.WorkingDirectory = $root
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$p = [System.Diagnostics.Process]::Start($psi)
$out = $p.StandardOutput.ReadToEndAsync()
$err = $p.StandardError.ReadToEndAsync()
if (-not $p.WaitForExit(180000)) { $p.Kill(); throw 'TypeScript DSH 桥接验收超时' }
[ordered]@{ exitCode = $p.ExitCode; task = $task; stdout = $out.Result; stderr = $err.Result } | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $root 'ts-result.json') -Encoding utf8
Get-Content (Join-Path $root 'ts-result.json')

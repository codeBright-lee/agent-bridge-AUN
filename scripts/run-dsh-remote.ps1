# 历史 CLI 人工验收脚本；不用于启动当前 DSH 桌面 CDP 插件。
$ErrorActionPreference = 'Stop'
$root = 'C:\Users\M2LIH\agent_bridge-dsh-run'
$dshProfile = Join-Path $env:USERPROFILE '.dsh\profiles\headless'
$patch = @'
# 使用 DeepSeek Harness 桌面登录对应的帐号模型。
- id: agent-default-model
  config:
    provider: deepseek-account
    model: deepseek-chat
'@
New-Item -ItemType Directory -Force $dshProfile | Out-Null
Set-Content -LiteralPath (Join-Path $dshProfile 'cordis.patch.yml') -Value $patch -Encoding utf8
$command = 'D:\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$task = '请只回复：DSH 通信测试成功。'
$psi = [System.Diagnostics.ProcessStartInfo]::new()
$psi.FileName = $env:ComSpec
$psi.Arguments = '/d /s /c ""' + $command + '" --profile headless --json -"'
$psi.WorkingDirectory = $root
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$process = [System.Diagnostics.Process]::Start($psi)
$bytes = [System.Text.Encoding]::UTF8.GetBytes($task)
$process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
$process.StandardInput.Close()
$stdout = $process.StandardOutput.ReadToEndAsync()
$stderr = $process.StandardError.ReadToEndAsync()
if (-not $process.WaitForExit(180000)) {
  $process.Kill()
  throw 'DSH 无界面验收超时'
}
$result = [ordered]@{
  exitCode = $process.ExitCode
  stdout = $stdout.Result
  stderr = $stderr.Result
  task = $task
}
$result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $root 'dsh-result.json') -Encoding utf8
Get-Content -LiteralPath (Join-Path $root 'dsh-result.json')

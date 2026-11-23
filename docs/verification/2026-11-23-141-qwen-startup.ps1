$ErrorActionPreference = 'Stop'
Start-Transcript -Path 'C:\Users\M2LIH\.mab\mab-qwen-validation-transcript.log' -Append
$env:MAB_PACKAGE_ROOT = 'C:\nvm4w\nodejs\node_modules\mu-agent-daemon'
$env:NODE_OPTIONS = '--require=C:\Users\M2LIH\.mab\mab-startup-gate.cjs'
$env:AGENT_BRIDGE_CORE_UPDATE_CHILD = '1'
$env:AGENT_BRIDGE_HOST = '0.0.0.0'
$env:AGENT_BRIDGE_PORT = '26107'
$env:AGENT_BRIDGE_TOKEN = [IO.File]::ReadAllText("$env:USERPROFILE\.mab\token.txt").Trim()
# 计划任务承载后台，避免退出 SSH 时 Windows 清理子进程。
Write-Output '开始运行白名单后台'
& 'C:\nvm4w\nodejs\node.exe' "$env:MAB_PACKAGE_ROOT\dist\src-ts\cli.js" start
Stop-Transcript
exit $LASTEXITCODE

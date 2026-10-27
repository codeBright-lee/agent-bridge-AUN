# 在真机调用安装器使用的关联接口，备份并恢复配置；不发送消息、不创建 AID。
param([Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.-]+\.[a-zA-Z0-9.-]+$')][string]$Aid)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$state = if ($env:AGENT_BRIDGE_STATE_DIR) { $env:AGENT_BRIDGE_STATE_DIR } else { Join-Path $env:APPDATA 'agent-bridge\state' }
$homeRoot = if ($env:EVOLCORE_HOME) { $env:EVOLCORE_HOME } else { Join-Path $env:USERPROFILE '.evolcore' }
$agentFile = Join-Path $homeRoot "agents\$Aid\config.json"
$aunFile = Join-Path $state 'aun\config.json'
$config = [IO.File]::ReadAllText($agentFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
if ($config.active_baseagent -ne 'claude' -or $config.enabled -ne $true) { throw '测试前置条件不符：所选 AID 必须处于 Claude 已启用的原故障状态。' }
$address = [IO.File]::ReadAllText((Join-Path $state 'daemon-address.json')) | ConvertFrom-Json
$base = "http://127.0.0.1:$($address.port)"
$plugins = @(Invoke-RestMethod "$base/api/plugins").plugins
$aun = $plugins | Where-Object id -eq 'aun'
if ($aun.status -ne 'ready' -or [version]$aun.version -lt [version]'1.0.35') { throw '必须先运行 AUN 1.0.35 或更新版本。' }
if (($plugins | Where-Object id -eq 'workbuddy').status -ne 'ready') { throw 'WorkBuddy 必须已就绪。' }
$backup = Join-Path $env:TEMP ('mab-aid-takeover-live-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $backup | Out-Null
Copy-Item -LiteralPath $agentFile -Destination (Join-Path $backup 'evolcore-config.json')
Copy-Item -LiteralPath $aunFile -Destination (Join-Path $backup 'aun-config.json')
$before = @{}
Get-ChildItem (Join-Path $homeRoot 'agents') -Filter config.json -Recurse -File | Where-Object { $_.FullName -ne $agentFile } | ForEach-Object { $before[$_.FullName] = (Get-FileHash $_.FullName -Algorithm SHA256).Hash }
$ec = Join-Path $backup 'reload.cjs'
[IO.File]::WriteAllText($ec, 'const {runEc}=require(process.argv[2]);runEc(["agent","reload",process.argv[3],"--format","json"],process.argv[4]).then(r=>{if(!r.ok)throw new Error(r.error||r.code||"重载失败");console.log("EvolCore 重载成功")}).catch(e=>{console.error(e.message);process.exitCode=1});', [Text.UTF8Encoding]::new($false))
$ecModule = Join-Path $aun.path 'dist\src-ts\plugins\aun\evolcore.js'
$node = (Get-Command node.exe).Source
$passed = $false
try {
    Write-Output "备份目录：$backup"
    $body = @{ aid = $Aid } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Patch -Uri "$base/api/plugins/workbuddy/aid" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 180 | Out-Null
    $after = [IO.File]::ReadAllText($agentFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($after.enabled -ne $false -or $after.active_baseagent -ne 'ecagent' -or $after.baseagents.ecagent.model -ne 'workbuddy' -or $after.baseagents.ecagent.baseUrl -ne "$base/api/agents/workbuddy/v1") { throw '关联后原 Agent 未停用或 ecagent 路由错误。' }
    $bindings = Invoke-RestMethod "$base/api/plugins/aun/identities"
    if ($bindings.bindings.$Aid -ne 'workbuddy') { throw '所选 AID 的关联回读失败。' }
    foreach ($path in $before.Keys) { if ((Get-FileHash $path -Algorithm SHA256).Hash -ne $before[$path]) { throw "其它 AID 配置发生变化：$path" } }
    $passed = $true
    Write-Output '真机关联验证通过：Claude 已停用，ecagent 路由正确，其它 AID 配置未变。'
} finally {
    Copy-Item -LiteralPath (Join-Path $backup 'evolcore-config.json') -Destination $agentFile -Force
    Copy-Item -LiteralPath (Join-Path $backup 'aun-config.json') -Destination $aunFile -Force
    & $node $ec $ecModule $Aid $homeRoot
    if ($LASTEXITCODE -ne 0) { throw "恢复后的 EvolCore 配置未成功重载，备份位于：$backup" }
    Invoke-RestMethod -Method Post -Uri "$base/api/plugins/aun/reload" -TimeoutSec 120 | Out-Null
    foreach ($entry in @(@{ Current = $agentFile; Backup = 'evolcore-config.json' }, @{ Current = $aunFile; Backup = 'aun-config.json' })) {
        if ((Get-FileHash $entry.Current -Algorithm SHA256).Hash -ne (Get-FileHash (Join-Path $backup $entry.Backup) -Algorithm SHA256).Hash) { throw "测试配置恢复不一致：$($entry.Current)" }
    }
    Write-Output '已恢复测试前的 Claude 启用状态及 AUN 配置，文件哈希一致。'
    @{ aid = $Aid; passed = $passed; restored = $true; backup = $backup; aunVersion = $aun.version } | ConvertTo-Json | Set-Content (Join-Path $backup 'result.json') -Encoding UTF8
}

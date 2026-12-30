# 运行真实自动安装函数，模拟网络与客户端，不注册真实 AID 或启动办公软件。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
if (-not $env:TMPDIR) { throw '测试必须设置 TMPDIR。' }
$root = Split-Path $PSScriptRoot -Parent
. (Join-Path $root 'installer\automatic.ps1')
foreach ($id in @('bridge', 'workbuddy', 'qwenwork', 'doubao', 'dsh', 'chatgpt', 'zcode', 'hermes', 'mobile')) {
    $prefix = $id + '-'
    1..30 | ForEach-Object {
        if ((New-AutomaticAgentAid $id) -cnotmatch ('^' + [regex]::Escape($prefix) + '[a-z0-9]{6}\.agentid\.cn$')) { throw "$id 的自动 AID 未使用名称加六位字母数字后缀。" }
    }
}
$automaticAgent = (Get-Command Initialize-AutomaticAgent).ScriptBlock
$setupPath = Join-Path $root 'installer\setup.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($setupPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($name in @('Read-SetupJsonFile')) {
    Invoke-Expression ($ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)).Extent.Text
}
function Write-SetupLog { }
function Set-WizardStep { }
function Start-Sleep { $script:waits++ }
function Show-WizardInput { 'person.agentid.cn' }
function Find-AgentExecutable { param($Id, $ConfiguredPath) $script:executableSearches++; return $script:foundExecutable }
function Initialize-WorkbuddyCdp { $script:desktopConfirmations++ }
function Initialize-AutomaticAgent {
    param($Id, $Port)
    if ($Id -eq $script:failAgent) { throw '测试客户端尚未就绪' }
}
function Get-AutomaticAgents {
    param($Port)
    if (-not $script:approved) { throw 'Bridge 未批准前不得扫描' }
    $script:scans++
    @('workbuddy', 'qwenwork', 'dsh') | ForEach-Object { [pscustomobject]@{ id = $_; displayName = $_ } }
}
function Invoke-AunCommand {
    param([string[]]$Arguments, [int]$Port)
    if ($Port -ne 53123) { throw '后台端口丢失' }
    switch ($Arguments[0]) {
        'list' { return @{ data = @{ bindings = [pscustomobject]@{} } } }
        'default-owner' { return @{ data = @{ owner_aid = 'person.agentid.cn' } } }
        'create' {
            $aid = $Arguments[1]; $owner = $Arguments[3]
            $script:createAttempts++
            if ($aid.StartsWith('bridge-') -and $script:conflicts -gt 0) {
                $script:conflicts--
                $conflictError = [Exception]::new('名称已被占用')
                $conflictError.Data['AunData'] = @{ code = 'AID_NAME_TAKEN'; stage = 'register'; created = $false; aid = $aid }
                throw $conflictError
            }
            if (-not $script:identities.ContainsKey($aid)) { $script:identities[$aid] = $owner; $script:registered++ }
            if ($owner -eq 'person.agentid.cn') { $script:bridge = $aid }
            elseif ($owner -ne $script:bridge -or -not $script:approved) { throw '子身份没有使用已批准 Bridge 作为 Owner' }
            return @{ data = @{ aid = $aid } }
        }
        'ownership' {
            $aid = $Arguments[1]
            $owner = $script:identities[$aid]
            if ($aid -eq $script:bridge -and -not $script:approved) {
                $script:approved = $true
                return @{ data = @{ type = 'agent'; declaredOwner = $owner; ownership = @{ status = 'single_sided'; cached = $false } } }
            }
            if ($script:wrongOwner) { $owner = 'other.agentid.cn' }
            return @{ data = @{ type = 'agent'; declaredOwner = $owner; ownership = @{ status = 'consensus'; owner_aid = $owner; cached = $false } } }
        }
        default { throw "意外命令：$($Arguments -join ' ')" }
    }
}
function Invoke-RestMethod {
    param($Method, $Uri, $TimeoutSec, $Body, $ContentType)
    if ($Uri -eq $script:failUri) {
        $record = [Management.Automation.ErrorRecord]::new([Exception]::new('远程服务器返回错误: (400) 错误的请求。'), '测试接口失败', [Management.Automation.ErrorCategory]::InvalidOperation, $Uri)
        $record.ErrorDetails = [Management.Automation.ErrorDetails]::new('{"error":"测试桌面启动失败详情"}')
        throw $record
    }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/workbuddy/health') { return @{ status = 'ready'; details = @{ transport = $script:workbuddyTransport } } }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/workbuddy/config') {
        $script:configReads++
        if ($Method -eq 'Patch') { $script:configPatches++ }
        return @{ transport = $script:workbuddyTransport; executablePath = 'C:\WorkBuddy.exe' }
    }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/workbuddy/stop') { $script:desktopStops++; return @{} }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/workbuddy/restart-desktop') {
        $inputConfig = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json
        if ($inputConfig.executable -ne $script:foundExecutable) { throw '未向后台提交已发现的 WorkBuddy 路径。' }
        $script:desktopRestarts++
        $script:agentStatus = @('ready'); $script:agentStatusIndex = 0
        return @{}
    }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/workbuddy/start') { $script:agentStarts++; return @{} }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/manager/config') {
        if ($Method -eq 'Patch') {
            $config = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json
            if ($config.allowedPeers -notcontains 'existing.agentid.cn' -or $config.allowedPeers -notcontains 'person.agentid.cn') { throw '管理员已有授权丢失' }
        }
        return @{ allowedPeers = @('existing.agentid.cn'); allowedAgents = @() }
    }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/manager/start') { return @{} }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/aun/identities') { return @{ bindings = [pscustomobject]$script:bindings } }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/qwenwork/config' -and $Method -eq 'Patch') { $script:configPatches++; return @{} }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/qwenwork/config') { $script:configReads++; return @{ executablePath = 'C:\QwenWorkCN.exe' } }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins' -and $script:agentStatus.Count) {
        $status = $script:agentStatus[$script:agentStatusIndex]
        if ($script:agentStatusIndex -lt $script:agentStatus.Count - 1) { $script:agentStatusIndex++ }
        return @{ plugins = @(@{ id = $script:agentId; status = $status }) }
    }
    if ($Uri -eq 'http://127.0.0.1:53123/api/plugins/qwenwork/start') {
        $script:agentStarts++
        $script:agentStatus = @('ready')
        $script:agentStatusIndex = 0
        return @{}
    }
    if ($Uri -match '/api/plugins/([a-z-]+)/aid$' -and $Method -eq 'Patch') {
        $value = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json
        $script:bindings[$value.aid] = $Matches[1]
        return @{}
    }
    throw "意外接口：$Uri"
}
function Reset-Fixture {
    $script:identities = @{}; $script:bindings = @{}; $script:approved = $false
    $script:registered = 0; $script:waits = 0; $script:scans = 0; $script:failAgent = ''; $script:wrongOwner = $false
    $script:conflicts = 0; $script:createAttempts = 0
}
$script:agentId = 'qwenwork'; $script:agentStarts = 0; $script:configReads = 0; $script:configPatches = 0; $script:executableSearches = 0; $script:foundExecutable = 'C:\QwenWorkCN.exe'; $script:agentStatus = @('ready'); $script:agentStatusIndex = 0
& $automaticAgent -Id 'qwenwork' -Port 53123
if ($script:agentStarts -ne 0 -or $script:configReads -ne 0 -or $script:executableSearches -ne 0) { throw '已就绪的办公客户端不应重复启动或更改配置' }
$script:agentStatus = @('stopped', 'ready'); $script:agentStatusIndex = 0
& $automaticAgent -Id 'qwenwork' -Port 53123
if ($script:agentStarts -ne 1) { throw '未就绪的办公客户端未启动' }
$script:agentStatus = @('stopped', 'ready'); $script:agentStatusIndex = 0; $script:foundExecutable = 'D:\QwenWorkCN.exe'
& $automaticAgent -Id 'qwenwork' -Port 53123
if ($script:agentStarts -ne 2 -or $script:configPatches -ne 1) { throw '更新客户端路径后未重新启动插件' }
'已就绪客户端保留配置、未就绪和路径更新后正常启动验证通过。'
$script:agentId = 'workbuddy'; $script:agentStatus = @('ready'); $script:agentStatusIndex = 0
$script:workbuddyTransport = 'cdp'; $script:desktopConfirmations = 0; $script:desktopStops = 0; $script:desktopRestarts = 0
$script:configReads = 0; $script:agentStarts = 0; $script:executableSearches = 0
& $automaticAgent -Id 'workbuddy' -Port 53123
if ($script:desktopConfirmations -or $script:desktopStops -or $script:desktopRestarts -or $script:configReads -or $script:executableSearches -or $script:agentStarts) { throw '实际 CDP 已就绪时仍关闭桌面或改写配置。' }
$script:workbuddyTransport = 'cli'; $script:foundExecutable = 'C:\WorkBuddy.exe'
& $automaticAgent -Id 'workbuddy' -Port 53123
if ($script:desktopConfirmations -ne 1 -or $script:desktopStops -or $script:desktopRestarts -ne 1 -or $script:agentStarts) { throw 'CLI 切换 CDP 应确认后只请求后台重启一次。' }
$script:failUri = 'http://127.0.0.1:53123/api/plugins/workbuddy/restart-desktop'
$detail = ''
try { & $automaticAgent -Id 'workbuddy' -Port 53123 } catch { $detail = $_.Exception.Message }
if ($detail -notmatch 'Post http://127.0.0.1:53123/api/plugins/workbuddy/restart-desktop' -or $detail -notmatch '测试桌面启动失败详情') { throw 'HTTP 失败没有保留请求接口和服务端错误详情。' }
$script:failUri = ''
'WorkBuddy 实际 CDP 复用、CLI 切换与接口错误详情验证通过。'
$fixture = Join-Path $env:TMPDIR ('automatic-tests-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $fixture | Out-Null
try {
    Reset-Fixture
    $state = Invoke-AutomaticSetup 53123 (Join-Path $fixture 'success')
    if ($state.bridgeAid -notmatch '^bridge-[a-z0-9]{6}\.agentid\.cn$') { throw 'Bridge 没有使用六位随机数字字母。' }
    if (-not $state.completed -or $script:registered -ne 4 -or $script:bindings.Count -ne 4 -or $script:waits -eq 0) { throw '未完成 Bridge 审批后自动创建三个客户端的闭环' }
    if ($state.agents.workbuddy.aid -notmatch '^workbuddy-[a-z0-9]{6}\.agentid\.cn$' -or $state.agents.qwenwork.aid -notmatch '^qwenwork-[a-z0-9]{6}\.agentid\.cn$') { throw 'WorkBuddy 或千问办公没有使用指定 AID 命名。' }
    $original = $state | ConvertTo-Json -Depth 10
    $resumed = Invoke-AutomaticSetup 53123 (Join-Path $fixture 'success')
    if ($script:registered -ne 4 -or ($resumed | ConvertTo-Json -Depth 10) -ne $original) { throw '重复运行创建了重复身份或改变了原映射' }
    '审批等待、自动创建关联与重复运行验证通过。'

    Reset-Fixture
    $script:conflicts = 1
    $state = Invoke-AutomaticSetup 53123 (Join-Path $fixture 'conflict')
    if (-not $state.completed -or $script:createAttempts -ne 5 -or $state.ownerAid -ne 'person.agentid.cn') { throw '重名后未换名重试或改变了外部 Owner。' }
    Reset-Fixture
    $script:conflicts = 10
    $failed = $false
    try { Invoke-AutomaticSetup 53123 (Join-Path $fixture 'conflict-limit') | Out-Null } catch { $failed = $_.Exception.Message -match '重试上限' }
    if (-not $failed -or $script:createAttempts -ne 6 -or $script:registered) { throw '超过五次重名重试后没有停止。' }
    'Bridge 六位命名、重名重试与次数上限验证通过。'

    Reset-Fixture
    $script:bindings['wb12345.agentid.cn'] = 'workbuddy'
    $script:bindings['qw54321.agentid.cn'] = 'qwenwork'
    $state = Invoke-AutomaticSetup 53123 (Join-Path $fixture 'preserve-existing')
    if (-not $state.completed -or $script:registered -ne 2) { throw '已有桌面 Agent 关联时仍创建了新 AID。' }
    if ($script:bindings['wb12345.agentid.cn'] -ne 'workbuddy' -or $script:bindings['qw54321.agentid.cn'] -ne 'qwenwork') { throw '已有用户关联被改写。' }
    if ($state.agents.workbuddy.status -ne 'preserved' -or $state.agents.qwenwork.status -ne 'preserved' -or $state.agents.dsh.status -ne 'bound') { throw '既有关联未记录为保留或未关联客户端未自动处理。' }
    if ($script:bindings.Count -ne 4) { throw '已有 AID 之外出现意外关联。' }
    '已有桌面 Agent 关联保留且不创建新 AID 验证通过。'

    $script:bindings = @{ 'other.agentid.cn' = 'qwenwork' }
    $failed = $false
    try { Set-AutomaticBinding 'new-qwen.agentid.cn' 'qwenwork' 53123 } catch { $failed = $_.Exception.Message -match '保留现有关联' }
    if (-not $failed -or $script:bindings['other.agentid.cn'] -ne 'qwenwork' -or $script:bindings.Count -ne 1) { throw '关联写入阶段没有阻止覆盖新出现的用户绑定。' }
    '关联写入时阻止覆盖用户新增绑定验证通过。'

    Reset-Fixture
    $script:failAgent = 'qwenwork'
    $failed = $false
    try { Invoke-AutomaticSetup 53123 (Join-Path $fixture 'resume') | Out-Null } catch { $failed = $true }
    $saved = Read-SetupJsonFile (Join-Path $fixture 'resume\installer-onboarding.json')
    if (-not $failed -or $saved.completed -or $saved.agents.qwenwork.status -ne 'planned' -or $saved.agents.dsh.status -ne 'bound') { throw '单项失败没有保留进度并继续其它客户端' }
    $planned = $saved.agents.qwenwork.aid
    $script:failAgent = ''
    $resumed = Invoke-AutomaticSetup 53123 (Join-Path $fixture 'resume')
    if (-not $resumed.completed -or $resumed.agents.qwenwork.aid -ne $planned -or $script:registered -ne 4) { throw '失败恢复没有复用原 AID' }
    '客户端失败后继续及原身份恢复验证通过。'

    $script:wrongOwner = $true
    $failed = $false
    try { Wait-AutomaticOwner $script:bridge 'person.agentid.cn' 53123 } catch { $failed = $true }
    if (-not $failed) { throw 'Owner 变化后未停止流程' }
    'Owner 变化停止验证通过。'
} finally { Remove-Item -LiteralPath $fixture -Recurse -Force }

# 自动安装只使用本次登记的身份；审批、中断及客户端失败均保留进度。
function Save-AutomaticSetup {
    param($State, [string]$Path)
    New-Item -ItemType Directory -Force (Split-Path $Path) | Out-Null
    $temporary = Join-Path $env:TMPDIR ('onboarding-' + [guid]::NewGuid().ToString('N') + '.json')
    try {
        [IO.File]::WriteAllText($temporary, ($State | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $temporary -Destination $Path -Force
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}

function Invoke-AutomaticApi {
    param([string]$Uri, [string]$Method = 'Get', [int]$TimeoutSec = 30, $Body, [string]$ContentType)
    $request = @{ Uri = $Uri; Method = $Method; TimeoutSec = $TimeoutSec; ErrorAction = 'Stop' }
    if ($PSBoundParameters.ContainsKey('Body')) { $request.Body = $Body }
    if ($ContentType) { $request.ContentType = $ContentType }
    try { return (Invoke-RestMethod @request) }
    catch {
        $detail = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
        throw "自动配置接口失败（$Method $Uri）：$detail"
    }
}

function Wait-AutomaticOwner {
    param([string]$Aid, [string]$OwnerAid, [int]$Port, [int]$TimeoutSeconds = 0)
    $started = Get-Date
    $errors = 0
    while ($true) {
        try {
            $snapshot = (Invoke-AunCommand @('ownership', $Aid) $Port).data
            $errors = 0
        } catch {
            $errors++
            if ($errors -ge 5) { throw }
            Write-SetupLog "暂时无法读取 $Aid 的审批，稍后重查：$($_.Exception.Message)"
            $snapshot = $null
        }
        if ($snapshot) {
            if ($snapshot.type -ne 'agent' -or $snapshot.declaredOwner -ne $OwnerAid) { throw "身份 $Aid 的 Owner 声明已改变，已停止自动配置。" }
            if ($snapshot.ownership.status -eq 'consensus' -and $snapshot.ownership.owner_aid -eq $OwnerAid -and $snapshot.ownership.cached -eq $false) { return }
            if ($snapshot.ownership.status -ne 'single_sided') { throw "身份 $Aid 未获目标 Owner 批准：$($snapshot.ownership.status)。" }
        }
        if ($TimeoutSeconds -gt 0 -and ((Get-Date) - $started).TotalSeconds -ge $TimeoutSeconds) { throw "等待 $Aid 的 Owner 审批超时；进度已保留，再次打开向导可继续。" }
        Set-WizardStep 1 "等待 Owner $OwnerAid 批准 $Aid；批准后自动继续。"
        for ($tick = 0; $tick -lt 15; $tick++) {
            [System.Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 200
        }
    }
}

function Initialize-AutomaticAgent {
    param([string]$Id, [int]$Port)
    $current = (Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins" -TimeoutSec 15).plugins | Where-Object id -eq $Id | Select-Object -First 1
    if ($Id -ne 'workbuddy' -and $current.status -eq 'ready') {
        Write-SetupLog "办公 AI $Id 已就绪，保留现有客户端配置。"
        return
    }
    if ($Id -eq 'workbuddy' -and $current.status -eq 'ready') {
        # auto 配置也可能已经使用 CDP，按实际健康状态复用，避免无故关闭已就绪的桌面。
        $health = Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins/workbuddy/health" -TimeoutSec 15
        if ($health.status -eq 'ready' -and $health.details.transport -eq 'cdp') {
            Write-SetupLog 'WorkBuddy CDP 已就绪，复用现有连接并继续创建关联。'
            return
        }
    }
    $config = Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins/$Id/config" -TimeoutSec 15
    $executable = Find-AgentExecutable $Id $config.executablePath
    $needsStart = $current.status -ne 'ready'
    if ($Id -eq 'workbuddy' -and ($current.status -ne 'ready' -or $config.transport -ne 'cdp')) {
        Initialize-WorkbuddyCdp
        Invoke-AutomaticApi -Method Post -Uri "http://127.0.0.1:$Port/api/plugins/workbuddy/stop" -TimeoutSec 30 | Out-Null
        $patch = @{ transport = 'cdp' }
        if ($executable) { $patch.executablePath = $executable }
        $body = $patch | ConvertTo-Json
        Invoke-AutomaticApi -Method Patch -Uri "http://127.0.0.1:$Port/api/plugins/workbuddy/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30 | Out-Null
        Invoke-AutomaticApi -Method Post -Uri "http://127.0.0.1:$Port/api/plugins/workbuddy/restart-desktop" -TimeoutSec 120 | Out-Null
        $needsStart = $false
    } elseif ($executable -and $config.executablePath -ine $executable) {
        $body = @{ executablePath = $executable } | ConvertTo-Json
        Invoke-AutomaticApi -Method Patch -Uri "http://127.0.0.1:$Port/api/plugins/$Id/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30 | Out-Null
        $needsStart = $true
    }
    if ($needsStart) {
        Invoke-AutomaticApi -Method Post -Uri "http://127.0.0.1:$Port/api/plugins/$Id/start" -TimeoutSec 120 | Out-Null
    }
    $current = (Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins" -TimeoutSec 15).plugins | Where-Object id -eq $Id | Select-Object -First 1
    if ($current.status -ne 'ready') { throw "客户端 $Id 尚未就绪：$($current.message)" }
}

function Set-AutomaticBinding {
    param([string]$Aid, [string]$Id, [int]$Port)
    $bindings = Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins/aun/identities" -TimeoutSec 15
    $clientBindings = @($bindings.bindings.psobject.Properties | Where-Object { [string]$_.Value -eq $Id })
    if ($clientBindings.Count -gt 1) { throw "客户端 $Id 已有关联多个 AID，未自动改绑。" }
    if ($clientBindings.Count -eq 1 -and $clientBindings[0].Name -ne $Aid) { throw "客户端 $Id 已关联 $($clientBindings[0].Name)，保留现有关联，未自动改绑。" }
    if ($bindings.bindings.$Aid -and $bindings.bindings.$Aid -ne $Id) { throw "身份 $Aid 已关联其它客户端，未自动改绑。" }
    if ($bindings.bindings.$Aid -ne $Id) {
        $body = @{ aid = $Aid } | ConvertTo-Json
        Invoke-AutomaticApi -Method Patch -Uri "http://127.0.0.1:$Port/api/plugins/$Id/aid" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 120 | Out-Null
    }
    $bindings = Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins/aun/identities" -TimeoutSec 15
    if ($bindings.bindings.$Aid -ne $Id) { throw "身份 $Aid 的关联回读不一致。" }
}

function New-AutomaticAgentAid {
    param([string]$Id)
    $prefix = switch ($Id) {
        'workbuddy' { 'wb' }
        'qwenwork' { 'qw' }
        default { $null }
    }
    if ($prefix) { return "$prefix$(Get-Random -Minimum 10000 -Maximum 100000).agentid.cn" }
    if ($Id -eq 'bridge') { return ('bridge-' + (-join (1..6 | ForEach-Object { '0123456789abcdefghijklmnopqrstuvwxyz'[(Get-Random -Minimum 0 -Maximum 36)] })) + '.agentid.cn') }
    return ($Id + '-' + [guid]::NewGuid().ToString('N').Substring(0, 12) + '.agentid.cn')
}

function Get-AutomaticAgents {
    param([int]$Port)
    $plugins = (Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins" -TimeoutSec 15).plugins
    $available = @((Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/agents/availability" -TimeoutSec 30).agents)
    return @($plugins | Where-Object {
        $_.id -in @('workbuddy', 'qwenwork', 'doubao', 'dsh', 'dsh-chrome', 'chatgpt', 'zcode', 'hermes') -and
        (Test-AgentInstalled $_.id $Port $available)
    } | Sort-Object id)
}

function Invoke-AutomaticSetup {
    param([int]$Port, [string]$StateRoot)
    $path = Join-Path $StateRoot 'installer-onboarding.json'
    if (Test-Path -LiteralPath $path) {
        $state = Read-SetupJsonFile $path
        if ($state.schemaVersion -ne 1 -or $state.ownerAid -notmatch '^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$' -or
            $state.bridgeAid -notmatch '^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$' -or -not $state.agents) { throw '自动安装进度文件无效，已保留原文件并停止。' }
        Write-SetupLog "继续自动安装：Bridge $($state.bridgeAid)，Owner $($state.ownerAid)。"
    } else {
        $list = Invoke-AunCommand @('list') $Port
        $existing = @($list.data.bindings.psobject.Properties | Where-Object Value -eq 'manager')
        if ($existing.Count -gt 1) { throw '本机存在多个 Bridge 管理身份，请先在管理页面核对；未自动选择或新增身份。' }
        $bridgeAid = ''
        $defaultOwner = ''
        if ($existing.Count -eq 1) {
            $bridgeAid = [string]$existing[0].Name
            $defaultOwner = [string](Invoke-AunCommand @('ownership', $bridgeAid) $Port).data.declaredOwner
        } else {
            $defaultOwner = [string](Invoke-AunCommand @('default-owner') $Port).data.owner_aid
        }
        $ownerAid = Show-WizardInput '请输入你的 Owner AID；Bridge 创建后会等待你批准。' $defaultOwner
        if ($ownerAid -notmatch '^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$') { throw '未提供有效的 Owner AID，安装进度尚未改变。' }
        if ($bridgeAid -and $ownerAid -ne $defaultOwner) { throw '已有 Bridge 的 Owner 与输入不同，未转移归属或新增 Bridge。' }
        $generated = -not $bridgeAid
        if ($generated) { $bridgeAid = New-AutomaticAgentAid 'bridge' }
        $state = [pscustomobject]@{ schemaVersion = 1; ownerAid = $ownerAid; bridgeAid = $bridgeAid; generatedBridgeAid = $generated; agents = [pscustomobject]@{}; completed = $false }
        Save-AutomaticSetup $state $path
    }
    Set-WizardStep 1 "创建或恢复 Bridge：$($state.bridgeAid)。"
    Write-SetupLog "步骤：创建或恢复 Bridge $($state.bridgeAid)，Owner 为 $($state.ownerAid)。"
    # create 对本工程已登记的身份只恢复连接，不重新注册或重发归属申请。
    $retries = 0
    while ($true) {
        try { Invoke-AunCommand @('create', $state.bridgeAid, '--owner', $state.ownerAid) $Port | Out-Null; break }
        catch {
            $data = $_.Exception.Data['AunData']
            if ($data.code -ne 'AID_NAME_TAKEN' -or $data.stage -ne 'register' -or $data.created -cne $false -or $data.aid -ne $state.bridgeAid) { throw }
            if ($state.generatedBridgeAid -cne $true -or $state.ownerRequest -or @($state.agents.psobject.Properties).Count) { throw }
            if ($retries -ge 5) { throw 'Bridge AID 名称已被占用，已达到 5 次重试上限；本次未发送 Owner 请求。' }
            $previous = $state.bridgeAid
            do { $state.bridgeAid = New-AutomaticAgentAid 'bridge' } while ($state.bridgeAid -eq $previous)
            if ($state.ownerAid -eq $previous) { $state.ownerAid = $state.bridgeAid }
            $retries++
            Save-AutomaticSetup $state $path
            Write-SetupLog "生成的 Bridge AID $previous 已重名，未创建本地身份；已更换为 $($state.bridgeAid)，第 $retries 次重试（最多 5 次）。"
        }
    }
    Wait-AutomaticOwner $state.bridgeAid $state.ownerAid $Port
    Write-SetupLog 'Bridge 的 Owner 审批已确认，开始配置管理入口。'
    $managerConfig = Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins/manager/config" -TimeoutSec 15
    $peers = @(@($managerConfig.allowedPeers) + @($state.ownerAid) | Where-Object { $_ } | Select-Object -Unique)
    $body = @{ allowedPeers = $peers; allowedAgents = @($managerConfig.allowedAgents | Where-Object { $_ }) } | ConvertTo-Json -Depth 4
    Invoke-AutomaticApi -Method Patch -Uri "http://127.0.0.1:$Port/api/plugins/manager/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30 | Out-Null
    Invoke-AutomaticApi -Method Post -Uri "http://127.0.0.1:$Port/api/plugins/manager/start" -TimeoutSec 30 | Out-Null
    Set-AutomaticBinding $state.bridgeAid 'manager' $Port

    Set-WizardStep 2 'Bridge 已批准，正在自动查找本机办公 AI。'
    $agents = @(Get-AutomaticAgents $Port)
    Write-SetupLog "自动检测到办公 AI：$($agents.id -join '、')。"
    $failures = @()
    $createdBindings = 0
    $preservedBindings = 0
    foreach ($agent in $agents) {
        $id = [string]$agent.id
        try {
            if ($state.agents.$id -and $state.agents.$id.status -eq 'preserved') {
                $preservedBindings++
                Write-SetupLog "客户端 $id 有已记录的关联，保留现状并跳过自动创建。"
                continue
            }
            $currentBindings = Invoke-AutomaticApi -Uri "http://127.0.0.1:$Port/api/plugins/aun/identities" -TimeoutSec 15
            $clientBindings = @($currentBindings.bindings.psobject.Properties | Where-Object { [string]$_.Value -eq $id })
            if ($clientBindings.Count -gt 1) { throw "客户端 $id 已有关联多个 AID，未自动改绑。" }
            if ($clientBindings.Count -eq 1) {
                $existingAid = [string]$clientBindings[0].Name
                if (-not $state.agents.$id) {
                    $entry = [pscustomobject]@{ aid = $existingAid; status = 'preserved' }
                    $state.agents | Add-Member -MemberType NoteProperty -Name $id -Value $entry
                } else {
                    $entry = $state.agents.$id
                    if ($entry.aid -ne $existingAid -or $entry.status -ne 'bound') {
                        $entry.aid = $existingAid
                        $entry.status = 'preserved'
                    }
                }
                Save-AutomaticSetup $state $path
                $preservedBindings++
                Write-SetupLog "客户端 $id 已关联 AID $existingAid，保留现有关联并跳过自动创建。"
                continue
            }
            if (-not $state.agents.$id) {
                $entry = [pscustomobject]@{ aid = (New-AutomaticAgentAid $id); status = 'planned' }
                $state.agents | Add-Member -MemberType NoteProperty -Name $id -Value $entry
                Save-AutomaticSetup $state $path
            }
            $entry = $state.agents.$id
            if ($entry.aid -notmatch '^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$' -or $entry.aid -eq $state.bridgeAid) { throw '客户端进度中的 AID 无效。' }
            # 每个客户端创建前重新核验 Bridge，避免等待期间归属发生变化。
            Wait-AutomaticOwner $state.bridgeAid $state.ownerAid $Port
            Set-WizardStep 3 "自动创建并关联 $($agent.displayName)：$($entry.aid)。"
            Initialize-AutomaticAgent $id $Port
            $created = Invoke-AunCommand @('create', $entry.aid, '--owner', $state.bridgeAid) $Port
            if ($created.data.status -eq '等待 Owner 确认') {
                # 中断前已注册的身份可能没有新的申请事件，使用 SDK 同 Owner 修复继续双边确认。
                Invoke-AunCommand @('repair-owner', $entry.aid, '--owner', $state.bridgeAid) $Port | Out-Null
            }
            Wait-AutomaticOwner $entry.aid $state.bridgeAid $Port -TimeoutSeconds 120
            Set-AutomaticBinding $entry.aid $id $Port
            $entry.status = 'bound'
            Save-AutomaticSetup $state $path
            $createdBindings++
            Write-SetupLog "自动关联完成：$($entry.aid) -> $id，Owner 为 Bridge $($state.bridgeAid)。"
        } catch {
            $failures += "$id：$($_.Exception.Message)"
            Write-SetupLog "自动关联未完成：$id；$($_.Exception.Message)"
        }
    }
    $state.completed = $failures.Count -eq 0
    Save-AutomaticSetup $state $path
    if ($failures.Count) { throw "部分办公 AI 尚未完成；已完成项和待处理身份均已保存，重开向导可继续。$($failures -join '；')" }
    $message = if ($agents.Count) { "自动配置完成：Bridge $($state.bridgeAid)，新关联 $createdBindings 个办公 AI，保留已有关联 $preservedBindings 个。" } else { "Bridge $($state.bridgeAid) 已配置；未检测到已安装的办公 AI，安装客户端后重开向导即可自动关联。" }
    Set-WizardStep 3 $message
    Write-SetupLog $message
    return $state
}

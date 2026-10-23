$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$script:SetupLog = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge\setup.log'
New-Item -ItemType Directory -Force (Split-Path $script:SetupLog) | Out-Null
function Write-SetupLog {
    param([string]$Message)
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
    Add-Content -LiteralPath $script:SetupLog -Value $line -Encoding UTF8
    Write-Host $Message
}

function Invoke-AunCommand {
    param([string[]]$Arguments, [int]$Port)
    $body = @{ protocolVersion = 1; argv = @($Arguments) } | ConvertTo-Json -Depth 4
    try {
        $result = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/plugins/aun/commands" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 120
    }
    catch {
        $detail = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
        throw "AUN 命令失败（端口 $Port）：$detail"
    }
    if ($result.ok -ne $true) { throw "AUN 命令失败（端口 $Port）：$($result.message)" }
    return $result
}

function Read-Value {
    param([string]$Prompt)
    do { $value = (Read-Host $Prompt).Trim() } while (-not $value)
    return $value
}

function Resolve-SetupAid {
    param([object]$ListResult, [int]$Port, [string[]]$ExcludedAids = @())
    $knownAids = @($ListResult.data.aids | Where-Object { $_ -and $ExcludedAids -notcontains $_ } | Sort-Object -Unique)
    if ($knownAids.Count) {
        if ($knownAids.Count -eq 1) {
            Write-SetupLog "自动加载本机已有 AID：$($knownAids[0])。"
            return $knownAids[0]
        }
        Write-Host ''
        Write-Host '检测到本机已有 AID：'
        for ($i = 0; $i -lt $knownAids.Count; $i++) { Write-Host "  $($i + 1). $($knownAids[$i])" }
        $choice = Read-Host '输入序号自动加载已有 AID；直接回车创建新 AID'
        if ($choice) {
            $index = 0
            if (-not [int]::TryParse($choice, [ref]$index) -or $index -lt 1 -or $index -gt $knownAids.Count) { throw 'AID 序号无效。' }
            Write-SetupLog "已选择本机已有 AID：$($knownAids[$index - 1])。"
            return $knownAids[$index - 1]
        }
    }
    while ($true) {
        $aid = Read-Value '新 AID（示例：workbuddy11.agentid.cn）'
        if ($ExcludedAids -contains $aid) {
            Write-Host '这个 AID 已在本次向导中关联其它 App，请使用另一个 AID。'
            continue
        }
        if ($knownAids -contains $aid) {
            Write-SetupLog "AID 已存在于本机密钥库，继续使用：$aid。"
            return $aid
        }
        $owner = Read-Value 'Owner AID（示例：lihui7.agentid.cn）'
        Write-SetupLog "步骤：创建 AID $aid。"
        try {
            Invoke-AunCommand @('create', $aid, '--owner', $owner) $Port | Out-Null
            Write-SetupLog "AID 创建完成：$aid。"
            return $aid
        }
        catch {
            $message = $_.Exception.Message
            if ($message -notmatch 'IdentityConflictError|already registered|已在服务器注册') { throw }
            Write-SetupLog "AID 创建冲突：$aid 已在远端注册；返回 AID 输入步骤。"
            Write-Host "AID $aid 已在远端注册且本机没有对应密钥，请重新输入一个新的 AID。"
        }
    }
}

function Stop-BridgeDaemons {
    param([string]$CliPath)
    $normalizedCli = [IO.Path]::GetFullPath($CliPath)
    foreach ($process in @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'")) {
        $tokens = [regex]::Matches([string]$process.CommandLine, '"[^"]*"|\S+')
        if ($tokens.Count -lt 3 -or $tokens[2].Value -notin @('start', '--serve')) { continue }
        try { $processCli = [IO.Path]::GetFullPath($tokens[1].Value.Trim('"')) } catch { continue }
        if ($processCli -ine $normalizedCli) { continue }
        & taskkill.exe /PID $process.ProcessId /F | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "无法关闭旧桥接后台进程 $($process.ProcessId)" }
        Write-SetupLog "已关闭旧桥接后台进程：$($process.ProcessId)。"
    }
}

function Test-AgentInstalled {
    param([string]$Id, [int]$Port, [object[]]$AvailableAgents)
    $detected = $AvailableAgents | Where-Object { $_.id -eq $Id } | Select-Object -First 1
    if ($Id -ne 'dsh' -and $detected -and $detected.available) { return $true }
    $config = @{}
    try { $config = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/plugins/$Id/config" -TimeoutSec 15 } catch { }
    return [bool](Find-AgentExecutable $Id $config.executablePath)
}

function Find-AgentExecutable {
    param([string]$Id, [string]$ConfiguredPath)
    $apps = @{
        qwenwork = @{ File = 'QwenWorkCN.exe'; Pattern = 'qwen|qwwork|千问'; Roots = @("$env:LOCALAPPDATA\Programs\QwenWorkCN", "$env:LOCALAPPDATA\Programs\qwwork", "$env:ProgramFiles\QwenWorkCN", "${env:ProgramFiles(x86)}\QwenWorkCN") }
        doubao = @{ File = 'Doubao.exe'; Pattern = 'doubao|豆包'; Roots = @("$env:LOCALAPPDATA\Programs\Doubao", "$env:LOCALAPPDATA\Programs\豆包", "$env:ProgramFiles\Doubao", "${env:ProgramFiles(x86)}\Doubao") }
        workbuddy = @{ File = 'WorkBuddy.exe'; Pattern = 'workbuddy'; Roots = @("$env:LOCALAPPDATA\Programs\WorkBuddy", 'D:\Programs\WorkBuddy', "$env:ProgramFiles\WorkBuddy", "${env:ProgramFiles(x86)}\WorkBuddy") }
        dsh = @{ File = 'DeepSeek Harness.exe'; Pattern = 'deepseek|harness|dsh'; Roots = @($env:DSH_INSTALL_DIR, "$env:LOCALAPPDATA\Programs\DeepSeek Harness", 'D:\Programs\DeepSeek Harness', 'D:\DSH', "$env:ProgramFiles\DeepSeek Harness", "${env:ProgramFiles(x86)}\DeepSeek Harness") }
    }
    $app = $apps[$Id]
    if (-not $app) { return $null }
    $roots = @($app.Roots | Where-Object { $_ })
    if ($ConfiguredPath -and (Test-Path -LiteralPath $ConfiguredPath -PathType Leaf)) {
        $configured = [IO.Path]::GetFullPath($ConfiguredPath)
        $directory = [IO.Path]::GetDirectoryName($configured)
        $productRoot = $null
        while ($directory) {
            if ([IO.Path]::GetFileName($directory) -match $app.Pattern) { $productRoot = $directory; break }
            $parent = [IO.Path]::GetDirectoryName($directory)
            if ($parent -eq $directory) { break }
            $directory = $parent
        }
        if ($productRoot) { $roots = @($productRoot) } else { return $configured }
    } else {
        foreach ($programs in @("$env:LOCALAPPDATA\Programs", $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
            if (Test-Path -LiteralPath $programs -PathType Container) {
                $roots += @(Get-ChildItem -LiteralPath $programs -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $app.Pattern } | ForEach-Object FullName)
            }
        }
    }
    $candidates = @()
    foreach ($root in @($roots | Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Select-Object -Unique)) {
        foreach ($file in @(Get-ChildItem -LiteralPath $root -Filter $app.File -File -Recurse -ErrorAction SilentlyContinue)) {
            $version = [version]'0.0.0.0'
            $relativePath = $file.FullName.Substring($root.TrimEnd('\').Length).TrimStart('\')
            foreach ($segment in ($relativePath -split '[\\/]')) {
                if ($segment -match '(?i)(?:^|[^0-9])v?(\d+(?:\.\d+){1,3}(?:-\d+)?)$') {
                    try { $version = [version]($Matches[1] -replace '-', '.') } catch { }
                }
            }
            $candidates += [pscustomobject]@{ File = $file; Version = $version; LastWriteTimeUtc = $file.LastWriteTimeUtc }
        }
    }
    return ($candidates | Sort-Object @{ Expression = 'Version'; Descending = $true }, @{ Expression = 'LastWriteTimeUtc'; Descending = $true } | Select-Object -First 1).File.FullName
}

function Show-AgentDownloads {
    param([string[]]$InstalledIds)
    Add-Type -AssemblyName System.Windows.Forms
    $form = New-Object System.Windows.Forms.Form
    $form.Text = '未安装的办公客户端（关闭后继续配置 AID）'
    $form.ClientSize = New-Object System.Drawing.Size(500, 300)
    $form.StartPosition = 'CenterScreen'
    $form.TopMost = $true
    $form.Add_Shown({ $form.Activate(); $form.BringToFront() })
    $heading = New-Object System.Windows.Forms.Label
    $heading.Text = '客户端检测结果：已安装项保留显示，未安装项可打开官方下载入口。'
    $heading.SetBounds(20, 16, 460, 36)
    $form.Controls.Add($heading)
    $downloads = Get-AgentDownloadList $InstalledIds
    for ($i = 0; $i -lt $downloads.Count; $i++) {
        $name = New-Object System.Windows.Forms.Label
        $name.Text = $downloads[$i].Name
        $name.SetBounds(24, (58 + $i * 34), 245, 26)
        $form.Controls.Add($name)
        $status = New-Object System.Windows.Forms.Label
        if ($downloads[$i].Installed) {
            $status.Text = '已检测到'
        } else {
            $status.Text = '未检测到'
            $link = New-Object System.Windows.Forms.LinkLabel
            $link.Text = '官方下载入口'
            $link.Tag = $downloads[$i].Url
            $link.SetBounds(350, (58 + $i * 34), 125, 26)
            $link.Add_LinkClicked({ param($sender, $eventArgs) Start-Process $sender.Tag })
            $form.Controls.Add($link)
        }
        $status.SetBounds(265, (58 + $i * 34), 80, 26)
        $form.Controls.Add($status)
    }
    $retry = New-Object System.Windows.Forms.Button
    $retry.Text = '安装后重新检测'
    $retry.SetBounds(190, 250, 150, 36)
    $retry.DialogResult = [System.Windows.Forms.DialogResult]::Retry
    $form.Controls.Add($retry)
    $close = New-Object System.Windows.Forms.Button
    $close.Text = '关闭并继续'
    $close.SetBounds(350, 250, 120, 36)
    $close.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
    $form.Controls.Add($close)
    try { return $form.ShowDialog() } finally { $form.Dispose() }
}

function Get-AgentDownloadList {
    param([string[]]$InstalledIds)
    return @(
        @{ Id = 'qwenwork'; Name = '千问办公'; Url = 'https://qwenwork.cn/download' },
        @{ Id = 'doubao'; Name = '豆包'; Url = 'https://www.doubao.com/download' },
        @{ Id = 'workbuddy'; Name = 'WorkBuddy'; Url = 'https://www.workbuddy.ai/' },
        @{ Id = 'dsh'; Name = 'DeepSeek Harness（DSH）'; Url = 'https://github.com/deepseek-ai/deepseek-harness/releases' }
    ) | ForEach-Object {
        [pscustomobject]@{ Id = $_.Id; Name = $_.Name; Url = $_.Url; Installed = $InstalledIds -contains $_.Id }
    }
}

function Initialize-WorkbuddyCdp {
    $cdpReady = $false
    try {
        $targets = @(Invoke-RestMethod -Uri 'http://127.0.0.1:9229/json' -TimeoutSec 2)
        $cdpReady = @($targets | Where-Object { "$($_.title) $($_.url)" -match 'WorkBuddy' }).Count -gt 0
    } catch { }
    $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'WorkBuddy.exe'")
    $processIds = @($processes.ProcessId)
    $running = @($processes | Where-Object { $processIds -notcontains $_.ParentProcessId })
    if (-not $cdpReady -and $running.Count) {
        Write-SetupLog 'WorkBuddy 正在运行但未开启 CDP。'
        Write-Host 'WorkBuddy 正在运行但未开启 CDP。请先保存工作；需要关闭并重启 WorkBuddy 才能连接。'
        if ((Read-Host '输入 YES 关闭 WorkBuddy 并以 CDP 模式重启').Trim() -ne 'YES') { throw '已取消 WorkBuddy 重启；请保存工作、退出 WorkBuddy 后重新运行向导。' }
        foreach ($process in $running) {
            & taskkill.exe /PID $process.ProcessId /T /F | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "无法关闭 WorkBuddy 进程 $($process.ProcessId)" }
        }
        Write-SetupLog 'WorkBuddy 旧进程已关闭，将以 CDP 模式重新启动。'
    }
}

try {
    Write-SetupLog '开始安装配置向导。'
    Write-SetupLog '步骤：检查并安装 Node.js。'
    $owner = $null
    $nodeHome = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge\nodejs'
    $npmDirectory = Join-Path $env:APPDATA 'npm'
    $env:PATH = "$nodeHome;$npmDirectory;$env:PATH"
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node -or [version]((& node.exe --version) -replace '^v','') -lt [version]'22.16.0') {
        $version = '22.16.0'
        $archive = Join-Path $env:TEMP "node-v$version-win-x64.zip"
        $extract = Join-Path $env:TEMP "node-v$version-win-x64"
        Invoke-WebRequest "https://nodejs.org/dist/v$version/node-v$version-win-x64.zip" -UseBasicParsing -OutFile $archive
        $checksums = (Invoke-WebRequest "https://nodejs.org/dist/v$version/SHASUMS256.txt" -UseBasicParsing).Content
        $expected = ($checksums -split '\r?\n' | Where-Object { $_ -match "  node-v$([regex]::Escape($version))-win-x64\.zip$" }) -split '\s+'
        if (-not $expected[0] -or (Get-FileHash $archive -Algorithm SHA256).Hash -ine $expected[0]) { throw 'Node.js 安装包校验失败。' }
        Expand-Archive -Path $archive -DestinationPath $env:TEMP -Force
        New-Item -ItemType Directory -Force $nodeHome | Out-Null
        Copy-Item (Join-Path $extract '*') $nodeHome -Recurse -Force
        $env:PATH = "$nodeHome;$npmDirectory;$env:PATH"
    }
    $activeNodeVersion = [version]((& node.exe --version) -replace '^v','')
    if ($activeNodeVersion -lt [version]'22.16.0') { throw 'Node.js 版本过低，需要 22.16.0 或更高版本。请重新运行配置向导。' }
    $nodeDirectory = Split-Path (Get-Command node.exe).Source
    $npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCommand) { throw '找不到 npm，请重新运行配置向导。' }
    $npmDirectory = Split-Path $npmCommand.Source
    $npmPrefix = (& $npmCommand.Source prefix --global | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $npmPrefix) { throw '无法确定 npm 全局命令目录。' }
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $userPathEntries = @($userPath -split ';' | Where-Object { $_ })
    foreach ($pathEntry in @($nodeDirectory, $npmDirectory, $npmPrefix)) {
        if ($userPathEntries -notcontains $pathEntry) { $userPathEntries += $pathEntry }
    }
    $userPath = $userPathEntries -join ';'
    [Environment]::SetEnvironmentVariable('Path', $userPath, 'User')
    $env:PATH = (@($nodeDirectory, $npmDirectory, $npmPrefix) -join ';') + ";$env:PATH"
    Write-SetupLog "Node.js、npm 命令目录和全局 npm 目录已加入当前用户 PATH：$nodeDirectory；$npmDirectory；$npmPrefix。已打开的终端需关闭后重新打开。"
    Write-Host "Node.js 版本检查通过：$activeNodeVersion（最低要求 22.16.0）"
    Write-SetupLog "Node.js 版本检查通过：$activeNodeVersion。"
    $modulesRoot = (& $npmCommand.Source root --global | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw '无法确定 npm 全局安装目录。' }
    $bridgeCli = Join-Path $modulesRoot 'mu-agent-bridge\dist\src-ts\cli.js'
    Write-SetupLog '步骤：清理本安装目录的旧桥接后台。'
    Stop-BridgeDaemons $bridgeCli
    Write-SetupLog '步骤：下载并安装最新合并 npm 包 mu-agent-bridge@latest。'
    & $npmCommand.Source install --global mu-agent-bridge@latest --engine-strict --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { throw 'agent-bridge 安装失败。' }
    Write-SetupLog 'npm 包安装完成。'

    Write-SetupLog '步骤：启动桥接后台。'
    $daemon = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList ('"{0}" start' -f $bridgeCli) -WindowStyle Hidden -PassThru
    $stateRoot = if ($env:AGENT_BRIDGE_STATE_DIR) { $env:AGENT_BRIDGE_STATE_DIR } else { Join-Path $env:APPDATA 'agent-bridge\state' }
    $addressPath = Join-Path $stateRoot 'daemon-address.json'
    $deadline = (Get-Date).AddSeconds(180)
    $address = $null
    do {
        try {
            $candidate = Get-Content -Raw $addressPath | ConvertFrom-Json
            if ($candidate.pid -ne $daemon.Id) { throw '等待本次启动的后台写入地址。' }
            $pluginState = Invoke-RestMethod -Uri "http://127.0.0.1:$($candidate.port)/api/plugins" -TimeoutSec 2
            $aunState = $pluginState.plugins | Where-Object id -eq 'aun' | Select-Object -First 1
            if (-not $aunState -or $aunState.status -notin @('ready', 'degraded')) { throw '等待 AUN 插件就绪。' }
            $address = $candidate
        } catch { Start-Sleep -Milliseconds 500 }
    } while (-not $address -and (Get-Date) -lt $deadline)
    if (-not $address) { throw '后台服务在 180 秒内未能启动，请重新运行配置向导。' }
    $port = [int]$address.port
    Write-SetupLog "后台服务已启动，端口：$port，进程：$($daemon.Id)。"

    $list = Invoke-AunCommand @('list') $port
    Write-SetupLog '步骤：检测办公客户端并显示缺失客户端下载入口。'
    $agents = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins" -TimeoutSec 15
    do {
        $availableAgents = @()
        try { $availableAgents = @((Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/agents/availability" -TimeoutSec 15).agents) } catch { }
        $readyAgents = @($agents.plugins | Where-Object { $_.id -in @('qwenwork', 'doubao', 'workbuddy', 'dsh') -and (Test-AgentInstalled $_.id $port $availableAgents) })
        Write-SetupLog "已检测到办公客户端：$(@($readyAgents.id) -join ', ')。"
        $downloadChoice = $null
        if ($readyAgents.Count -lt 4) { $downloadChoice = Show-AgentDownloads @($readyAgents | ForEach-Object { $_.id }) }
    } while ($downloadChoice -eq [System.Windows.Forms.DialogResult]::Retry)

    Write-SetupLog '步骤：选择已有 AID 或创建新 AID。'
    $aid = Resolve-SetupAid $list $port
    Write-SetupLog "已选择 AID：$aid。"

    if (-not $readyAgents.Count) {
        Write-Host "AID 已配置：$aid。安装办公客户端并登录后，从开始菜单重新运行向导完成关联。"
        exit 0
    }
    $remainingAgents = @($readyAgents)
    $usedAids = @()
    $verifiedAgents = @()
    $failedAgents = @()
    do {
        $agent = $null
        try {
            Write-Host ''
            Write-Host '请选择要关联的已安装办公 App：'
            for ($i = 0; $i -lt $remainingAgents.Count; $i++) {
                $name = if ($remainingAgents[$i].id -eq 'workbuddy') { 'WorkBuddy' } else { $remainingAgents[$i].displayName }
                Write-Host "  $($i + 1). $name [$($remainingAgents[$i].id)]"
            }
            $agentChoice = Read-Value '选择 Agent 序号'
            $agentIndex = 0
            if (-not [int]::TryParse($agentChoice, [ref]$agentIndex) -or $agentIndex -lt 1 -or $agentIndex -gt $remainingAgents.Count) { throw 'Agent 序号无效。' }
            $agent = $remainingAgents[$agentIndex - 1].id
            Write-SetupLog "选择 Agent：$agent。"
            $agentConfig = @{}
            $executablePath = $null
            if ($agent -ne 'dsh') {
                $agentConfig = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/$agent/config" -TimeoutSec 15
                $executablePath = Find-AgentExecutable $agent $agentConfig.executablePath
            }
            if ($agent -eq 'workbuddy') {
                Initialize-WorkbuddyCdp
                Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/stop" -TimeoutSec 30 | Out-Null
                $workbuddyConfig = @{ transport = 'cdp' }
                if ($executablePath) { $workbuddyConfig.executablePath = $executablePath }
                $configBody = $workbuddyConfig | ConvertTo-Json -Depth 4
                Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($configBody)) -TimeoutSec 30 | Out-Null
                Write-SetupLog 'WorkBuddy 已设置为桌面 CDP 模式。'
            } elseif ($executablePath -and $agentConfig.executablePath -ine $executablePath) {
                $configBody = @{ executablePath = $executablePath } | ConvertTo-Json -Depth 4
                Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$port/api/plugins/$agent/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($configBody)) -TimeoutSec 30 | Out-Null
                Write-SetupLog "$agent 客户端路径已更新：$executablePath。"
            }
            Write-SetupLog "步骤：启动 Agent $agent。"
            try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/plugins/$agent/start" -TimeoutSec 120 | Out-Null }
            catch {
                if ($_.ErrorDetails.Message) { throw "启动 $agent 失败：$($_.ErrorDetails.Message)" }
                throw "启动 $agent 失败：$($_.Exception.Message)"
            }
            $agentState = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins" -TimeoutSec 15).plugins | Where-Object id -eq $agent | Select-Object -First 1
            if (-not $agentState -or $agentState.status -ne 'ready') { throw "$($agentState.displayName) 尚未就绪：$($agentState.message)" }

            if ($aid) {
                $list = Invoke-AunCommand @('list') $port
                $existingBinding = $list.data.bindings.$aid
                if ($existingBinding -and $existingBinding -ne $agent) {
                    if ((Read-Host "AID 当前绑定到 $existingBinding，确认改为 $agent？输入 YES 继续").Trim() -ne 'YES') { throw '用户取消了绑定变更。' }
                }
                Write-SetupLog "步骤：关联 AID $aid 到 $agent（后台端口：$port）。"
                try { Invoke-AunCommand @('bind', $aid, $agent) $port | Out-Null }
                catch { throw "AID 关联失败（$agent）：$($_.Exception.Message)" }
                $bindings = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/aun/identities" -TimeoutSec 15
                $agentConfig = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/$agent/config" -TimeoutSec 15
                if ($bindings.bindings.$aid -ne $agent -or $agentConfig.aid -ne $aid) { throw 'AID 关联状态回读不一致，请检查后台日志。' }
                $usedAids += $aid
                Write-SetupLog "AID 已关联：$aid -> $agent。"
            }

            Write-SetupLog '步骤：发送安装验证消息（独立新会话）。'
            $task = "请只回复：安装验证成功"
            $sessionId = 'setup:' + [guid]::NewGuid().ToString('N')
            Write-SetupLog "安装验证会话：$sessionId。"
            $headers = @{ 'x-evolcore-session-id' = $sessionId; 'x-evolcore-agent-aid' = $aid }
            $body = @{ model = $agent; messages = @(@{ role = 'user'; content = $task }); temperature = 0 } | ConvertTo-Json -Depth 8
            $response = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/agents/$agent/v1/chat/completions" -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 300
            $reply = [string]$response.choices[0].message.content
            if ($reply -notmatch '安装验证成功') { throw 'Agent 验证回复不符合预期。' }
            Write-Host ''
            Write-Host "安装验证成功：$aid -> $agent"
            Write-Host "Agent 回复：$($reply.Trim())"
            Write-SetupLog '消息验证成功。'
            $verifiedAgents += $agent
        }
        catch {
            $detail = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
            $failedAgents += $(if ($agent) { $agent } else { '未选择的客户端' })
            Write-SetupLog "当前客户端配置或验证未完成：$detail"
            Write-SetupLog "错误位置：第 $($_.InvocationInfo.ScriptLineNumber) 行。"
            Write-Host '已完成的 AID 关联会保留，可继续配置其它客户端；失败项请查看安装日志。'
        }
        $remainingAgents = @($remainingAgents | Where-Object { $_.id -ne $agent })
        if (-not $remainingAgents.Count) { break }
        if ((Read-Host '是否继续关联其它已安装办公 App？输入 YES 继续；回车结束').Trim() -ne 'YES') { break }
        Write-SetupLog '步骤：为下一个办公 App 选择其它 AID 或创建新 AID。'
        Write-Host '每个办公 App 使用独立的 AID，刚关联的 AID 不会重复使用。'
        $list = Invoke-AunCommand @('list') $port
        $aid = Resolve-SetupAid $list $port -ExcludedAids $usedAids
        Write-SetupLog "已选择 AID：$aid。"
    } while ($remainingAgents.Count)
    Write-SetupLog "本次向导验证通过的客户端：$($verifiedAgents -join ', ')。"
    if ($failedAgents.Count) { throw "以下客户端配置或验证未完成：$($failedAgents -join ', ')。已完成的关联已保留，请查看安装日志。" }

}
catch {
    if ($_.ErrorDetails.Message) { Write-SetupLog "服务端错误详情：$($_.ErrorDetails.Message)" }
    Write-SetupLog "安装配置失败：$($_.Exception.Message)"
    Write-SetupLog "错误位置：第 $($_.InvocationInfo.ScriptLineNumber) 行。"
    Write-Host "安装日志：$script:SetupLog"
    Write-Host ''
    Write-Host "安装配置失败：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

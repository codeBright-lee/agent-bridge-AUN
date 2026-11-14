$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$script:SetupLog = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge\setup.log'
New-Item -ItemType Directory -Force (Split-Path $script:SetupLog) | Out-Null
$script:WizardForm = $null
$script:WizardDetails = $null
$script:WizardBusyTimer = $null
$script:WizardBusyLabel = $null
function Write-SetupLog {
    param([string]$Message)
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
    Add-Content -LiteralPath $script:SetupLog -Value $line -Encoding UTF8
    if ($script:WizardDetails -and -not $script:WizardDetails.IsDisposed) {
        $script:WizardDetails.AppendText($line + [Environment]::NewLine)
        [System.Windows.Forms.Application]::DoEvents()
    }
}

function Read-SetupJsonFile {
    param([string]$Path)
    $json = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    return ConvertFrom-Json -InputObject $json -ErrorAction Stop
}

function Stop-SetupProcessTree {
    param([int]$ProcessId)
    if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return }
    Start-Process -FilePath taskkill.exe -ArgumentList "/PID $ProcessId /T /F" -WindowStyle Hidden -Wait | Out-Null
    try { Wait-Process -Id $ProcessId -Timeout 5 -ErrorAction SilentlyContinue } catch { }
    if (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) { throw "无法结束旧安装进程：$ProcessId。" }
}

function Stop-OldSetupProcesses {
    param([string]$ScriptPath)
    $path = [IO.Path]::GetFullPath($ScriptPath)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($old in @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'")) {
        if ($old.ProcessId -eq $PID) { continue }
        $arguments = [regex]::Matches([string]$old.CommandLine, '"[^"]*"|\S+')
        for ($i = 1; $i -lt $arguments.Count - 1; $i++) {
            if ($arguments[$i].Value -ine '-File') { continue }
            try { $oldPath = [IO.Path]::GetFullPath($arguments[$i + 1].Value.Trim('"')) } catch { break }
            if ($oldPath -ine $path) { break }
            $owner = Invoke-CimMethod -InputObject $old -MethodName GetOwnerSid
            if ($owner.ReturnValue -ne 0) { throw "无法确认旧安装进程 $($old.ProcessId) 的用户，已停止安装。" }
            if ($owner.Sid -eq $sid) {
                Stop-SetupProcessTree $old.ProcessId
                Write-SetupLog "已结束旧配置向导及其安装子进程：$($old.ProcessId)。"
            }
            break
        }
    }
}

function Initialize-WizardGui {
    Stop-OldSetupProcesses $PSCommandPath
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'mu-agent-daemon 配置向导'
    $form.ClientSize = New-Object System.Drawing.Size(820, 540)
    $form.MinimumSize = New-Object System.Drawing.Size(820, 540)
    $form.StartPosition = 'CenterScreen'
    $steps = New-Object System.Windows.Forms.ListBox
    $steps.Items.AddRange(@('1  环境与桥接服务', '2  办公客户端检测', '3  AID 身份选择', '4  关联与消息验证'))
    $steps.SetBounds(16, 20, 205, 470)
    $steps.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
    $form.Controls.Add($steps)
    $heading = New-Object System.Windows.Forms.Label
    $heading.Text = '正在准备安装向导'
    $heading.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 15, [System.Drawing.FontStyle]::Bold)
    $heading.SetBounds(245, 24, 545, 34)
    $form.Controls.Add($heading)
    $status = New-Object System.Windows.Forms.Label
    $status.Text = '正在启动…'
    $status.SetBounds(246, 68, 510, 38)
    $form.Controls.Add($status)
    $busy = New-Object System.Windows.Forms.Label
    $busy.Text = '⟳'
    $busy.Font = New-Object System.Drawing.Font('Segoe UI Symbol', 17, [System.Drawing.FontStyle]::Bold)
    $busy.ForeColor = [System.Drawing.Color]::FromArgb(0, 120, 215)
    $busy.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $busy.SetBounds(770, 65, 30, 34)
    $form.Controls.Add($busy)
    $detailsButton = New-Object System.Windows.Forms.Button
    $detailsButton.Text = '隐藏详细信息'
    $detailsButton.SetBounds(246, 112, 130, 30)
    $form.Controls.Add($detailsButton)
    $details = New-Object System.Windows.Forms.TextBox
    $details.Multiline = $true
    $details.ReadOnly = $true
    $details.ScrollBars = 'Vertical'
    $details.Font = New-Object System.Drawing.Font('Consolas', 9)
    $details.SetBounds(246, 150, 550, 340)
    $details.Visible = $true
    $form.Controls.Add($details)
    $detailsClick = {
        $details.Visible = -not $details.Visible
        $detailsButton.Text = if ($details.Visible) { '隐藏详细信息' } else { '显示详细信息' }
    }.GetNewClosure()
    $detailsButton.Add_Click($detailsClick)
    $shown = { $form.Activate(); $form.BringToFront() }.GetNewClosure()
    $form.Add_Shown($shown)
    $form.Add_FormClosed({
        # 关闭窗口必须终止安装流程，避免隐藏的 npm 进程与下次安装争用文件。
        try {
            if ($script:WizardBusyTimer) { $script:WizardBusyTimer.Stop() }
            if ($script:WizardNpmProcess -and -not $script:WizardNpmProcess.HasExited) {
                Stop-SetupProcessTree $script:WizardNpmProcess.Id
            }
            Add-Content -LiteralPath $script:SetupLog -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') 用户关闭配置向导，安装已停止。" -Encoding UTF8
            Restore-BridgeMigration
            [Environment]::Exit(0)
        } catch {
            Add-Content -LiteralPath $script:SetupLog -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') 停止安装失败：$($_.Exception.Message)" -Encoding UTF8
            [Environment]::Exit(1)
        }
    })
    $form.Show()
    $script:WizardForm = $form
    $script:WizardDetails = $details
    $script:WizardSteps = $steps
    $script:WizardStatus = $status
    $script:WizardBusyLabel = $busy
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 120
    $timer.Add_Tick({
        if (-not $script:WizardBusyLabel -or $script:WizardBusyLabel.IsDisposed) { return }
        $script:WizardBusyLabel.Text = @('◴', '◷', '◶', '◵')[$script:WizardBusyFrame % 4]
        $script:WizardBusyFrame++
    }.GetNewClosure())
    $script:WizardBusyFrame = 0
    $script:WizardBusyTimer = $timer
    $timer.Start()
    [System.Windows.Forms.Application]::DoEvents()
}

function Set-WizardStep {
    param([int]$Index, [string]$Message)
    if ($script:WizardSteps) { $script:WizardSteps.SelectedIndex = $Index }
    if ($script:WizardStatus) { $script:WizardStatus.Text = $Message }
    [System.Windows.Forms.Application]::DoEvents()
}

function Wait-WizardTask {
    param([System.Threading.Tasks.Task]$Task)
    while (-not $Task.IsCompleted) {
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 100
    }
    $Task.GetAwaiter().GetResult()
}

function Invoke-WizardDownloadFile {
    param([string]$Url, [string]$Path)
    $client = New-Object System.Net.WebClient
    try { Wait-WizardTask ($client.DownloadFileTaskAsync([uri]$Url, $Path)) }
    finally { $client.Dispose() }
}

function Invoke-WizardDownloadString {
    param([string]$Url)
    $client = New-Object System.Net.WebClient
    try { return Wait-WizardTask ($client.DownloadStringTaskAsync([uri]$Url)) }
    finally { $client.Dispose() }
}

function Get-NpmGlobalDirectory {
    param([string]$NpmPath, [ValidateSet('prefix', 'root')][string]$Operation)
    # /d 禁用用户 CMD AutoRun，避免终端美化脚本污染 npm 的路径输出。
    $rawOutput = @(& $env:ComSpec /d /c ('call "{0}" {1} --global' -f $NpmPath, $Operation) 2>&1)
    $exitCode = $LASTEXITCODE
    $lines = @($rawOutput | ForEach-Object { [string]$_ })
    $candidates = @($lines | ForEach-Object {
        $line = $_.Trim().Trim('"')
        if ($line -match '^[A-Za-z]:[\\/][^\r\n]*$') { $line }
    })
    if ($exitCode -ne 0 -or -not $candidates) {
        $detail = ($lines -join ' | ').Trim()
        throw "无法确定 npm 全局$Operation目录（退出码：$exitCode；输出：$detail）。"
    }
    $path = [IO.Path]::GetFullPath([string]($candidates | Select-Object -Last 1))
    if ($lines.Count -ne $candidates.Count) { Write-SetupLog "npm $Operation 输出包含额外文本，已过滤并使用目录：$path。" }
    return $path
}

function Invoke-WizardNpmInstall {
    param([string]$NpmPath, [ValidatePattern('^(latest|\d+\.\d+\.\d+)$')][string]$Version = 'latest')
    $installCommand = 'call "{0}" install --global mu-agent-daemon@{1} --engine-strict --no-fund --no-audit --prefer-online' -f $NpmPath, $Version
    for ($attempt = 1; $attempt -le 4; $attempt++) {
        $startInfo = New-Object System.Diagnostics.ProcessStartInfo
        $startInfo.FileName = $env:ComSpec
        $startInfo.Arguments = "/d /c $installCommand"
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $process = New-Object System.Diagnostics.Process
        $process.StartInfo = $startInfo
        if (-not $process.Start()) { throw '无法启动 npm 安装进程。' }
        $script:WizardNpmProcess = $process
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        while (-not $process.HasExited) {
            [System.Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 100
            $process.Refresh()
        }
        $process.WaitForExit()
        $script:WizardNpmProcess = $null
        $output = (($stdout.GetAwaiter().GetResult() -split '\r?\n') + ($stderr.GetAwaiter().GetResult() -split '\r?\n') | Where-Object { $_ })
        foreach ($line in $output) { Write-SetupLog $line }
        if ($process.ExitCode -eq 0) { return 0 }
        $retryable = ($output -join "`n") -match '(?i)ETARGET|No matching version found|EBUSY|resource busy or locked'
        if (-not $retryable -or $attempt -eq 4) { return $process.ExitCode }
        Write-SetupLog "npm 安装遇到版本尚未同步或文件占用，将在 $($attempt * 10) 秒后重试（$attempt/3）。"
        for ($second = 0; $second -lt ($attempt * 10); $second++) {
            [System.Windows.Forms.Application]::DoEvents()
            Start-Sleep -Seconds 1
        }
    }
    return 1
}

function Show-WizardInput {
    param([string]$Prompt, [string]$Default = '')
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.Form
    $dialog.Text = 'mu-agent-daemon 配置向导'
    $dialog.ClientSize = New-Object System.Drawing.Size(470, 155)
    $dialog.StartPosition = 'CenterParent'
    $dialog.FormBorderStyle = 'FixedDialog'
    $dialog.MinimizeBox = $false
    $dialog.MaximizeBox = $false
    $label = New-Object System.Windows.Forms.Label
    $label.Text = $Prompt
    $label.SetBounds(16, 16, 438, 42)
    $dialog.Controls.Add($label)
    $input = New-Object System.Windows.Forms.TextBox
    $input.Text = $Default
    $input.SetBounds(16, 60, 438, 26)
    $dialog.Controls.Add($input)
    $ok = New-Object System.Windows.Forms.Button
    $ok.Text = '确定'
    $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $ok.SetBounds(270, 104, 85, 30)
    $dialog.Controls.Add($ok)
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = '取消'
    $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
    $cancel.SetBounds(365, 104, 85, 30)
    $dialog.Controls.Add($cancel)
    $dialog.AcceptButton = $ok
    $dialog.CancelButton = $cancel
    try {
        if ($dialog.ShowDialog($script:WizardForm) -ne [System.Windows.Forms.DialogResult]::OK) { return '' }
        return $input.Text.Trim()
    } finally { $dialog.Dispose() }
}

function Show-WizardConfirm {
    param([string]$Message, [string]$ConfirmText = '继续')
    Add-Type -AssemblyName System.Windows.Forms
    return [System.Windows.Forms.MessageBox]::Show($script:WizardForm, $Message, 'mu-agent-daemon 配置向导', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question) -eq [System.Windows.Forms.DialogResult]::Yes
}

function Show-AidChooser {
    param([string[]]$Aids)
    if (-not $script:WizardForm) {
        $choice = Read-Host '输入序号自动加载已有 AID；直接回车创建新 AID'
        if (-not $choice) { return '' }
        $index = 0
        if (-not [int]::TryParse($choice, [ref]$index) -or $index -lt 1 -or $index -gt $Aids.Count) { throw 'AID 序号无效。' }
        return $Aids[$index - 1]
    }
    $dialog = New-Object System.Windows.Forms.Form
    $dialog.Text = '选择本机已有 AID'
    $dialog.ClientSize = New-Object System.Drawing.Size(480, 360)
    $dialog.StartPosition = 'CenterParent'
    $label = New-Object System.Windows.Forms.Label
    $label.Text = '勾选一个已有身份；如需新建，请选择“新建 AID”。'
    $label.SetBounds(16, 14, 445, 30)
    $dialog.Controls.Add($label)
    $items = New-Object System.Windows.Forms.CheckedListBox
    $items.CheckOnClick = $true
    $items.SetBounds(16, 50, 445, 235)
    [void]$items.Items.AddRange([object[]]$Aids)
    $dialog.Controls.Add($items)
    $create = New-Object System.Windows.Forms.Button
    $create.Text = '新建 AID'
    $create.DialogResult = [System.Windows.Forms.DialogResult]::Ignore
    $create.SetBounds(170, 310, 100, 32)
    $dialog.Controls.Add($create)
    $use = New-Object System.Windows.Forms.Button
    $use.Text = '使用所选 AID'
    $use.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $use.SetBounds(280, 310, 110, 32)
    $dialog.Controls.Add($use)
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = '取消'
    $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
    $cancel.SetBounds(400, 310, 60, 32)
    $dialog.Controls.Add($cancel)
    try {
        $result = $dialog.ShowDialog($script:WizardForm)
        if ($result -eq [System.Windows.Forms.DialogResult]::Ignore) { return '' }
        if ($result -ne [System.Windows.Forms.DialogResult]::OK) { throw '用户取消了 AID 选择。' }
        if ($items.CheckedItems.Count -ne 1) { throw '请勾选一个 AID 后继续。' }
        return [string]$items.CheckedItems[0]
    } finally { $dialog.Dispose() }
}

function Show-BindingPlan {
    param([string[]]$Aids, [object[]]$Agents, [int]$Port)
    $dialog = New-Object System.Windows.Forms.Form
    $dialog.Text = '选择 AID 与办公客户端'
    $dialog.ClientSize = New-Object System.Drawing.Size(760, 500)
    $dialog.StartPosition = 'CenterParent'
    $label = New-Object System.Windows.Forms.Label
    $label.Text = '勾选要使用的 AID，并为每个 AID 选择一个已检测到的办公客户端。每个客户端使用独立 AID。'
    $label.SetBounds(16, 14, 715, 36)
    $dialog.Controls.Add($label)
    $grid = New-Object System.Windows.Forms.DataGridView
    $grid.AllowUserToAddRows = $false
    $grid.AllowUserToDeleteRows = $false
    $grid.MultiSelect = $false
    $grid.RowHeadersVisible = $false
    $grid.AutoSizeColumnsMode = 'Fill'
    $grid.SetBounds(16, 58, 715, 330)
    $selectedColumn = New-Object System.Windows.Forms.DataGridViewCheckBoxColumn
    $selectedColumn.HeaderText = '选择'
    $selectedColumn.FillWeight = 18
    [void]$grid.Columns.Add($selectedColumn)
    $aidColumn = New-Object System.Windows.Forms.DataGridViewTextBoxColumn
    $aidColumn.HeaderText = 'AID'
    $aidColumn.ReadOnly = $true
    $aidColumn.FillWeight = 48
    [void]$grid.Columns.Add($aidColumn)
    $agentColumn = New-Object System.Windows.Forms.DataGridViewComboBoxColumn
    $agentColumn.HeaderText = '关联办公客户端'
    $agentColumn.FillWeight = 34
    $agentLabels = @{}
    foreach ($agent in $Agents) {
        $labelText = "$($agent.displayName) [$($agent.id)]"
        $agentLabels[$labelText] = $agent.id
        [void]$agentColumn.Items.Add($labelText)
    }
    [void]$grid.Columns.Add($agentColumn)
    foreach ($aid in @($Aids | Sort-Object -Unique)) { [void]$grid.Rows.Add($false, $aid, $null) }
    $dialog.Controls.Add($grid)
    $newAid = New-Object System.Windows.Forms.Button
    $newAid.Text = '新建 AID'
    $newAid.SetBounds(16, 408, 100, 32)
    $dialog.Controls.Add($newAid)
    $ok = New-Object System.Windows.Forms.Button
    $ok.Text = '关联并验证'
    $ok.SetBounds(525, 408, 105, 32)
    $dialog.Controls.Add($ok)
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = '取消'
    $cancel.SetBounds(645, 408, 85, 32)
    $dialog.Controls.Add($cancel)
    $newAidClick = {
        try {
            $aid = Show-WizardInput '新 AID（示例：workbuddy11.agentid.cn）'
            if (-not $aid) { return }
            $owner = Show-WizardInput 'Owner AID（示例：lihui7.agentid.cn）'
            if (-not $owner) { return }
            Write-SetupLog "步骤：创建 AID $aid。"
            Invoke-AunCommand @('create', $aid, '--owner', $owner) $Port | Out-Null
            $rowIndex = $grid.Rows.Add($true, $aid, $null)
            $grid.CurrentCell = $grid.Rows[$rowIndex].Cells[2]
            Write-SetupLog "AID 创建完成：$aid。"
        } catch { [System.Windows.Forms.MessageBox]::Show($dialog, $_.Exception.Message, 'AID 创建失败', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error) | Out-Null }
    }.GetNewClosure()
    $newAid.Add_Click($newAidClick)
    $okClick = {
        [void]$grid.EndEdit()
        $plan = @()
        foreach ($row in $grid.Rows) {
            if (-not [bool]$row.Cells[0].Value) { continue }
            $aid = [string]$row.Cells[1].Value
            $agentLabel = [string]$row.Cells[2].Value
            if (-not $agentLabel) { [System.Windows.Forms.MessageBox]::Show($dialog, "请选择 $aid 要关联的办公客户端。", '关联配置不完整') | Out-Null; return }
            $agentId = $agentLabels[$agentLabel]
            $plan += [pscustomobject]@{ Aid = $aid; Agent = $agentId }
        }
        if (-not $plan.Count) { [System.Windows.Forms.MessageBox]::Show($dialog, '请至少勾选一行 AID。', '关联配置不完整') | Out-Null; return }
        $duplicate = @($plan | Group-Object Agent | Where-Object Count -gt 1)
        if ($duplicate.Count) { [System.Windows.Forms.MessageBox]::Show($dialog, "每个办公客户端只能关联一个 AID：$($duplicate.Name -join '、')。", '关联配置不完整') | Out-Null; return }
        $dialog.Tag = $plan
        $dialog.DialogResult = [System.Windows.Forms.DialogResult]::OK
        $dialog.Close()
    }.GetNewClosure()
    $ok.Add_Click($okClick)
    $cancelClick = { $dialog.DialogResult = [System.Windows.Forms.DialogResult]::Cancel; $dialog.Close() }.GetNewClosure()
    $cancel.Add_Click($cancelClick)
    try {
        if ($dialog.ShowDialog($script:WizardForm) -ne [System.Windows.Forms.DialogResult]::OK) { throw '用户取消了关联配置。' }
        return @($dialog.Tag)
    } finally { $dialog.Dispose() }
}

function Read-Host {
    param([string]$Prompt)
    if ($Prompt -match '输入 YES|确认改为') { return $(if (Show-WizardConfirm $Prompt 'YES') { 'YES' } else { '' }) }
    return Show-WizardInput $Prompt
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
    do {
        $value = (Read-Host $Prompt).Trim()
        if (-not $value -and $script:WizardForm) { [System.Windows.Forms.MessageBox]::Show($script:WizardForm, '此项不能为空。', 'mu-agent-daemon 配置向导') | Out-Null }
    } while (-not $value)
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
        $choice = Show-AidChooser $knownAids
        if ($choice) {
            Write-SetupLog "已选择本机已有 AID：$choice。"
            return $choice
        }
    }
    while ($true) {
        $aid = Read-Value '新 AID（示例：workbuddy11.agentid.cn）'
        if ($ExcludedAids -contains $aid) {
            $message = '这个 AID 已在本次向导中关联其它 App，请使用另一个 AID。'
            if ($script:WizardForm) { [System.Windows.Forms.MessageBox]::Show($script:WizardForm, $message, 'AID 已使用') | Out-Null } else { Write-Host $message }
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
            $message = "AID $aid 已在远端注册，但本机没有对应密钥。请重新输入一个新的 AID。"
            if ($script:WizardForm) { [System.Windows.Forms.MessageBox]::Show($script:WizardForm, $message, 'AID 已注册') | Out-Null } else { Write-Host $message }
        }
    }
}

function Restore-BridgeMigration {
    if (-not $script:BridgeMigrationComplete -and ($script:BridgeMigrationBackups -or $script:BridgeMigrationInstalling -or $script:BridgeTask)) {
        if ($script:BridgeMigrationDaemon) { Stop-Process -Id $script:BridgeMigrationDaemon.Id -Force -ErrorAction SilentlyContinue }
        if ($script:BridgeMigrationInstalling -and (Test-Path -LiteralPath $script:BridgeMigrationNewRoot)) {
            Remove-Item -LiteralPath $script:BridgeMigrationNewRoot -Recurse -Force -ErrorAction Stop
        }
        $script:BridgeMigrationInstalling = $false
        $script:BridgeMigrationDaemon = $null
        $backups = @($script:BridgeMigrationBackups)
        [array]::Reverse($backups)
        foreach ($entry in $backups) {
            if (-not (Test-Path -LiteralPath $entry.Backup)) { throw "迁移备份不存在，保留原路径：$($entry.Backup)" }
            if (Test-Path -LiteralPath $entry.Path) { Remove-Item -LiteralPath $entry.Path -Recurse -Force -ErrorAction Stop }
            Move-Item -LiteralPath $entry.Backup -Destination $entry.Path -ErrorAction Stop
            $script:BridgeMigrationBackups = @($script:BridgeMigrationBackups | Where-Object { $_.Backup -ne $entry.Backup })
        }
        if ($script:BridgeMigrationPaths) { [IO.File]::WriteAllBytes($script:BridgeMigrationPaths.File, $script:BridgeMigrationPaths.Bytes) }
        $script:BridgeMigrationBackups = @()
        $script:BridgeMigrationInstalling = $false
        if ($script:BridgeTask) {
            if ((Export-ScheduledTask -TaskName 'mab' -ErrorAction Stop) -ne $script:BridgeTaskXml) {
                try { Register-ScheduledTask -TaskName 'mab' -Xml $script:BridgeTaskXml -Force -ErrorAction Stop | Out-Null }
                catch {
                    $xml64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script:BridgeTaskXml))
                    $restoreScript = '$ErrorActionPreference = ''Stop''; $xml = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String(''{0}'')); Register-ScheduledTask -TaskName ''mab'' -Xml $xml -Force -ErrorAction Stop | Out-Null' -f $xml64
                    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($restoreScript))
                    $repair = Start-Process -FilePath 'powershell.exe' -ArgumentList "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded" -Verb RunAs -Wait -PassThru -ErrorAction Stop
                    if ($repair.ExitCode -ne 0) { throw "恢复旧 mab 任务失败，备份已保留；退出码：$($repair.ExitCode)" }
                }
            }
            Start-ScheduledTask -TaskName 'mab' -ErrorAction Stop
            $script:BridgeTask = $null
        }
        Write-SetupLog '新后台迁移未完成，已恢复旧安装和启动任务。'
    }
}

function Stop-BridgeDaemons {
    param([string]$CliPath)
    $normalizedCli = [IO.Path]::GetFullPath($CliPath)
    $script:OldBridgeRoots = @((Split-Path (Split-Path (Split-Path $normalizedCli -Parent) -Parent) -Parent))
    $script:BridgeMigrationNewRoot = Split-Path (Split-Path (Split-Path $normalizedCli -Parent) -Parent) -Parent
    $script:BridgeTask = Get-ScheduledTask -TaskName 'mab' -ErrorAction SilentlyContinue
    $script:BridgeTaskXml = if ($script:BridgeTask) { Export-ScheduledTask -TaskName 'mab' } else { $null }
    if ($script:BridgeTask) {
        try { & schtasks.exe /End /TN mab | Out-Null } catch { }
        try { Stop-ScheduledTask -TaskName 'mab' -ErrorAction Stop } catch { Write-SetupLog "结束旧 mab 启动任务时跳过权限受限调用：$($_.Exception.Message)" }
        Write-SetupLog '已停止旧 mab 启动任务。'
    }
    foreach ($command in @(Get-Command mab.cmd, agent-bridge.cmd -All -ErrorAction SilentlyContinue)) {
        foreach ($packageName in @('mu-agent-bridge', 'mu-agent-daemon')) { $script:OldBridgeRoots += Join-Path (Split-Path $command.Source -Parent) ('node_modules\' + $packageName) }
    }
    $pathsFile = Join-Path $env:USERPROFILE '.mab\paths.json'
    if (Test-Path -LiteralPath $pathsFile) {
        $oldPaths = Read-SetupJsonFile $pathsFile
        if ($oldPaths.cli -match '[\\/]node_modules[\\/]mu-agent-(?:bridge|daemon)[\\/]dist[\\/]src-ts[\\/]cli\.js$') {
            $script:OldBridgeRoots += Split-Path (Split-Path (Split-Path $oldPaths.cli -Parent) -Parent) -Parent
        }
    }
    foreach ($process in @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'")) {
        $tokens = [regex]::Matches([string]$process.CommandLine, '"[^"]*"|\S+')
        if ($tokens.Count -lt 3 -or $tokens[2].Value -notin @('start', '--serve')) { continue }
        try { $processCli = [IO.Path]::GetFullPath($tokens[1].Value.Trim('"')) } catch { continue }
        $processRoot = Split-Path (Split-Path (Split-Path $processCli -Parent) -Parent) -Parent
        if ($processCli -ine $normalizedCli -and $processCli -notmatch '[\\/]node_modules[\\/]mu-agent-(?:bridge|daemon)[\\/]dist[\\/]src-ts[\\/]cli\.js$') {
            if ($processCli -notmatch '[\\/]dist[\\/]src-ts[\\/]cli\.js$') { continue }
            try { $processPackage = Read-SetupJsonFile (Join-Path $processRoot 'package.json') } catch { continue }
            if ($processPackage.name -notin @('mu-agent-bridge', 'mu-agent-daemon')) { continue }
        }
        # 解包或源码目录中的旧后台也要停止，但仅自动删除 npm 全局安装目录。
        if ($processRoot -match '[\\/]node_modules[\\/]mu-agent-(?:bridge|daemon)$') { $script:OldBridgeRoots += $processRoot }
        try { & taskkill.exe /PID $process.ProcessId /F | Out-Null } catch { }
        try { Wait-Process -Id $process.ProcessId -Timeout 5 -ErrorAction SilentlyContinue } catch { }
        if (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue) {
            Write-SetupLog "旧 mab 进程 $($process.ProcessId) 未及时退出，继续强制结束。"
            try { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue } catch { }
            try { Wait-Process -Id $process.ProcessId -Timeout 10 -ErrorAction SilentlyContinue } catch { }
        }
        if (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue) { throw "无法结束旧桥接后台进程：$($process.ProcessId)" }
        Write-SetupLog "已关闭旧桥接后台进程：$($process.ProcessId)。"
    }
}

function Update-MabScheduledTask {
    param([string]$NodePath, [string]$CliPath)
    $pathsFile = Join-Path $env:USERPROFILE '.mab\paths.json'
    if (Test-Path -LiteralPath $pathsFile) {
        $script:BridgeMigrationPaths = @{ File = $pathsFile; Bytes = [IO.File]::ReadAllBytes($pathsFile) }
        @{ node = $NodePath; cli = $CliPath } | ConvertTo-Json | Set-Content -LiteralPath $pathsFile -Encoding UTF8
    }
    if ($script:BridgeTask) {
        try {
            $action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"{0}" start' -f $CliPath) -WorkingDirectory (Split-Path $CliPath -Parent)
            Set-ScheduledTask -TaskName 'mab' -Action $action -ErrorAction Stop | Out-Null
            if ($script:BridgeTask.Settings.Enabled) { Enable-ScheduledTask -TaskName 'mab' -ErrorAction Stop | Out-Null }
            Write-SetupLog '旧 mab 启动任务已改为本次安装的新版本。'
        } catch {
            Write-SetupLog '更新旧 mab 启动任务需要管理员权限，将请求系统授权，避免旧版本被再次启动。'
            $taskScript = '$ErrorActionPreference = ''Stop''; $action = New-ScheduledTaskAction -Execute ''{0}'' -Argument ''"{1}" start'' -WorkingDirectory ''{2}''; Set-ScheduledTask -TaskName ''mab'' -Action $action -ErrorAction Stop | Out-Null' -f $NodePath.Replace("'", "''"), $CliPath.Replace("'", "''"), (Split-Path $CliPath -Parent).Replace("'", "''")
            if ($script:BridgeTask.Settings.Enabled) { $taskScript += '; Enable-ScheduledTask -TaskName ''mab'' -ErrorAction Stop | Out-Null' }
            $encodedTask = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($taskScript))
            try {
                $repair = Start-Process -FilePath 'powershell.exe' -ArgumentList "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encodedTask" -Verb RunAs -Wait -PassThru -ErrorAction Stop
                if ($repair.ExitCode -ne 0) { throw "退出码：$($repair.ExitCode)" }
            } catch { throw "旧 mab 启动任务未能更新，停止关联以免重新启动旧版本：$($_.Exception.Message)" }
            Write-SetupLog '旧 mab 启动任务已通过管理员权限更新为本次安装的新版本。'
        }
    }
}

function Remove-OldBridgeInstallations {
    $script:BridgeMigrationBackups = @()
    foreach ($path in @($script:OldBridgeRoots | Select-Object -Unique)) {
        if (-not (Test-Path -LiteralPath $path -PathType Container)) { continue }
        $packageFile = Join-Path $path 'package.json'
        if ($path -notmatch '[\\/]node_modules[\\/]mu-agent-(?:bridge|daemon)$' -or -not (Test-Path -LiteralPath $packageFile)) { throw "无法确认旧 mab 安装目录，停止清理：$path" }
        $package = Read-SetupJsonFile $packageFile
        if ($package.name -notin @('mu-agent-bridge', 'mu-agent-daemon')) { throw "旧 mab 目录包名不匹配，停止清理：$path" }
        $prefix = Split-Path (Split-Path $path -Parent) -Parent
        # npm 会清理 node_modules 内的额外目录，备份必须放在其外。
        $backupRoot = Join-Path $prefix ('.mab-migration-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $backupRoot -ErrorAction Stop | Out-Null
        $backup = Join-Path $backupRoot (Split-Path $path -Leaf)
        Move-Item -LiteralPath $path -Destination $backup -ErrorAction Stop
        $script:BridgeMigrationBackups += @{ Path = $path; Backup = $backup }
        foreach ($name in @('mab', 'mab.cmd', 'mab.ps1', 'agent-bridge', 'agent-bridge.cmd', 'agent-bridge.ps1')) {
            $shim = Join-Path $prefix $name
            if ((Test-Path -LiteralPath $shim -PathType Leaf) -and (Get-Content -LiteralPath $shim -Raw) -match 'mu-agent-(?:bridge|daemon)[\\/]dist[\\/]src-ts[\\/]cli\.js') {
                $shimBackup = Join-Path $backupRoot $name
                Move-Item -LiteralPath $shim -Destination $shimBackup -ErrorAction Stop
                $script:BridgeMigrationBackups += @{ Path = $shim; Backup = $shimBackup }
            }
        }
        Write-SetupLog "已清理旧 mab 目录：$path（$($package.version)）。旧包及命令已备份，AID、密钥和用户配置保留。"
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
        qwenwork = @{ Files = @('QwenWorkCN.exe'); Pattern = 'qwen|qwwork|千问'; Roots = @("$env:LOCALAPPDATA\Programs\QwenWorkCN", "$env:LOCALAPPDATA\Programs\qwwork", "$env:ProgramFiles\QwenWorkCN", "${env:ProgramFiles(x86)}\QwenWorkCN") }
        doubao = @{ Files = @('Doubao.exe'); Pattern = 'doubao|豆包'; Roots = @("$env:LOCALAPPDATA\Programs\Doubao", "$env:LOCALAPPDATA\Programs\豆包", "$env:ProgramFiles\Doubao", "${env:ProgramFiles(x86)}\Doubao") }
        workbuddy = @{ Files = @('WorkBuddy.exe', 'WorkBuddyAI.exe'); Pattern = 'workbuddy'; Roots = @("$env:LOCALAPPDATA\Programs\WorkBuddy", "$env:LOCALAPPDATA\Programs\WorkBuddyAI", 'D:\Programs\WorkBuddy', 'D:\Programs\WorkBuddyAI', "$env:ProgramFiles\WorkBuddy", "$env:ProgramFiles\WorkBuddyAI", "${env:ProgramFiles(x86)}\WorkBuddy", "${env:ProgramFiles(x86)}\WorkBuddyAI") }
        dsh = @{ Files = @('DeepSeek Harness.exe'); Pattern = 'deepseek|harness|dsh'; Roots = @($env:DSH_INSTALL_DIR, "$env:LOCALAPPDATA\Programs\DeepSeek Harness", 'D:\Programs\DeepSeek Harness', 'D:\DSH', "$env:ProgramFiles\DeepSeek Harness", "${env:ProgramFiles(x86)}\DeepSeek Harness") }
    }
    $app = $apps[$Id]
    if (-not $app) { return $null }
    $roots = @($app.Roots | Where-Object { $_ })
    foreach ($process in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -in $app.Files })) {
        if (-not $process.ExecutablePath) { continue }
        $directory = Split-Path -Parent $process.ExecutablePath
        $roots += $directory
        while ($directory) {
            if ([IO.Path]::GetFileName($directory) -match $app.Pattern) { $roots += $directory; break }
            $directory = [IO.Path]::GetDirectoryName($directory)
        }
    }
    $uninstallKeys = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')
    foreach ($entry in @(Get-ItemProperty $uninstallKeys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match $app.Pattern })) {
        if ($entry.InstallLocation) { $roots += $entry.InstallLocation.Trim('"') }
        if ($entry.DisplayIcon) {
            $icon = ([string]$entry.DisplayIcon -replace ',\s*-?\d+\s*$', '').Trim('"')
            $roots += Split-Path -Parent $icon
        }
    }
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
        if ($productRoot) { $roots += $productRoot } else { $roots += Split-Path -Parent $configured }
    } else {
        $programDirectories = @("$env:LOCALAPPDATA\Programs", $env:ProgramFiles, ${env:ProgramFiles(x86)})
        foreach ($drive in @(Get-PSDrive -PSProvider FileSystem)) {
            foreach ($folder in @('Programs', 'Program Files', 'Program Files (x86)')) { $programDirectories += Join-Path $drive.Root $folder }
        }
        foreach ($programs in @($programDirectories | Select-Object -Unique)) {
            if (Test-Path -LiteralPath $programs -PathType Container) {
                $roots += @(Get-ChildItem -LiteralPath $programs -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $app.Pattern } | ForEach-Object FullName)
            }
        }
    }
    $candidates = @()
    foreach ($root in @($roots | Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Select-Object -Unique)) {
        foreach ($fileName in $app.Files) {
            foreach ($file in @(Get-ChildItem -LiteralPath $root -Filter $fileName -File -Recurse -ErrorAction SilentlyContinue)) {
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
    $shown = { $form.Activate(); $form.BringToFront() }.GetNewClosure()
    $form.Add_Shown($shown)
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
            $linkClicked = { param($sender, $eventArgs) Start-Process $sender.Tag }.GetNewClosure()
            $link.Add_LinkClicked($linkClicked)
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
        @{ Id = 'dsh'; Name = 'DeepSeek Harness（DSH）'; Url = 'https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe' }
    ) | ForEach-Object {
        [pscustomobject]@{ Id = $_.Id; Name = $_.Name; Url = $_.Url; Installed = $InstalledIds -contains $_.Id }
    }
}

function Initialize-WorkbuddyCdp {
    $processes = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('WorkBuddy.exe', 'WorkBuddyAI.exe') })
    if ($processes.Count) {
        Write-SetupLog 'WorkBuddy 正在运行，将请求 mab 后台清理旧进程并以 CDP 模式重启。'
        if ($script:WizardForm) {
            if (-not (Show-WizardConfirm '请先保存 WorkBuddy 中的工作。mab 后台将关闭旧进程（包括已开启 CDP 的进程），并使用原用户数据目录以 CDP 模式重启。是否继续？')) { throw '已取消 WorkBuddy 重启；请保存工作后重试。' }
        } elseif ((Read-Host '输入 YES 关闭 WorkBuddy 并以 CDP 模式重启').Trim() -ne 'YES') { throw '已取消 WorkBuddy 重启；请保存工作、退出 WorkBuddy 后重新运行向导。' }
    }
}

function Invoke-GuiBindingPlan {
    param([string[]]$Aids, [object[]]$Agents, [int]$Port)
    $plan = Show-BindingPlan $Aids $Agents $Port
    $verified = @()
    $failed = @()
    foreach ($item in $plan) {
        $agent = $item.Agent
        $aid = $item.Aid
        try {
            $agentConfig = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/$agent/config" -TimeoutSec 15
            $executablePath = Find-AgentExecutable $agent $agentConfig.executablePath
            Set-WizardStep 3 "正在配置 $agent：准备客户端和 AID $aid。"
            if ($agent -eq 'workbuddy') {
                Initialize-WorkbuddyCdp
                Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/stop" -TimeoutSec 30 | Out-Null
                $workbuddyConfig = @{ transport = 'cdp' }
                if ($executablePath) { $workbuddyConfig.executablePath = $executablePath }
                $configBody = $workbuddyConfig | ConvertTo-Json -Depth 4
                Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($configBody)) -TimeoutSec 30 | Out-Null
                Write-SetupLog '步骤：由 mab 后台清理并重启 WorkBuddy（包括已有 CDP 进程）。'
                Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/restart-desktop" -TimeoutSec 120 | Out-Null
            } elseif ($executablePath -and $agentConfig.executablePath -ine $executablePath) {
                $configBody = @{ executablePath = $executablePath } | ConvertTo-Json -Depth 4
                Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$port/api/plugins/$agent/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($configBody)) -TimeoutSec 30 | Out-Null
            }
            Write-SetupLog "步骤：启动 Agent $agent。"
            Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/plugins/$agent/start" -TimeoutSec 120 | Out-Null
            $agentState = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins" -TimeoutSec 15).plugins | Where-Object id -eq $agent | Select-Object -First 1
            if (-not $agentState -or $agentState.status -ne 'ready') { throw "$($agentState.displayName) 尚未就绪：$($agentState.message)" }
            $aunState = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/aun/identities" -TimeoutSec 15
            $existingBinding = $aunState.bindings.$aid
            if ($existingBinding -and $existingBinding -ne $agent -and -not (Show-WizardConfirm "AID $aid 当前绑定到 $existingBinding，是否改为 $agent？")) { throw '用户取消了绑定变更。' }
            Write-SetupLog "步骤：关联 AID $aid 到 $agent。"
            $bindingBody = @{ aid = $aid } | ConvertTo-Json -Depth 3
            Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$port/api/plugins/$agent/aid" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($bindingBody)) -TimeoutSec 120 | Out-Null
            $bindings = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/aun/identities" -TimeoutSec 15
            if ($bindings.bindings.$aid -ne $agent) { throw 'AID 关联状态回读不一致，请检查后台日志。' }
            Write-SetupLog '步骤：发送安装验证消息（独立新会话）。'
            $sessionId = 'setup:' + [guid]::NewGuid().ToString('N')
            $headers = @{ 'x-evolcore-session-id' = $sessionId; 'x-evolcore-agent-aid' = $aid }
            # DSH 接收真实持久化会话 ID，首次验证不能传入随机的逻辑会话 ID。
            if ($agent -eq 'dsh') { $headers = @{} }
            $body = @{ model = $agent; messages = @(@{ role = 'user'; content = '请只回复：安装验证成功' }); temperature = 0 } | ConvertTo-Json -Depth 8
            $response = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/agents/$agent/v1/chat/completions" -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 300
            $reply = [string]$response.choices[0].message.content
            if ($reply -notmatch '安装验证成功') { throw 'Agent 验证回复不符合预期。' }
            Write-SetupLog "安装验证成功：$aid -> $agent。"
            $verified += $agent
        } catch {
            $failed += $agent
            $detail = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
            Write-SetupLog "当前客户端配置或验证未完成：$detail"
            Write-SetupLog "错误位置：第 $($_.InvocationInfo.ScriptLineNumber) 行。"
        }
    }
    if ($failed.Count) { throw "以下客户端配置或验证未完成：$($failed -join ', ')。已完成的关联已保留，请查看安装日志。" }
    Write-SetupLog "本次向导验证通过的客户端：$($verified -join ', ')。"
}

try {
    Initialize-WizardGui
    Set-WizardStep 0 '检查 Node.js、npm 并准备桥接后台。'
    Write-SetupLog '开始安装配置向导。'
    Write-SetupLog '步骤：检查并安装 Node.js。'
    $owner = $null
    $nodeHome = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge\nodejs'
    $npmDirectory = Join-Path $env:APPDATA 'npm'
    $env:PATH = "$nodeHome;$npmDirectory;$env:PATH"
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node -or [version]((& node.exe --version) -replace '^v','') -lt [version]'22.16.0') {
        Set-WizardStep 0 '正在下载并安装 Node.js 22.16.0。'
        $version = '22.16.0'
        $archive = Join-Path $env:TEMP "node-v$version-win-x64.zip"
        $extract = Join-Path $env:TEMP "node-v$version-win-x64"
        Invoke-WizardDownloadFile "https://nodejs.org/dist/v$version/node-v$version-win-x64.zip" $archive
        $checksums = Invoke-WizardDownloadString "https://nodejs.org/dist/v$version/SHASUMS256.txt"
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
    $npmPrefix = Get-NpmGlobalDirectory $npmCommand.Source 'prefix'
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
    $modulesRoot = Get-NpmGlobalDirectory $npmCommand.Source 'root'
    $bridgeCli = Join-Path $modulesRoot 'mu-agent-daemon\dist\src-ts\cli.js'
    Write-SetupLog '步骤：停止旧 mab 启动任务和后台，删除旧版本。'
    Stop-BridgeDaemons $bridgeCli
    Remove-OldBridgeInstallations
    $script:BridgeMigrationInstalling = $true
    Set-WizardStep 0 '正在下载并安装最新版桥接 npm 包。'
    Write-SetupLog '步骤：下载并安装最新合并 npm 包 mu-agent-daemon@latest。'
    $npmExitCode = Invoke-WizardNpmInstall $npmCommand.Source
    Write-SetupLog "npm 安装退出码：$npmExitCode。"
    if ($npmExitCode -ne 0) { throw "agent-bridge 安装失败，npm 退出码：$npmExitCode。" }
    # 此版本起支持 DSH executablePath 和关联时停用 EvolCore 原 Agent。
    $minimumCoreVersion = [version]'1.0.88'
    $bridgePackageFile = Join-Path $modulesRoot 'mu-agent-daemon\package.json'
    $installedPackage = Read-SetupJsonFile $bridgePackageFile
    if ($installedPackage.name -ne 'mu-agent-daemon') { throw 'npm 安装结果包名不匹配。' }
    if ([version]$installedPackage.version -lt $minimumCoreVersion) {
        Write-SetupLog "npm latest 尚未同步（$($installedPackage.version)），自动补装最低修复版 $minimumCoreVersion。"
        $npmExitCode = Invoke-WizardNpmInstall $npmCommand.Source "$minimumCoreVersion"
        if ($npmExitCode -ne 0) { throw "补装核心失败，npm 退出码：$npmExitCode。" }
        $installedPackage = Read-SetupJsonFile $bridgePackageFile
        if ($installedPackage.name -ne 'mu-agent-daemon' -or [version]$installedPackage.version -lt $minimumCoreVersion) { throw '补装后核心版本仍低于安装器要求，停止关联。' }
    }
    Write-SetupLog "已安装核心版本：$($installedPackage.version)。"
    Write-SetupLog 'npm 包安装完成。'

    Set-WizardStep 0 '正在启动桥接后台并等待 AUN 就绪。'
    Write-SetupLog '步骤：启动桥接后台。'
    $daemon = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList ('"{0}" start' -f $bridgeCli) -WindowStyle Hidden -PassThru
    $script:BridgeMigrationDaemon = $daemon
    $stateRoot = if ($env:AGENT_BRIDGE_STATE_DIR) { $env:AGENT_BRIDGE_STATE_DIR } else { Join-Path $env:APPDATA 'agent-bridge\state' }
    $addressPath = Join-Path $stateRoot 'daemon-address.json'
    $deadline = (Get-Date).AddSeconds(180)
    $address = $null
    do {
        [System.Windows.Forms.Application]::DoEvents()
        try {
            $candidate = Read-SetupJsonFile $addressPath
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
    Write-SetupLog ('本次后台加载的插件版本：' + (($pluginState.plugins | ForEach-Object { "$($_.id)@$($_.version)" }) -join '，') + '。')
    Update-MabScheduledTask (Get-Command node.exe).Source $bridgeCli
    $script:BridgeMigrationComplete = $true

    $list = Invoke-AunCommand @('list') $port
    Set-WizardStep 1 '检测桌面客户端并提供官方下载入口。'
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

    # 千问办公未安装时清理旧版残留的 qwenwork 显式绑定，避免后台继续接管这些 AID。
    if (-not @($readyAgents.id -contains 'qwenwork')) {
        $staleQwenBindings = @($list.data.bindings.psobject.Properties | Where-Object { $_.Value -eq 'qwenwork' })
        foreach ($binding in $staleQwenBindings) {
            try {
                [void](Invoke-AunCommand @('unbind', [string]$binding.Name) $port)
                Write-SetupLog "已自动解除未安装千问办公的残留绑定：$($binding.Name)。"
            } catch {
                Write-SetupLog "自动解除千问办公残留绑定失败：$($binding.Name)：$($_.Exception.Message)"
            }
        }
        if ($staleQwenBindings.Count -gt 0) { $list = Invoke-AunCommand @('list') $port }
    }

    if ($script:WizardForm) {
        if (-not $readyAgents.Count) {
            Set-WizardStep 2 '没有检测到可关联的办公客户端，先选择或创建 AID。'
            $aid = Resolve-SetupAid $list $port
            [System.Windows.Forms.MessageBox]::Show($script:WizardForm, "AID 已配置：$aid。安装办公客户端并登录后，从开始菜单重新运行向导完成关联。", '配置已保存') | Out-Null
            exit 0
        }
        Set-WizardStep 2 '选择 AID 并为客户端建立关联计划。'
        if (-not @($list.data.aids).Count) {
            [void](Resolve-SetupAid $list $port)
            $list = Invoke-AunCommand @('list') $port
        }
        Invoke-GuiBindingPlan @($list.data.aids) $readyAgents $port
        $script:WizardStatus.Text = '配置完成。所有已选择客户端均已通过消息验证。'
        [System.Windows.Forms.MessageBox]::Show($script:WizardForm, '配置已完成，所选客户端均已通过消息验证。', 'mu-agent-daemon 配置向导', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null
        exit 0
    }

    Set-WizardStep 2 '选择已有 AID 或创建新身份。'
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
            $agentConfig = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/$agent/config" -TimeoutSec 15
            $executablePath = Find-AgentExecutable $agent $agentConfig.executablePath
            if ($agent -eq 'workbuddy') {
                Initialize-WorkbuddyCdp
                Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/stop" -TimeoutSec 30 | Out-Null
                $workbuddyConfig = @{ transport = 'cdp' }
                if ($executablePath) { $workbuddyConfig.executablePath = $executablePath }
                $configBody = $workbuddyConfig | ConvertTo-Json -Depth 4
                Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/config" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($configBody)) -TimeoutSec 30 | Out-Null
                Write-SetupLog '步骤：由 mab 后台清理并重启 WorkBuddy（包括已有 CDP 进程）。'
                Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/plugins/workbuddy/restart-desktop" -TimeoutSec 120 | Out-Null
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
                $aunState = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/aun/identities" -TimeoutSec 15
                $existingBinding = $aunState.bindings.$aid
                if ($existingBinding -and $existingBinding -ne $agent) {
                    if ((Read-Host "AID 当前绑定到 $existingBinding，确认改为 $agent？输入 YES 继续").Trim() -ne 'YES') { throw '用户取消了绑定变更。' }
                }
                Write-SetupLog "步骤：关联 AID $aid 到 $agent（后台端口：$port）。"
                $bindingBody = @{ aid = $aid } | ConvertTo-Json -Depth 3
                try { Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$port/api/plugins/$agent/aid" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($bindingBody)) -TimeoutSec 120 | Out-Null }
                catch {
                    $detail = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
                    throw "AID 关联失败（$agent）：$detail"
                }
                $bindings = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/plugins/aun/identities" -TimeoutSec 15
                if ($bindings.bindings.$aid -ne $agent) { throw 'AID 关联状态回读不一致，请检查后台日志。' }
                $usedAids += $aid
                Write-SetupLog "AID 已关联：$aid -> $agent。"
            }

            Write-SetupLog '步骤：发送安装验证消息（独立新会话）。'
            $task = "请只回复：安装验证成功"
            $sessionId = 'setup:' + [guid]::NewGuid().ToString('N')
            Write-SetupLog "安装验证会话：$sessionId。"
            $headers = @{ 'x-evolcore-session-id' = $sessionId; 'x-evolcore-agent-aid' = $aid }
            if ($agent -eq 'dsh') { $headers = @{} }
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
    if ($script:WizardStatus) { $script:WizardStatus.Text = '配置完成。所有已选择客户端均已通过消息验证。' }
    if ($script:WizardForm) { [System.Windows.Forms.MessageBox]::Show($script:WizardForm, '配置已完成，所选客户端均已通过消息验证。', 'mu-agent-daemon 配置向导', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null }
}
catch {
    Restore-BridgeMigration
    if ($_.ErrorDetails.Message) { Write-SetupLog "服务端错误详情：$($_.ErrorDetails.Message)" }
    Write-SetupLog "安装配置失败：$($_.Exception.Message)"
    Write-SetupLog "错误位置：第 $($_.InvocationInfo.ScriptLineNumber) 行。"
    if ($script:WizardForm) { [System.Windows.Forms.MessageBox]::Show($script:WizardForm, "安装配置失败：$($_.Exception.Message)`r`n`r`n日志：$script:SetupLog", 'mu-agent-daemon 配置向导', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error) | Out-Null }
    exit 1
}

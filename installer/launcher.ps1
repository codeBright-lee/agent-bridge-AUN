param(
    [ValidateSet('install', 'repair', 'modify', 'uninstall')][string]$Operation = 'install',
    [string]$SourceExe = '',
    [int]$BootstrapProcessId = 0,
    [switch]$DefinitionsOnly
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'uninstall.ps1') -LibraryOnly

function Register-BridgeMaintenance {
    param(
        [string]$Executable, [string]$Version,
        [string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Programs\agent-bridge-aun'),
        [string]$RegistryKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\agent-bridge-aun',
        [string]$ProgramsDirectory = (Get-BridgeProgramsDirectory)
    )
    if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { throw '找不到当前安装程序，无法注册卸载入口。' }
    New-Item -ItemType Directory -Force $InstallDirectory | Out-Null
    $target = Join-Path $InstallDirectory 'Maintenance.exe'
    if ([IO.Path]::GetFullPath($Executable) -ine [IO.Path]::GetFullPath($target)) { Copy-Item -LiteralPath $Executable -Destination $target -Force -ErrorAction Stop }
    New-Item -Path $RegistryKey -Force | Out-Null
    $quoted = '"{0}"' -f $target
    $values = @{
        DisplayName = 'agent-bridge-aun (Bridge)'; Publisher = 'agent-bridge-aun'; DisplayVersion = $Version
        InstallLocation = $InstallDirectory; DisplayIcon = $quoted
        UninstallString = "$quoted /uninstall"; ModifyPath = "$quoted /modify"; RepairPath = "$quoted /repair"
    }
    foreach ($name in $values.Keys) { New-ItemProperty -LiteralPath $RegistryKey -Name $name -Value $values[$name] -PropertyType String -Force | Out-Null }
    foreach ($name in @('NoModify', 'NoRepair', 'NoRemove')) { New-ItemProperty -LiteralPath $RegistryKey -Name $name -Value 0 -PropertyType DWord -Force | Out-Null }
    New-Item -ItemType Directory -Force $ProgramsDirectory | Out-Null
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $ProgramsDirectory 'agent-bridge-aun 安装维护.lnk'))
    $shortcut.TargetPath = $target
    $shortcut.WorkingDirectory = $InstallDirectory
    $shortcut.Description = '安装、修改配置、修复重装或卸载 Bridge'
    $shortcut.Save()
}

function Ensure-BridgeStartupTask {
    if (@(Get-BridgeStartupTasks -Strict | Where-Object { $_.Name -eq 'aba' }).Count) { return }
    $state = Get-BridgeMaintenanceState
    if (-not $state.Address -or -not $state.Address.pid) { throw '新后台地址尚未写入，无法登记启动任务。' }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$state.Address.pid)" -ErrorAction Stop
    $cli = Get-MabCli ([string]$process.CommandLine)
    if (-not $cli) { throw '无法确认当前后台，未创建启动任务。' }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action = New-ScheduledTaskAction -Execute $process.ExecutablePath -Argument ('"{0}" start' -f $cli) -WorkingDirectory (Split-Path $cli -Parent)
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([timespan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName 'aba' -Action $action -Principal $principal -Trigger $trigger -Settings $settings -ErrorAction Stop | Out-Null
}

function Get-BridgeConfigurationUrl {
    $state = Get-BridgeMaintenanceState
    $address = $state.Address
    if (-not $address -or $address.port -lt 1 -or $address.port -gt 65535 -or $address.pid -lt 1) { throw '后台尚未运行，请先安装或修复。' }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$address.pid)" -ErrorAction Stop
    if (-not (Get-MabCli ([string]$process.CommandLine))) { throw '后台地址已失效，请先安装或修复。' }
    $url = 'http://127.0.0.1:{0}' -f [int]$address.port
    $health = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 5
    if ($health.status -ne 'ok') { throw '后台服务尚未就绪，请先修复。' }
    return "$url/abweb/"
}

function Start-BridgeDeferredCleanup {
    param([string[]]$Paths, [int]$OwnerProcessId)
    if (-not $Paths.Count) { return }
    $owner = Get-Process -Id $OwnerProcessId -ErrorAction Stop
    $payload = @{ paths = $Paths; ownerPid = $OwnerProcessId; ticks = $owner.StartTime.ToUniversalTime().Ticks }
    $data = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(($payload | ConvertTo-Json -Compress)))
    $command = '$v=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String(''{0}''))|ConvertFrom-Json;while($true){{$p=Get-Process -Id $v.ownerPid -ErrorAction SilentlyContinue;if(-not $p -or $p.StartTime.ToUniversalTime().Ticks -ne $v.ticks){{break}};Start-Sleep -Milliseconds 300}};foreach($path in $v.paths){{for($i=0;$i -lt 10;$i++){{try{{if(Test-Path -LiteralPath $path){{Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop}};break}}catch{{Start-Sleep -Seconds 1}}}}}}' -f $data
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    Start-Process -FilePath 'powershell.exe' -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand $encoded" -WindowStyle Hidden | Out-Null
}

function Invoke-MaintenanceScript {
    param([string]$Path, [string[]]$Parameters, $Window, $Details)
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $info.Arguments = '-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" {1}' -f $Path, ($Parameters -join ' ')
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $child = New-Object Diagnostics.Process
    $child.StartInfo = $info
    try {
        if (-not $child.Start()) { throw '无法启动维护进程。' }
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        while (-not $child.HasExited) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100; $child.Refresh() }
        $child.WaitForExit()
        $output = $stdout.GetAwaiter().GetResult() + $stderr.GetAwaiter().GetResult()
        $Details.AppendText($output)
        if ($child.ExitCode -ne 0) { throw "操作未完成（退出码 $($child.ExitCode)），请查看详细信息。" }
    } finally { $child.Dispose() }
}

if ($DefinitionsOnly) { return }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'Bridge 安装与维护'
$form.ClientSize = New-Object Drawing.Size(620, 520)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.StartPosition = 'CenterScreen'
$form.Font = New-Object Drawing.Font('Microsoft YaHei UI', 10)
$heading = New-Object Windows.Forms.Label
$heading.Text = '请选择操作'
$heading.Font = New-Object Drawing.Font('Microsoft YaHei UI', 16, [Drawing.FontStyle]::Bold)
$heading.SetBounds(24, 22, 560, 36)
$form.Controls.Add($heading)
$options = @{}
$labels = @('安装 / 修复重装', '修改配置', '卸载')
$ids = @('install', 'modify', 'uninstall')
for ($i = 0; $i -lt $ids.Count; $i++) {
    $radio = New-Object Windows.Forms.RadioButton
    $radio.Name = $ids[$i]
    $radio.Text = $labels[$i]
    $radio.SetBounds(28, (80 + $i * 42), 550, 30)
    $form.Controls.Add($radio)
    $options[$ids[$i]] = $radio
}
$removeData = New-Object Windows.Forms.CheckBox
$removeData.Name = 'removeUserData'
$removeData.Text = '同时清除 Bridge 个人数据'
$removeData.SetBounds(54, 210, 520, 30)
$form.Controls.Add($removeData)
$note = New-Object Windows.Forms.Label
$note.Text = '默认保留配置和会话。勾选后清除 Bridge 的配置、会话、日志、访问凭据及本工程创建的 AID 本地密钥。已安装的办公 AI 客户端及其它共享 AID 保留。'
$note.SetBounds(54, 250, 530, 62)
$form.Controls.Add($note)
$details = New-Object Windows.Forms.TextBox
$details.Multiline = $true
$details.ReadOnly = $true
$details.ScrollBars = 'Vertical'
$details.SetBounds(24, 320, 570, 130)
$details.Visible = $false
$form.Controls.Add($details)
$cancel = New-Object Windows.Forms.Button
$cancel.Text = '取消'
$cancel.DialogResult = [Windows.Forms.DialogResult]::Cancel
$cancel.SetBounds(380, 470, 100, 32)
$form.Controls.Add($cancel)
$continue = New-Object Windows.Forms.Button
$continue.Name = 'continue'
$continue.Text = '继续'
$continue.SetBounds(494, 470, 100, 32)
$form.Controls.Add($continue)
$uninstallChanged = { $removeData.Enabled = $options.uninstall.Checked; if (-not $options.uninstall.Checked) { $removeData.Checked = $false } }.GetNewClosure()
$options.uninstall.Add_CheckedChanged($uninstallChanged)
$default = if ($Operation -eq 'repair') { 'install' } else { $Operation }
$options[$default].Checked = $true
$removeData.Enabled = $options.uninstall.Checked
$maintenance = @{ Busy = $false; Exit = 0; Finished = $false }
$form.Add_FormClosing({ param($sender, $eventArgs) if ($maintenance.Busy) { $eventArgs.Cancel = $true } }.GetNewClosure())
$continue.Add_Click({
    if ($maintenance.Finished) { $form.Close(); return }
    $maintenance.Busy = $true
    $continue.Enabled = $false
    $cancel.Enabled = $false
    foreach ($radio in $options.Values) { $radio.Enabled = $false }
    $removeData.Enabled = $false
    $details.Visible = $true
    try {
        if ($options.modify.Checked) {
            Start-Process (Get-BridgeConfigurationUrl) | Out-Null
            $maintenance.Busy = $false
            $form.Close()
            return
        }
        $selected = if ($options.uninstall.Checked) { 'uninstall' } else { 'setup' }
        $heading.Text = if ($selected -eq 'uninstall') { '正在卸载 Bridge…' } else { '正在安装 / 修复…' }
        $parameters = @()
        if ($removeData.Checked) { $parameters += '-RemoveUserData'; $parameters += '-RemoveAids' }
        Invoke-MaintenanceScript (Join-Path $PSScriptRoot "$selected.ps1") $parameters $form $details
        if ($selected -eq 'setup') {
            Ensure-BridgeStartupTask
            $bundle = Read-UninstallJson (Join-Path $PSScriptRoot 'bundle.json')
            Register-BridgeMaintenance $SourceExe ([string]$bundle.version)
            $maintenance.Busy = $false
            $form.Close()
            return
        }
        $paths = @((Join-Path $env:LOCALAPPDATA 'Programs\agent-bridge-aun'), (Join-Path $env:LOCALAPPDATA 'agent-bridge-aun\nodejs'))
        if ($removeData.Checked) { $paths += Join-Path $env:LOCALAPPDATA 'agent-bridge-aun' }
        if ($BootstrapProcessId -gt 0) { Start-BridgeDeferredCleanup $paths $BootstrapProcessId }
        $heading.Text = '卸载完成'
        $details.AppendText([Environment]::NewLine + '点击“完成”退出。')
    } catch {
        $maintenance.Exit = 1
        $heading.Text = '操作未完成'
        $details.AppendText([Environment]::NewLine + $_.Exception.Message)
    } finally {
        $maintenance.Busy = $false
        $maintenance.Finished = $true
        $continue.Text = '完成'
        $continue.Enabled = $true
        $form.AcceptButton = $continue
    }
}.GetNewClosure())
$form.CancelButton = $cancel
$form.AcceptButton = $continue
[void]$form.ShowDialog()
$form.Dispose()
exit $maintenance.Exit

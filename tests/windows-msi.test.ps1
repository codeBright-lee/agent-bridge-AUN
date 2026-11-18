# 使用独立产品与组件标识，验证内嵌文件、维护、升级和卸载自定义操作。
param([switch]$Interactive)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $env:TMPDIR) { throw '请设置本次测试的 TMPDIR。' }
$root = Join-Path $env:TMPDIR ('mab-msi-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $root | Out-Null
$name = Split-Path $root -Leaf
$installedRoot = Join-Path $env:LOCALAPPDATA $name
$marker = Join-Path $root 'operations.log'
$wxs = [IO.File]::ReadAllText((Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\Product.wxs'))
$upgradeCode = [guid]::NewGuid().ToString()
$componentCode = [guid]::NewGuid().ToString()
$wxs = $wxs.Replace('mu-agent-bridge', $name).Replace('28B171A4-6783-4AE7-ABCB-5A88BB740C83', $upgradeCode).Replace('CA8D644B-5E40-4DB8-A234-45DC0CCCD140', $componentCode).Replace('Name="mu-agent-daemon"', ('Name="' + $name + '"')).Replace('Name="mu-agent-daemon 安装维护"', ('Name="' + $name + '"'))
[IO.File]::WriteAllText((Join-Path $root 'Product.wxs'), $wxs, [Text.Encoding]::UTF8)
$maintenance = @'
param([string]$Operation = 'setup', [string]$RemoveUserData = '', [string]$RemoveBindings = '')
Add-Content -LiteralPath 'MARKER_PATH' -Value "$Operation|data=$RemoveUserData|bindings=$RemoveBindings"
'@
$maintenance = $maintenance.Replace('MARKER_PATH', $marker.Replace("'", "''"))
[IO.File]::WriteAllText((Join-Path $root 'msi-maintenance.ps1'), $maintenance, [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $root 'launcher.ps1'), "param([switch]`$LibraryOnly)", [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $root 'setup.ps1'), '# 测试占位文件', [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $root 'automatic.ps1'), '# 测试占位文件', [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $root 'uninstall.ps1'), ("Add-Content -LiteralPath '{0}' -Value 'stop'" -f $marker.Replace("'", "''")), [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $root 'bundle.json'), '{"version":"1.0.0","sourceCommit":"' + ('a' * 40) + '","sha256":"' + ('b' * 64) + '"}', [Text.Encoding]::UTF8)
[IO.File]::WriteAllBytes((Join-Path $root 'mu-agent-daemon.tgz'), [byte[]](0x1f, 0x8b, 0x08, 0x00))
[IO.File]::WriteAllText((Join-Path $root 'launch.vbs'), @'
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
folder = fs.GetParentFolderName(WScript.ScriptFullName)
operation = "setup"
If WScript.Arguments.Count > 0 Then operation = WScript.Arguments(0)
scriptPath = fs.BuildPath(folder, "msi-maintenance.ps1")
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & scriptPath & """ -Operation " & operation, 0, False
'@, [Text.Encoding]::ASCII)
$env:DOTNET_ROLL_FORWARD = 'Major'
$installedMsi = $null

function Invoke-TestMsi {
    param([string]$Operation, [string]$Msi, [string]$Step, [string]$Properties = '')
    $log = Join-Path $root ($Step + '.log')
    $arguments = "$Operation `"$Msi`" /qn /norestart /l*v `"$log`" $Properties"
    $process = Start-Process msiexec.exe -ArgumentList $arguments -Wait -PassThru
    if ($process.ExitCode -notin @(0, 3010)) { throw "MSI $Step 失败，退出码 $($process.ExitCode)，日志：$log" }
}

function Build-TestMsi {
    param([string]$Version)
    $destination = Join-Path $root "$Version.msi"
    & wix.exe build (Join-Path $root 'Product.wxs') -arch x64 -d "ProductVersion=$Version" -d "SourceDir=$root" -o $destination
    if ($LASTEXITCODE -ne 0) { throw "隔离 MSI $Version 构建失败。" }
    return $destination
}

function Invoke-TestMsiUi {
    param([string]$Msi, [string]$Step, [string[]]$Controls, [int]$ExpectedExit = 0)
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    if (-not ('MsiTestNative' -as [type])) {
        Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class MsiTestNative { [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam); [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd); [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hWnd); }'
    }
    $process = Start-Process msiexec.exe -ArgumentList "/i `"$Msi`" /qf /norestart /l*v `"$(Join-Path $root ($Step + '.log'))`"" -PassThru
    foreach ($name in $Controls) {
        $deadline = (Get-Date).AddSeconds(40)
        $control = $null
        do {
            $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
            foreach ($window in $windows) {
                if ($window.Current.ProcessId -ne $process.Id) { continue }
                $condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, $name)
                $control = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
                if ($control -and $control.Current.IsEnabled) { break }
            }
            if (-not $control) { Start-Sleep -Milliseconds 200 }
        } while (-not $control -and (Get-Date) -lt $deadline)
        if (-not $control) { throw "MSI 界面缺少控件：$Step / $name" }
        # 老版 Windows 的 MSI 控件未必公开 UIA 操作模式，使用原生按钮消息点击。
        $handle = [intptr]$control.Current.NativeWindowHandle
        if ($handle -eq [intptr]::Zero) { throw "MSI 控件没有窗口句柄：$name" }
        if ($name -eq '清除 AID 与办公 Agent 的关联') {
            [void][MsiTestNative]::PostMessage($handle, 0x0201, [intptr]1, [intptr]0x000A000A)
            [void][MsiTestNative]::PostMessage($handle, 0x0202, [intptr]::Zero, [intptr]0x000A000A)
        } else {
            [void][MsiTestNative]::PostMessage([MsiTestNative]::GetParent($handle), 0x0111, [intptr]([MsiTestNative]::GetDlgCtrlID($handle)), $handle)
        }
    }
    if (-not $process.WaitForExit(45000)) { throw "MSI 界面未退出：$Step" }
    if ($process.ExitCode -ne $ExpectedExit) { throw "MSI 界面 $Step 退出码：$($process.ExitCode)" }
    Start-Sleep -Milliseconds 700
}

try {
    $older = Build-TestMsi '1.0.0'
    $newer = Build-TestMsi '1.0.1'
    Invoke-TestMsi /i $older '首次安装'
    $installedMsi = $older
    Start-Sleep -Milliseconds 700
    if (-not (Test-Path -LiteralPath (Join-Path $installedRoot 'mu-agent-daemon.tgz'))) { throw 'MSI 未安装内嵌后台包。' }
    if (-not (Test-Path -LiteralPath (Join-Path $installedRoot 'msi-maintenance.ps1'))) { throw 'MSI 未安装维护程序。' }
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $database = $installer.OpenDatabase($older, 0)
    $view = $database.OpenView('SELECT `Value` FROM `Property` WHERE `Property`=''ProductCode''')
    $view.Execute()
    $productCode = $view.Fetch().StringData(1)
    $key = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$productCode"
    if (-not (Test-Path -LiteralPath $key)) { throw 'MSI ARP 卸载项没有登记。' }
    Invoke-TestMsi /fa $older '修复'
    Invoke-TestMsi /i $newer '覆盖升级'
    $installedMsi = $newer
    if (-not (Test-Path -LiteralPath (Join-Path $installedRoot 'launch.vbs'))) { throw '升级后安装入口缺失。' }
    if ($Interactive) {
        Invoke-TestMsiUi $newer '取消维护' @('取消') 1602
        Invoke-TestMsiUi $newer '修改配置' @('修改配置', '完成')
        Invoke-TestMsiUi $newer '交互修复' @('修复 / 重新安装（保留数据）', '完成')
        Invoke-TestMsiUi $newer '清除关联卸载' @('卸载…', '清除 AID 与办公 Agent 的关联', '卸载', '完成')
    } else { Invoke-TestMsi /x $newer '卸载' 'BRIDGE_REMOVE_BINDINGS=1' }
    $installedMsi = $null
    Start-Sleep -Milliseconds 700
    if (Test-Path -LiteralPath $installedRoot) { throw 'MSI 卸载后仍残留安装目录。' }
    if ((Test-Path -LiteralPath $key) -or (Test-Path -LiteralPath "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$productCode")) { throw 'MSI 卸载后仍残留 ARP 卸载项。' }
    if (-not (Select-String -LiteralPath $marker -Pattern '^uninstall\|data=\|bindings=1$' -Quiet)) { throw '卸载选项没有传给 MSI 清理操作。' }
    if (-not (Select-String -LiteralPath $marker -Pattern '^retire-exe\|' -Quiet)) { throw '安装后没有登记旧维护程序清理操作。' }
    if (-not $Interactive -and (Select-String -LiteralPath $marker -Pattern '^setup\|' -Quiet)) { throw '静默安装错误启动了图形向导。' }
    if ($Interactive -and -not (Select-String -LiteralPath $marker -Pattern '^modify\|' -Quiet)) { throw '修改配置没有执行正确的维护入口。' }
    'Windows MSI 静默安装、内嵌文件、修复、升级和卸载验证通过。'
} finally {
    if ($installedMsi) { Invoke-TestMsi /x $installedMsi '清理测试包' }
    Remove-Item Env:DOTNET_ROLL_FORWARD -ErrorAction SilentlyContinue
    Write-Output "MSI 验证日志目录：$root"
}

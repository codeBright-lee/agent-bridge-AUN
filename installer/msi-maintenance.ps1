# MSI 共用维护入口；交互配置与卸载分开，卸载错误写入持久日志并返回 MSI。
param(
    [ValidateSet('setup', 'modify', 'uninstall', 'retire-exe')][string]$Operation = 'setup',
    [string]$RemoveUserData = '',
    [string]$RemoveBindings = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = @{ Operation = $Operation; RemoveUserData = $RemoveUserData; RemoveBindings = $RemoveBindings }
. (Join-Path $PSScriptRoot 'launcher.ps1') -DefinitionsOnly
$Operation = $request.Operation
$RemoveUserData = $request.RemoveUserData
$RemoveBindings = $request.RemoveBindings
$log = Join-Path $env:LOCALAPPDATA 'agent-bridge-aun\maintenance.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
try {
    Add-Content -LiteralPath $log -Encoding UTF8 -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') 开始 $Operation，清除数据=$RemoveUserData，清除关联=$RemoveBindings。"
    switch ($Operation) {
        'setup' {
            $child = Start-Process powershell.exe -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f (Join-Path $PSScriptRoot 'setup.ps1')) -WindowStyle Hidden -Wait -PassThru
            if ($child.ExitCode -ne 0) { throw "配置向导未完成，退出码 $($child.ExitCode)。" }
            Ensure-BridgeStartupTask
        }
        'modify' { Start-Process (Get-BridgeConfigurationUrl) | Out-Null }
        'uninstall' {
            $parameters = @{ RemoveUserData = ($RemoveUserData -eq '1'); RemoveBindings = ($RemoveBindings -eq '1') }
            & (Join-Path $PSScriptRoot 'uninstall.ps1') @parameters *>&1 | ForEach-Object { Add-Content -LiteralPath $log -Encoding UTF8 -Value ([string]$_) }
        }
        'retire-exe' {
            $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\mu-agent-daemon'
            $directory = Join-Path $env:LOCALAPPDATA 'Programs\mu-agent-daemon'
            $expected = '"{0}" /uninstall' -f (Join-Path $directory 'Maintenance.exe')
            if ((Test-Path -LiteralPath $key) -and (Get-ItemProperty -LiteralPath $key).UninstallString -eq $expected) {
                Remove-Item -LiteralPath $key -Recurse -Force
                if (Test-Path -LiteralPath $directory) { Start-BridgeDeferredCleanup @($directory) $PID }
            }
        }
    }
    if ($Operation -eq 'uninstall' -and $RemoveUserData -eq '1') {
        [IO.File]::WriteAllText($log, '', [Text.UTF8Encoding]::new($false))
    }
    Add-Content -LiteralPath $log -Encoding UTF8 -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Operation 已完成。"
} catch {
    Add-Content -LiteralPath $log -Encoding UTF8 -Value ($_ | Out-String)
    if ($Operation -in @('setup', 'modify')) {
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show("$($_.Exception.Message)`n日志：$log", 'Bridge 操作未完成')
    }
    exit 1
}

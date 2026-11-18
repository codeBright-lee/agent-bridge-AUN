# 在隔离目录和独立注册表项中验证 Windows 修改、修复和卸载入口。
$ErrorActionPreference = 'Stop'
if (-not $env:TMPDIR) { throw '请设置本次测试的 TMPDIR。' }
$root = Join-Path $env:TMPDIR ('mab-maintenance-test-' + [guid]::NewGuid().ToString('N'))
$key = 'HKCU:\Software\mu-agent-daemon-tests\' + [guid]::NewGuid().ToString('N')
New-Item -ItemType Directory -Force $root | Out-Null
try {
    . (Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\launcher.ps1') -DefinitionsOnly
    $source = Join-Path $root '安装维护.exe'
    [IO.File]::WriteAllText($source, '维护程序测试夹具', [Text.Encoding]::UTF8)
    $install = Join-Path $root '安装目录'
    $programs = Join-Path $root '开始菜单'
    Register-BridgeMaintenance -Executable $source -Version '1.0.98' -InstallDirectory $install -RegistryKey $key -ProgramsDirectory $programs
    $target = Join-Path $install 'Maintenance.exe'
    if ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $source).Hash) { throw '保存的维护程序与原文件不一致。' }
    $values = Get-ItemProperty -LiteralPath $key
    foreach ($entry in @{ UninstallString = 'uninstall'; ModifyPath = 'modify'; RepairPath = 'repair' }.GetEnumerator()) {
        if ($values.($entry.Key) -ne ('"{0}" /{1}' -f $target, $entry.Value)) { throw "维护入口未正确引用程序：$($entry.Key)" }
    }
    if ($values.DisplayVersion -ne '1.0.98' -or $values.NoRemove -ne 0) { throw 'Windows 应用列表中的版本或卸载设置错误。' }
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $programs 'mu-agent-daemon 安装维护.lnk'))
    if ($shortcut.TargetPath -ine $target) { throw '开始菜单没有指向维护程序。' }
    # 从已保存的维护程序再次执行修复时不复制覆盖自身。
    Register-BridgeMaintenance -Executable $target -Version '1.0.98' -InstallDirectory $install -RegistryKey $key -ProgramsDirectory $programs
    function Get-BridgeMaintenanceState { return [pscustomobject]@{ Address = [pscustomobject]@{ port = 51234; pid = 1234 } } }
    function Get-CimInstance { return [pscustomobject]@{ CommandLine = 'node.exe "C:\fixture\node_modules\mu-agent-daemon\dist\src-ts\cli.js" start' } }
    function Invoke-RestMethod {
        param($Uri, $TimeoutSec)
        if ($Uri -ne 'http://127.0.0.1:51234/api/health') { throw '配置入口没有检查本机后台健康状态。' }
        return @{ status = 'ok' }
    }
    if ((Get-BridgeConfigurationUrl) -ne 'http://127.0.0.1:51234/abweb/') { throw '修改配置没有打开本机管理页。' }
    'Windows 安装维护入口验证通过。'
} finally {
    if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force }
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

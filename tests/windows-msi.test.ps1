# 使用独立产品标识和记录启动次数的向导，验证 MSI 生命周期，不运行真实配置向导。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$root = Split-Path $PSScriptRoot -Parent
$testRoot = Join-Path $env:TEMP ('mab-msi-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testRoot | Out-Null
$name = Split-Path $testRoot -Leaf
$installedRoot = Join-Path $env:LOCALAPPDATA $name
$marker = Join-Path $installedRoot 'launches.log'
$cleanupMarker = Join-Path $testRoot 'cleanups.log'
$source = [IO.File]::ReadAllText((Join-Path $root 'installer\Product.wxs'))
$source = $source.Replace('mu-agent-bridge', $name).Replace('28B171A4-6783-4AE7-ABCB-5A88BB740C83', [guid]::NewGuid().ToString()).Replace('A3783249-70FC-440B-A76D-C017DEB92095', [guid]::NewGuid().ToString())
[IO.File]::WriteAllText((Join-Path $testRoot 'Product.wxs'), $source, [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $testRoot 'launch.vbs'), @'
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
logPath = fs.BuildPath(fs.GetParentFolderName(WScript.ScriptFullName), "launches.log")
shell.Run "cmd.exe /c echo started>>""" & logPath & """", 0, False
'@, [Text.Encoding]::ASCII)
[IO.File]::WriteAllText((Join-Path $testRoot 'setup.ps1'), '# MSI 生命周期测试占位文件', [Text.Encoding]::UTF8)
$cleanupPathLiteral = $cleanupMarker.Replace("'", "''")
[IO.File]::WriteAllText((Join-Path $testRoot 'uninstall.ps1'), ("Add-Content -LiteralPath ''{0}'' cleanup" -f $cleanupPathLiteral), [Text.Encoding]::UTF8)
$env:DOTNET_ROLL_FORWARD = 'Major'
$installedMsi = $null

function Invoke-TestMsi {
    param([string]$Operation, [string]$Msi, [string]$Step, [switch]$Silent)
    $log = Join-Path $testRoot ($Step + '.log')
    $ui = if ($Silent) { '/qn' } else { '/qf' }
    $process = Start-Process msiexec.exe -ArgumentList "$Operation `"$Msi`" $ui /norestart /l*v `"$log`"" -Wait -PassThru
    if ($process.ExitCode -notin @(0, 3010)) { throw "MSI $Step 失败，退出码 $($process.ExitCode)，日志：$log" }
}

function Assert-LaunchCount {
    param([int]$Expected, [string]$Step)
    # 自定义操作异步启动 cmd，给记录文件留出写入时间。
    $deadline = (Get-Date).AddSeconds(5)
    do {
        Start-Sleep -Milliseconds 200
        $count = if (Test-Path $marker) { @(Get-Content $marker).Count } else { 0 }
    } while ($count -lt $Expected -and (Get-Date) -lt $deadline)
    if ($count -ne $Expected) { throw "$Step 应启动 $Expected 次，实际 $count 次。日志目录：$testRoot" }
    Write-Output "$Step 验证通过（向导累计启动 $count 次）。"
}

try {
    foreach ($version in @('1.0.0', '1.0.1')) {
        & wix.exe build (Join-Path $testRoot 'Product.wxs') -arch x64 -d "ProductVersion=$version" -d "SourceDir=$testRoot" -o (Join-Path $testRoot "$version.msi")
        if ($LASTEXITCODE -ne 0) { throw '隔离测试包构建失败。' }
    }
    $installedMsi = Join-Path $testRoot '1.0.0.msi'
    Invoke-TestMsi /i $installedMsi '首次安装'
    Assert-LaunchCount 1 '首次安装'
    Invoke-TestMsi /i $installedMsi '第二次运行'
    Assert-LaunchCount 2 '未卸载时第二次运行'
    Invoke-TestMsi /fa $installedMsi '修复'
    Assert-LaunchCount 3 '修复'
    $installedMsi = Join-Path $testRoot '1.0.1.msi'
    Invoke-TestMsi /i $installedMsi '升级'
    Assert-LaunchCount 4 '覆盖升级'
    if (@(Get-Content $cleanupMarker).Count -ne 1) { throw '覆盖升级时没有先清理旧版后台。' }
    Invoke-TestMsi /i $installedMsi '升级后重复运行'
    Assert-LaunchCount 5 '升级后重复运行'
    Invoke-TestMsi /x $installedMsi '卸载'
    $installedMsi = $null
    Assert-LaunchCount 5 '卸载不启动向导'
    if (@(Get-Content $cleanupMarker).Count -ne 2) { throw '卸载前没有执行后台清理操作。' }
    if (Test-Path (Join-Path $installedRoot 'launch.vbs')) { throw '卸载后启动器仍存在。' }
    $installedMsi = Join-Path $testRoot '1.0.1.msi'
    Invoke-TestMsi /i $installedMsi '静默安装' -Silent
    Assert-LaunchCount 5 '静默安装不启动向导'
    Write-Output 'Windows MSI 生命周期验证通过。'
} finally {
    if ($installedMsi) { Invoke-TestMsi /x $installedMsi '清理测试包' -Silent }
    Write-Output "测试日志保存在：$testRoot"
}

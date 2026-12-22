param([string]$Bootstrap = (Join-Path $PSScriptRoot '..\installer\online-bootstrap.ps1'))
$ErrorActionPreference = 'Stop'
. $Bootstrap
$root = Join-Path ([IO.Path]::GetTempPath()) ('online-bootstrap-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $root | Out-Null
$script:log = Join-Path $root 'test.log'; $script:details = $null
function Assert-Online($Value, [string]$Message) { if (-not $Value) { throw $Message } }
try {
    Assert-Online (Test-CompatibleNodeVersion '22.16.0') 'Node.js 22.16.0 应满足 MSI 最低版本。'
    Assert-Online (Test-CompatibleNodeVersion '24.1.0') '高于 Node.js 22 的兼容版本应复用。'
    Assert-Online (Test-CompatibleNodeVersion '23.0.0') '高于 Node.js 22.16.0 的兼容版本应复用。'
    Assert-Online (-not (Test-CompatibleNodeVersion '22.15.9')) '低于 Node.js 22.16.0 的版本必须拒绝复用。'
    $pe = New-Object byte[] 134
    $pe[0] = 0x4d; $pe[1] = 0x5a; $pe[60] = 128; $pe[128] = 0x50; $pe[129] = 0x45; $pe[132] = 0x64; $pe[133] = 0x86
    $peFile = Join-Path $root 'architecture.exe'
    [IO.File]::WriteAllBytes($peFile, $pe)
    Assert-Online (Test-BootstrapX64Executable $peFile) '应接受 Windows x64 运行时。'
    $pe[132] = 0x4c; $pe[133] = 0x01; [IO.File]::WriteAllBytes($peFile, $pe)
    Assert-Online (-not (Test-BootstrapX64Executable $peFile)) '不能把 x86 运行时误认为 x64。'
    $dotnetRoot = Join-Path $root 'dotnet'
    New-Item -ItemType Directory -Force $dotnetRoot | Out-Null
    [IO.File]::WriteAllText((Join-Path $dotnetRoot 'dotnet.exe'), '测试 dotnet')
    $runtimeList = @("Microsoft.NETCore.App 9.0.9 [$dotnetRoot\shared\Microsoft.NETCore.App]", "Microsoft.NETCore.App 10.0.1 [$dotnetRoot\shared\Microsoft.NETCore.App]")
    Assert-Online ((Get-DotnetRootFromRuntimeList $runtimeList) -eq [IO.Path]::GetFullPath($dotnetRoot)) '.NET 9 不能满足要求，检测到 .NET 10 后应复用其安装根目录。'
    Assert-Online (-not (Get-DotnetRootFromRuntimeList @("Microsoft.NETCore.App 9.0.9 [$dotnetRoot\shared\Microsoft.NETCore.App]"))) '只有旧版 .NET 时必须判定为不兼容。'
    Assert-Online (-not (Get-DotnetRootFromRuntimeList @("Microsoft.NETCore.App 10.0.0-preview.1 [$dotnetRoot\shared\Microsoft.NETCore.App]"))) '预览运行时不能代替正式 .NET 10。'
    $dotnetMetadata = [pscustomobject]@{ releases = @([pscustomobject]@{ runtime = [pscustomobject]@{ version = '10.0.1'; files = @([pscustomobject]@{ rid = 'win-x64'; name = 'dotnet-runtime-win-x64.zip'; hash = ('a' * 128); url = 'https://builds.dotnet.microsoft.com/dotnet/Runtime/10.0.1/dotnet-runtime-10.0.1-win-x64.zip' }) } }) }
    Assert-Online ((Get-DotnetRuntimeFile $dotnetMetadata).name -eq 'dotnet-runtime-win-x64.zip') '应从官方 .NET 发布清单选择 Runtime ZIP，而不是 SDK 或 apphost。'
    Assert-Online ('dotnet-runtime' -notin $script:payloadNames) '.NET 运行时作为独立依赖，不应随在线桌面载荷切换或删除。'

    $progress = Get-BootstrapProgressText 'node-v22-win-x64.zip' 1048576 4194304 524288
    Assert-Online ($progress.Contains('node-v22-win-x64.zip') -and $progress.Contains('1.0 MB') -and $progress.Contains('4.0 MB') -and $progress.Contains('512.0 KB/s') -and $progress.Contains('25%')) '下载进度必须显示文件、已下载、总大小、速度和百分比。'
    $unknown = Get-BootstrapProgressText 'desktop.tgz' 512 -1 0
    Assert-Online ($unknown.Contains('总大小未知') -and $unknown.Contains('512 B') -and $unknown.Contains('0 B/s')) '未知总大小和下载停顿必须如实显示。'
    $archive = Join-Path $root 'desktop.tgz'
    [IO.File]::WriteAllText($archive, '正常下载归档')
    $sha = [Security.Cryptography.SHA512]::Create()
    try { $integrity = 'sha512-' + [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($archive))) } finally { $sha.Dispose() }
    Test-BootstrapArchive $archive $integrity
    [IO.File]::WriteAllText($archive, '意外损坏的下载')
    $rejected = $false
    try { Test-BootstrapArchive $archive $integrity } catch { $rejected = $true }
    Assert-Online $rejected '下载归档校验失败必须阻止安装。'
    Write-Output '下载文件名、大小、速度和归档完整性验证通过'

    Add-Type -AssemblyName System.Windows.Forms
    $script:transferStatus = [Windows.Forms.Label]::new()
    try {
        Write-BootstrapProgress 'desktop.tgz' 1048576 2097152 524288
        Assert-Online ($script:transferStatus.Text.Contains('desktop.tgz') -and $script:transferStatus.Text.Contains('512.0 KB/s')) '固定状态栏必须更新实时下载进度。'
        Assert-Online ([IO.File]::ReadAllText($script:log).Contains('已下载 1.0 MB / 2.0 MB')) '下载进度必须保留在可复制历史记录中。'
    } finally { $script:transferStatus.Dispose(); $script:transferStatus = $null }
    $MsiProgress = $true
    $originalOutput = [Console]::Out; $captured = [IO.StringWriter]::new()
    try {
        [Console]::SetOut($captured)
        Write-BootstrapProgress '桌面.tgz' 1048576 2097152 524288
        Assert-Online ($captured.ToString().Contains('桌面.tgz | 已下载 1.0 MB / 2.0 MB | 速度 512.0 KB/s')) 'MSI 必须收到可实时转发的下载进度。'
        Assert-Online ($captured.ToString().Contains('BRIDGE_DOWNLOAD_PROGRESS:500')) 'MSI 进度条必须收到当前文件的实际比例。'
    } finally { [Console]::SetOut($originalOutput); $captured.Dispose(); $MsiProgress = $false }

    $payload = Join-Path $root 'payload'; New-Item -ItemType Directory $payload | Out-Null
    [IO.File]::WriteAllText((Join-Path $payload 'entry.js'), '维护文件')
    $hash = (Get-FileHash -LiteralPath (Join-Path $payload 'entry.js') -Algorithm SHA256).Hash.ToLowerInvariant()
    Test-BootstrapFiles $payload ([pscustomobject]@{ 'entry.js' = $hash })
    [IO.File]::WriteAllText((Join-Path $payload 'entry.js'), '未完成校验的新文件')
    $rejected = $false
    try { Test-BootstrapFiles $payload ([pscustomobject]@{ 'entry.js' = $hash }) } catch { $rejected = $true }
    Assert-Online $rejected '必须拒绝文件摘要不一致。'

    $deepName = ((@('目录1234567890') * 20) -join '/') + '/entry.js'
    $deepFile = Get-BootstrapNativePath (Get-BootstrapPath $payload $deepName)
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($deepFile)) | Out-Null
    [IO.File]::WriteAllText($deepFile, '深层目录')
    [IO.File]::WriteAllText((Join-Path $payload 'entry.js'), '维护文件')
    $deepFiles = [pscustomobject]@{ 'entry.js' = $hash }
    $deepFiles | Add-Member -NotePropertyName $deepName -NotePropertyValue ((Get-FileHash -LiteralPath $deepFile).Hash.ToLowerInvariant())
    Test-BootstrapFiles $payload $deepFiles
    Remove-Item -LiteralPath (Get-BootstrapNativePath $payload) -Recurse -Force

    $source = Join-Path $root 'source'; $destination = Join-Path $root '自选 程序目录'
    New-Item -ItemType Directory $source, $destination | Out-Null
    foreach ($name in @('runtime', 'node', 'node_modules', 'mobile', 'desktop')) {
        New-Item -ItemType Directory (Join-Path $source $name), (Join-Path $destination $name) | Out-Null
        [IO.File]::WriteAllText((Join-Path $source "$name\file"), '新文件')
        [IO.File]::WriteAllText((Join-Path $destination "$name\file"), '原文件')
    }
    $failed = $false
    try { Install-BootstrapFiles $source $destination } catch { $failed = $true }
    Assert-Online $failed '缺少完整配套必须失败。'
    foreach ($name in @('runtime', 'node', 'node_modules', 'mobile', 'desktop')) {
        Assert-Online ([IO.File]::ReadAllText((Join-Path $destination "$name\file")) -eq '原文件') '切换失败必须恢复原文件。'
        New-Item -ItemType Directory -Force (Join-Path $source $name) | Out-Null
        [IO.File]::WriteAllText((Join-Path $source "$name\file"), '新文件')
    }
    foreach ($name in @('windows-host.exe', 'windows-host.exe.json', 'install-source.json', 'uninstall.ps1')) { [IO.File]::WriteAllText((Join-Path $source $name), '配套文件') }
    [IO.File]::WriteAllText((Join-Path $source 'dotnet-root.txt'), (Join-Path $root 'dotnet-runtime'))
    [IO.File]::WriteAllText((Join-Path $source '.online-desktop.json'), '{"packageName":"agent-bridge-desktop-win32-x64","version":"1.0.155"}')
    Install-BootstrapFiles $source $destination
    Assert-Online ([IO.File]::ReadAllText((Join-Path $destination 'desktop\file')) -eq '新文件') '未部署新桌面。'
    Complete-BootstrapFiles $destination -Rollback
    Assert-Online ([IO.File]::ReadAllText((Join-Path $destination 'desktop\file')) -eq '原文件') '后续 MSI 动作失败必须恢复原桌面。'
    $candidate = Join-Path $root 'candidate'
    Copy-Item -LiteralPath $destination -Destination $candidate -Recurse
    foreach ($name in @('windows-host.exe', 'windows-host.exe.json', 'install-source.json', 'uninstall.ps1')) { [IO.File]::WriteAllText((Join-Path $candidate $name), '配套文件') }
    [IO.File]::WriteAllText((Join-Path $candidate 'dotnet-root.txt'), (Join-Path $root 'dotnet-runtime'))
    [IO.File]::WriteAllText((Join-Path $candidate '.online-desktop.json'), '{"packageName":"agent-bridge-desktop-win32-x64","version":"1.0.155"}')
    Install-BootstrapFiles $candidate $destination
    Complete-BootstrapFiles $destination
    $legacy = Join-Path $root 'legacy'
    Copy-Item -LiteralPath $candidate -Destination $legacy -Recurse
    Remove-Item -LiteralPath (Join-Path $legacy 'dotnet-root.txt')
    Install-BootstrapFiles $legacy $destination
    Assert-Online (-not (Test-Path (Join-Path $destination 'dotnet-root.txt'))) '历史自包含桌面包无需独立运行时记录。'
    Complete-BootstrapFiles $destination -Rollback
    Assert-Online (Test-Path (Join-Path $destination 'dotnet-root.txt')) '回滚历史桌面后应恢复原运行时记录。'
    Assert-Online (-not (Test-Path (Join-Path $destination '.online-rollback'))) 'MSI 提交后应清理备份。'
    $dependency = Join-Path $destination 'dotnet-runtime'
    New-Item -ItemType Directory -Force $dependency | Out-Null
    [IO.File]::WriteAllText((Join-Path $dependency 'dotnet.exe'), '独立 .NET 10 依赖')
    [IO.File]::WriteAllText((Join-Path $destination 'runtime\node.exe'), '本工程 Node.js')
    [IO.File]::WriteAllText((Join-Path $destination '用户保留文件.txt'), '保留')
    Remove-BootstrapFiles $destination
    Assert-Online (-not (Test-Path (Join-Path $destination 'desktop'))) '未清理在线下载的桌面。'
    Assert-Online (Test-Path (Join-Path $dependency 'dotnet.exe')) '卸载必须保留独立下载的 .NET 运行时依赖。'
    Assert-Online (-not (Test-Path (Join-Path $destination 'runtime'))) '卸载仍应删除本工程 Node.js 运行环境。'
    Assert-Online (Test-Path (Join-Path $destination '用户保留文件.txt')) '卸载不得删除不属于在线载荷的文件。'
    Write-Output '在线安装配套校验、自选目录、切换失败恢复和卸载保留验证通过'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }

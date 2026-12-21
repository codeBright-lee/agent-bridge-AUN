param([string]$Bootstrap = (Join-Path $PSScriptRoot '..\installer\online-bootstrap.ps1'))
$ErrorActionPreference = 'Stop'
. $Bootstrap
$root = Join-Path ([IO.Path]::GetTempPath()) ('online-bootstrap-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $root | Out-Null
$script:log = Join-Path $root 'test.log'; $script:details = $null
function Assert-Online($Value, [string]$Message) { if (-not $Value) { throw $Message } }
try {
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
    [IO.File]::WriteAllText((Join-Path $source '.online-desktop.json'), '{"packageName":"agent-bridge-desktop-win32-x64","version":"1.0.155"}')
    Install-BootstrapFiles $source $destination
    Assert-Online ([IO.File]::ReadAllText((Join-Path $destination 'desktop\file')) -eq '新文件') '未部署新桌面。'
    Complete-BootstrapFiles $destination -Rollback
    Assert-Online ([IO.File]::ReadAllText((Join-Path $destination 'desktop\file')) -eq '原文件') '后续 MSI 动作失败必须恢复原桌面。'
    $candidate = Join-Path $root 'candidate'
    Copy-Item -LiteralPath $destination -Destination $candidate -Recurse
    foreach ($name in @('windows-host.exe', 'windows-host.exe.json', 'install-source.json', 'uninstall.ps1')) { [IO.File]::WriteAllText((Join-Path $candidate $name), '配套文件') }
    [IO.File]::WriteAllText((Join-Path $candidate '.online-desktop.json'), '{"packageName":"agent-bridge-desktop-win32-x64","version":"1.0.155"}')
    Install-BootstrapFiles $candidate $destination
    Complete-BootstrapFiles $destination
    Assert-Online (-not (Test-Path (Join-Path $destination '.online-rollback'))) 'MSI 提交后应清理备份。'
    [IO.File]::WriteAllText((Join-Path $destination '用户保留文件.txt'), '保留')
    Remove-BootstrapFiles $destination
    Assert-Online (-not (Test-Path (Join-Path $destination 'desktop'))) '未清理在线下载的桌面。'
    Assert-Online (Test-Path (Join-Path $destination '用户保留文件.txt')) '卸载不得删除不属于在线载荷的文件。'
    Write-Output '在线安装配套校验、自选目录、切换失败恢复和卸载保留验证通过'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }

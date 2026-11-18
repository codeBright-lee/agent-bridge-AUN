# 构建标准 MSI，固定内嵌后台包、源码提交和完整性清单。
param(
    [Parameter(Mandatory = $true)][string]$PackagePath,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [version]$InstallerVersion,
    [string]$OutputPath = ''
)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $env:TMPDIR) { throw '请先设置本次构建的 TMPDIR。' }
New-Item -ItemType Directory -Force $env:TMPDIR | Out-Null
$root = Split-Path -Parent $PSScriptRoot
$package = [System.IO.File]::ReadAllText((Join-Path $root 'package.json'), [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$packageVersion = [version]$package.version
$installerVersion = if ($InstallerVersion) { $InstallerVersion } else { [version]('{0}.{1}.{2}' -f $packageVersion.Major, $packageVersion.Minor, ($packageVersion.Build + 1)) }
$packagePath = (Resolve-Path -LiteralPath $PackagePath).Path
$packed = & tar.exe -xOf $packagePath 'package/package.json'
if ($LASTEXITCODE -ne 0) { throw '无法读取内嵌 npm 包。' }
$packedMetadata = ($packed -join "`n") | ConvertFrom-Json
if ($packedMetadata.name -ne $package.name -or $packedMetadata.version -ne $package.version) { throw '内嵌包名称或版本与构建源码不一致。' }
$wix = Get-Command wix.exe -ErrorAction SilentlyContinue
if (-not $wix) { throw '未找到 WiX Toolset v4+。请先安装 WiX Toolset CLI。' }
if (-not $OutputPath) { $OutputPath = Join-Path $root "dist\installer\mu-agent-daemon-$installerVersion-安装维护.msi" }
$destination = [IO.Path]::GetFullPath($OutputPath)
New-Item -ItemType Directory -Force (Split-Path $destination) | Out-Null
$work = Join-Path $env:TMPDIR ('msi-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $work | Out-Null
$previousRollForward = $env:DOTNET_ROLL_FORWARD
try {
    foreach ($file in @('launch.vbs', 'launcher.ps1', 'setup.ps1', 'automatic.ps1', 'uninstall.ps1', 'msi-maintenance.ps1')) { Copy-Item -LiteralPath (Join-Path $root "installer\$file") -Destination $work }
    Copy-Item -LiteralPath $packagePath -Destination (Join-Path $work 'mu-agent-daemon.tgz')
    $bundle = @{ version = $package.version; installerVersion = "$installerVersion"; sourceCommit = $SourceCommit; sha256 = (Get-FileHash -LiteralPath $packagePath -Algorithm SHA256).Hash.ToLowerInvariant() }
    [IO.File]::WriteAllText((Join-Path $work 'bundle.json'), ($bundle | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    $env:DOTNET_ROLL_FORWARD = 'Major'
    & $wix.Source build (Join-Path $root 'installer\Product.wxs') -arch x64 -d "ProductVersion=$installerVersion" -d "SourceDir=$work" -o $destination
    if ($LASTEXITCODE -ne 0) { throw 'MSI 构建失败。' }
    Write-Host "MSI 已生成：$destination"
    Get-FileHash -LiteralPath $destination -Algorithm SHA256
} finally {
    $env:DOTNET_ROLL_FORWARD = $previousRollForward
    Remove-Item -LiteralPath $work -Recurse -Force
}

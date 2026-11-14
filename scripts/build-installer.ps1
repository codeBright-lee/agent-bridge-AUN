param([version]$InstallerVersion)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$package = [System.IO.File]::ReadAllText((Join-Path $root 'package.json'), [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$packageVersion = [version]$package.version
$installerVersion = if ($InstallerVersion) { $InstallerVersion } else { [version]('{0}.{1}.{2}' -f $packageVersion.Major, $packageVersion.Minor, ($packageVersion.Build + 1)) }
$wix = Get-Command wix.exe -ErrorAction SilentlyContinue
if (-not $wix) { throw '未找到 WiX Toolset v4+。请先安装 WiX Toolset CLI。' }
$output = Join-Path $root 'dist\installer'
New-Item -ItemType Directory -Force $output | Out-Null
$previousRollForward = $env:DOTNET_ROLL_FORWARD
$env:DOTNET_ROLL_FORWARD = 'Major'
& $wix.Source build (Join-Path $root 'installer\Product.wxs') -arch x64 -d "ProductVersion=$installerVersion" -d "SourceDir=$(Join-Path $root 'installer')" -o (Join-Path $output 'mu-agent-daemon.msi')
$env:DOTNET_ROLL_FORWARD = $previousRollForward
if ($LASTEXITCODE -ne 0) { throw 'MSI 构建失败。' }
Write-Host "MSI 已生成：$output\mu-agent-daemon.msi"

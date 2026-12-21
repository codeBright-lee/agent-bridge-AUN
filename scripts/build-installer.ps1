# Windows 在线 MSI 构建入口；桌面、运行时、后台和插件均在安装时下载。
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [Parameter(Mandatory = $true)][version]$InstallerVersion,
    [Parameter(Mandatory = $true)][string]$NativeHelperPath,
    [string]$WixPath = '',
    [string]$OutputPath = ''
)
$ErrorActionPreference = 'Stop'
$arguments = @((Join-Path $PSScriptRoot 'build-installer.mjs'), '--source-commit', $SourceCommit, '--installer-version', "$InstallerVersion", '--native-helper', $NativeHelperPath)
if ($WixPath) { $arguments += @('--wix', $WixPath) }
if ($OutputPath) { $arguments += @('--output', $OutputPath) }
& node.exe @arguments
if ($LASTEXITCODE -ne 0) { throw "MSI 构建失败，退出码：$LASTEXITCODE" }

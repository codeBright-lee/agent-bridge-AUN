# Windows 在线 MSI 构建入口；后台和插件由安装向导联网下载。
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [Parameter(Mandatory = $true)][version]$InstallerVersion,
    [Parameter(Mandatory = $true)][string]$NativeHelperPath,
    [string]$NodeArchivePath = '',
    [string]$OutputPath = ''
)
$ErrorActionPreference = 'Stop'
$arguments = @((Join-Path $PSScriptRoot 'build-installer.mjs'), '--source-commit', $SourceCommit, '--installer-version', "$InstallerVersion", '--native-helper', $NativeHelperPath)
if ($NodeArchivePath) { $arguments += @('--node-archive', $NodeArchivePath) }
if ($OutputPath) { $arguments += @('--output', $OutputPath) }
& node.exe @arguments
if ($LASTEXITCODE -ne 0) { throw "MSI 构建失败，退出码：$LASTEXITCODE" }

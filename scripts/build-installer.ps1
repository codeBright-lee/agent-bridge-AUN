# 兼容原构建命令；客户机只运行包内 Node.js 和编译后的 JavaScript。
param(
    [Parameter(Mandatory = $true)][string]$PackagePath,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [Parameter(Mandatory = $true)][version]$InstallerVersion,
    [Parameter(Mandatory = $true)][string]$NativeHelperPath,
    [string]$NodeArchivePath = '',
    [string]$OutputPath = ''
)
$ErrorActionPreference = 'Stop'
$arguments = @((Join-Path $PSScriptRoot 'build-installer.mjs'), '--package', $PackagePath, '--source-commit', $SourceCommit, '--installer-version', "$InstallerVersion", '--native-helper', $NativeHelperPath)
if ($NodeArchivePath) { $arguments += @('--node-archive', $NodeArchivePath) }
if ($OutputPath) { $arguments += @('--output', $OutputPath) }
& node.exe @arguments
if ($LASTEXITCODE -ne 0) { throw "MSI 构建失败，退出码：$LASTEXITCODE" }

# 在 Windows 构建独立 EXE，内嵌本次候选包，不依赖 npm latest 的同步进度。
param(
    [Parameter(Mandatory = $true)][string]$PackagePath,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [string]$OutputPath = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $env:TMPDIR) { throw '请先设置本次构建的 TMPDIR。' }
New-Item -ItemType Directory -Force $env:TMPDIR | Out-Null
$root = Split-Path -Parent $PSScriptRoot
$metadata = [IO.File]::ReadAllText((Join-Path $root 'package.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$package = (Resolve-Path -LiteralPath $PackagePath).Path
$packed = & tar.exe -xOf $package 'package/package.json'
if ($LASTEXITCODE -ne 0) { throw '无法读取内嵌 npm 包。' }
$packedMetadata = ($packed -join "`n") | ConvertFrom-Json
if ($packedMetadata.name -ne $metadata.name -or $packedMetadata.version -ne $metadata.version) { throw '内嵌包名称或版本与构建源码不一致。' }
if (-not $OutputPath) { $OutputPath = Join-Path $root ("dist\installer\agent-bridge-aun-$($metadata.version)-安装维护.exe") }
$destination = [IO.Path]::GetFullPath($OutputPath)
New-Item -ItemType Directory -Force (Split-Path $destination) | Out-Null
$work = Join-Path $env:TMPDIR ('exe-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $work | Out-Null
try {
    foreach ($file in @('launcher.ps1', 'setup.ps1', 'automatic.ps1', 'uninstall.ps1')) { Copy-Item -LiteralPath (Join-Path $root "installer\$file") -Destination $work }
    Copy-Item -LiteralPath $package -Destination (Join-Path $work 'agent-bridge-aun.tgz')
    $bundle = @{ version = $metadata.version; sourceCommit = $SourceCommit; sha256 = (Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash.ToLowerInvariant() }
    [IO.File]::WriteAllText((Join-Path $work 'bundle.json'), ($bundle | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    $archive = Join-Path $work 'payload.zip'
    Compress-Archive -LiteralPath @((Join-Path $work 'launcher.ps1'), (Join-Path $work 'setup.ps1'), (Join-Path $work 'automatic.ps1'), (Join-Path $work 'uninstall.ps1'), (Join-Path $work 'agent-bridge-aun.tgz'), (Join-Path $work 'bundle.json')) -DestinationPath $archive
    $framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
    & (Join-Path $framework 'csc.exe') /nologo /target:winexe /platform:x64 /optimize+ "/out:$destination" "/resource:$archive,payload.zip" /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll (Join-Path $root 'installer\Bootstrap.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Windows EXE 编译失败。' }
    Write-Host "Windows EXE 已生成：$destination"
    Get-FileHash -LiteralPath $destination -Algorithm SHA256
} finally { Remove-Item -LiteralPath $work -Recurse -Force }

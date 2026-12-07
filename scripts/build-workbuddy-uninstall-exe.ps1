param([string]$OutputPath = '')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $env:TMPDIR) { throw '请设置本次构建的 TMPDIR。' }
New-Item -ItemType Directory -Force $env:TMPDIR | Out-Null
$root = Split-Path -Parent $PSScriptRoot
if (-not $OutputPath) { $OutputPath = Join-Path $root "dist\installer\AgentBridge-Uninstall.exe" }
$destination = [IO.Path]::GetFullPath($OutputPath)
if (Test-Path -LiteralPath $destination) { throw "目标文件已存在，不覆盖：$destination" }
New-Item -ItemType Directory -Force (Split-Path $destination) | Out-Null
$work = Join-Path $env:TMPDIR ('workbuddy-uninstall-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $work | Out-Null
try {
    $sourcePath = Join-Path $root 'installer\WorkBuddyUninstall.cs'
    $source = [IO.File]::ReadAllText($sourcePath, [Text.Encoding]::UTF8)
    $stagedSource = Join-Path $work 'WorkBuddyUninstall.cs'
    [IO.File]::WriteAllText($stagedSource, $source, [Text.UTF8Encoding]::new($false))
    $framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
    $compiler = Join-Path $framework 'csc.exe'
    $uninstall = Join-Path $root 'installer\uninstall.ps1'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$destination" "/resource:$uninstall,BridgeUninstall" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Runtime.Serialization.dll $stagedSource
    if ($LASTEXITCODE -ne 0) { throw 'Agent Bridge 卸载 EXE 编译失败。' }
    Write-Host "Agent Bridge 卸载程序已生成：$destination"
    Get-FileHash -LiteralPath $destination -Algorithm SHA256
} finally { Remove-Item -LiteralPath $work -Recurse -Force }

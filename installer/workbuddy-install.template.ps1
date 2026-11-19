[CmdletBinding()]
param(
    [switch]$Preview
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$expectedVersion = '__MSI_VERSION__'
$expectedSha256 = '__MSI_SHA256__'
$msiName = "$expectedVersion-Bridge安装维护.msi"
$msiPath = Join-Path $PSScriptRoot $msiName

if (-not (Test-Path -LiteralPath $msiPath -PathType Leaf)) {
    throw "找不到配套安装包：$msiPath。请将本脚本与同版本 MSI 放在同一目录。"
}

$actualSha256 = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualSha256 -ne $expectedSha256) {
    throw "MSI 完整性校验失败。预期 SHA-256：$expectedSha256；实际 SHA-256：$actualSha256。"
}

Write-Output "安装包版本：$expectedVersion"
Write-Output "安装包路径：$msiPath"
Write-Output "SHA-256：$actualSha256"

if ($Preview) {
    Write-Output '预览完成，未启动安装程序。'
    exit 0
}

$logDirectory = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
$logPath = Join-Path $logDirectory "workbuddy-msi-$expectedVersion.log"
$msiexec = Join-Path $env:SystemRoot 'System32\msiexec.exe'
$arguments = @('/i', "`"$msiPath`"", '/L*v', "`"$logPath`"")

Write-Output '正在打开 Windows 安装界面；安装完成后本脚本会返回结果。'
Write-Output "安装日志：$logPath"
try {
    $process = Start-Process -FilePath $msiexec -ArgumentList $arguments -PassThru -Wait -WindowStyle Normal
} catch {
    throw "无法启动 Windows 安装程序：$($_.Exception.Message)；日志路径：$logPath"
}

switch ($process.ExitCode) {
    0 { Write-Output '安装程序已正常完成。' }
    3010 { Write-Output '安装程序已完成；Windows 要求重新启动。' }
    1641 { Write-Output '安装程序已完成并已启动 Windows 重启。' }
    1602 { throw "安装已由用户取消；Windows Installer 代码 1602。日志：$logPath" }
    default { throw "安装失败；Windows Installer 退出代码：$($process.ExitCode)。日志：$logPath" }
}

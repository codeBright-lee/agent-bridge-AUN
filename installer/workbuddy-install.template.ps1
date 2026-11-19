[CmdletBinding()]
param(
    [switch]$Preview,
    [string]$OwnerAid,
    [switch]$Interactive,
    [switch]$AllowWorkbuddyRestart
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$expectedVersion = '__INSTALLER_VERSION__'
$expectedSourceCommit = '__SOURCE_COMMIT__'
$expectedPayloadSha256 = '__PAYLOAD_SHA256__'
$payloadName = '__PAYLOAD_NAME__'
$payloadPath = Join-Path $PSScriptRoot $payloadName
$localRoot = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge'
$logPath = Join-Path $localRoot 'workbuddy-install.log'
$temporaryBase = if ($env:TMPDIR) { $env:TMPDIR } else { [IO.Path]::GetTempPath() }
$temporaryRoot = Join-Path $temporaryBase ('mab-workbuddy-' + [guid]::NewGuid().ToString('N'))

function Write-InstallStatus {
    param([string]$Message)
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
    Write-Output $line
    if (Test-Path -LiteralPath (Split-Path $logPath -Parent)) {
        Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    }
}

try {
    if ($OwnerAid -and $OwnerAid -notmatch '^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$') { throw 'Owner AID 格式无效，尚未安装或创建身份。' }
    if (-not (Test-Path -LiteralPath $payloadPath -PathType Leaf)) {
        throw "找不到安装载荷：$payloadPath。请将 .ps1 与同版本载荷 .tar.gz 放在同一目录。"
    }

    $actualPayloadSha256 = (Get-FileHash -LiteralPath $payloadPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualPayloadSha256 -ne $expectedPayloadSha256) {
        throw "安装载荷完整性校验失败。预期 SHA-256：$expectedPayloadSha256；实际 SHA-256：$actualPayloadSha256。"
    }

    New-Item -ItemType Directory -Path $localRoot -Force | Out-Null
    Write-InstallStatus "已核验安装载荷：版本 $expectedVersion；源码 $expectedSourceCommit。"
    New-Item -ItemType Directory -Path $temporaryRoot -Force | Out-Null
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    & $tar '-xzf' $payloadPath '-C' $temporaryRoot
    if ($LASTEXITCODE -ne 0) { throw "解压安装载荷失败，tar.exe 退出代码：$LASTEXITCODE。" }

    $node = Join-Path $temporaryRoot 'runtime\node.exe'
    $entry = Join-Path $temporaryRoot 'node\entry.js'
    $helper = Join-Path $temporaryRoot 'windows-host.exe'
    $bundlePath = Join-Path $temporaryRoot 'bundle.json'
    $packagePath = Join-Path $temporaryRoot 'app\node_modules\mu-agent-daemon\package.json'
    foreach ($required in @($node, $entry, $helper, $bundlePath, $packagePath)) {
        if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "载荷缺少必需文件：$required。" }
    }

    $bundle = Get-Content -LiteralPath $bundlePath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    $package = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    if ($bundle.installerVersion -ne $expectedVersion -or $bundle.sourceCommit -ne $expectedSourceCommit -or $package.name -ne 'mu-agent-daemon' -or $package.version -ne $bundle.version) {
        throw '载荷清单、后台包名或版本不一致，已停止安装。'
    }
    $nodeVersion = (& $node '--version' | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -ne "v$($bundle.nodeVersion)") { throw "包内 Node.js 版本校验失败：$nodeVersion。" }
    $helperHash = (Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($helperHash -ne $bundle.nativeSha256) { throw 'Windows 系统辅助程序完整性校验失败。' }
    $manifest = Get-Content -LiteralPath (Join-Path $temporaryRoot 'script-files.json') -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
    & $node $entry 'self-test'
    if ($LASTEXITCODE -ne 0) { throw "安装载荷自检失败，Node.js 退出代码：$LASTEXITCODE。" }

    if ($Preview) {
        Write-InstallStatus '预览验证通过，未停止后台、复制文件或启动安装向导。'
        exit 0
    }

    if ($OwnerAid -and -not $Interactive) {
        Write-InstallStatus '正在核对 Owner AID 与已有安装进度。'
        & $node $entry 'automatic-check' '--owner' $OwnerAid
        if ($LASTEXITCODE -ne 0) { throw "Owner AID 核对失败，Node.js 退出代码：$LASTEXITCODE；原后台未停止。" }
    }

    $installRoot = $localRoot
    $oldNode = Join-Path $installRoot 'runtime\node.exe'
    $oldEntry = Join-Path $installRoot 'node\entry.js'
    if ((Test-Path -LiteralPath $oldNode -PathType Leaf) -and (Test-Path -LiteralPath $oldEntry -PathType Leaf)) {
        Write-InstallStatus '正在停止 Bridge 后台并释放安装文件。'
        & $oldNode $oldEntry 'stop'
        if ($LASTEXITCODE -ne 0) { throw "停止旧后台失败，Node.js 退出代码：$LASTEXITCODE；未覆盖安装文件。" }
    }

    Write-InstallStatus '正在复制已校验的运行环境和后台文件。'
    Get-ChildItem -LiteralPath $temporaryRoot -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $installRoot -Recurse -Force
    }
    $installedNode = Join-Path $installRoot 'runtime\node.exe'
    $installedEntry = Join-Path $installRoot 'node\entry.js'
    foreach ($file in $manifest) {
        $installedPath = Join-Path $installRoot $file.path
        if (-not (Test-Path -LiteralPath $installedPath -PathType Leaf) -or (Get-FileHash -LiteralPath $installedPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $file.sha256) {
            throw "安装文件校验失败：$installedPath；未修改启动任务或开始自动关联。"
        }
    }
    & $installedNode $installedEntry 'self-test'
    if ($LASTEXITCODE -ne 0) { throw "安装后自检失败，Node.js 退出代码：$LASTEXITCODE。" }

    if ($Interactive -or -not $OwnerAid) {
        Write-InstallStatus '文件安装完成，正在启动自动配置向导。'
        & $installedNode $installedEntry '--launch' 'setup'
        if ($LASTEXITCODE -ne 0) { throw "安装向导未能启动，Node.js 退出代码：$LASTEXITCODE。" }
        Write-InstallStatus '安装向导已启动。浏览器会显示实时进度；Bridge 审批通过后将自动查找并关联办公 AI。'
    } else {
        Write-InstallStatus '正在通过控制台自动安装，实时输出每个办公 AI 的关联进度。'
        $arguments = @($installedEntry, 'automatic', '--owner', $OwnerAid)
        if ($AllowWorkbuddyRestart) { $arguments += '--allow-workbuddy-restart' }
        & $installedNode @arguments
        $code = $LASTEXITCODE
        if ($code -eq 2) {
            Write-InstallStatus '安装完成，部分办公 AI 关联未完成；成功项和原身份已保留，可再次执行重试。'
            exit 2
        }
        if ($code -ne 0) { throw "自动安装未完成，Node.js 退出代码：$code。" }
        Write-InstallStatus '安装与办公 AI 自动关联已完成；可稍后在 ABWeb 绑定 AI 管家。'
    }
    Write-InstallStatus "完整运行日志：$localRoot\maintenance.log"
} catch {
    New-Item -ItemType Directory -Path (Split-Path $logPath -Parent) -Force | Out-Null
    Write-InstallStatus "安装失败：$($_.Exception.Message)"
    throw
} finally {
    if (Test-Path -LiteralPath $temporaryRoot) { Remove-Item -LiteralPath $temporaryRoot -Recurse -Force -ErrorAction SilentlyContinue }
}

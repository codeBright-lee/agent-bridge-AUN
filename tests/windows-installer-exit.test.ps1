# 在独立目录验证关闭向导、清理旧进程和再次启动，不安装软件或修改 AID。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$setupPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\setup.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($setupPath, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$definitions = foreach ($name in @('Write-SetupLog', 'Stop-SetupProcessTree', 'Stop-OldSetupProcesses', 'Initialize-WizardGui', 'Invoke-WizardNpmInstall', 'Restore-BridgeMigration')) {
    $node = $ast.Find({ param($item) $item -is [Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -eq $name }, $true)
    if (-not $node) { throw "缺少退出清理函数：$name" }
    $node.Extent.Text
}
$testRoot = Join-Path $env:TEMP ('mab-exit-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testRoot | Out-Null
$script:children = @()
$script:installChildren = @()
function Start-TestProcess {
    param([string]$Path)
    $p = Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$Path`"" -WindowStyle Hidden -PassThru
    $script:children += $p
    return $p
}
function Wait-TestFile {
    param([string]$Path)
    $deadline = (Get-Date).AddSeconds(12)
    while (-not (Test-Path -LiteralPath $Path)) {
        if ((Get-Date) -gt $deadline) { throw "等待测试文件超时：$Path" }
        Start-Sleep -Milliseconds 100
    }
}
try {
    $fixture = Join-Path $testRoot 'child.ps1'
    [IO.File]::WriteAllText($fixture, 'Set-Content -LiteralPath (Join-Path $PSScriptRoot ''child.pid'') -Value $PID; Start-Sleep -Seconds 60', [Text.Encoding]::UTF8)
    $npm = Join-Path $testRoot 'npm.cmd'
    [IO.File]::WriteAllText($npm, "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0child.ps1`"`r`n", [Text.Encoding]::ASCII)
    $runner = Join-Path $testRoot 'setup.ps1'
    $testScript = ($definitions -join "`r`n") + @'

$ErrorActionPreference = 'Stop'
$script:SetupLog = Join-Path $PSScriptRoot 'setup.log'
if ($args[0] -eq 'old') {
    Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\child.ps1`"" -WindowStyle Hidden | Out-Null
    Set-Content -LiteralPath (Join-Path $PSScriptRoot 'old.ready') -Value $PID
    Start-Sleep -Seconds 60
    exit
}
Stop-OldSetupProcesses $PSCommandPath
Initialize-WizardGui
$closer = New-Object System.Windows.Forms.Timer
$closer.Interval = 100
$closer.Add_Tick({
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'child.pid')) {
        $closer.Stop()
        $script:WizardForm.Close()
    }
})
$closer.Start()
Invoke-WizardNpmInstall (Join-Path $PSScriptRoot 'npm.cmd') | Out-Null
Set-Content -LiteralPath (Join-Path $PSScriptRoot 'continued') -Value '关闭后错误地继续执行'
'@
    [IO.File]::WriteAllText($runner, $testScript, [Text.Encoding]::UTF8)
    # 路径相似但不相同的进程必须保留。
    $otherPath = Join-Path $testRoot 'other-setup.ps1'
    [IO.File]::WriteAllText($otherPath, 'Start-Sleep -Seconds 60', [Text.Encoding]::UTF8)
    $other = Start-TestProcess $otherPath
    foreach ($round in @(1, 2)) {
        $pidFile = Join-Path $testRoot 'child.pid'
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        $p = Start-TestProcess $runner
        Wait-TestFile $pidFile
        $childId = [int](Get-Content -LiteralPath $pidFile)
        $script:installChildren += $childId
        if (-not $p.WaitForExit(12000)) { throw "第 $round 次关闭后向导进程没有退出。" }
        if ($p.ExitCode -ne 0) { throw "第 $round 次向导异常退出：$($p.ExitCode)" }
        if (Get-Process -Id $childId -ErrorAction SilentlyContinue) { throw '关闭后安装子进程仍存活。' }
        if (Test-Path -LiteralPath (Join-Path $testRoot 'continued')) { throw '关闭后仍继续安装。' }
        if (-not (Get-Process -Id $other.Id -ErrorAction SilentlyContinue)) { throw '误杀其它脚本进程。' }
    }
    Remove-Item -LiteralPath (Join-Path $testRoot 'child.pid') -Force -ErrorAction SilentlyContinue
    $old = Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$runner`" old" -WindowStyle Hidden -PassThru
    $script:children += $old
    Wait-TestFile (Join-Path $testRoot 'old.ready')
    Wait-TestFile (Join-Path $testRoot 'child.pid')
    $oldChildId = [int](Get-Content -LiteralPath (Join-Path $testRoot 'child.pid'))
    $script:installChildren += $oldChildId
    Remove-Item -LiteralPath (Join-Path $testRoot 'child.pid') -Force -ErrorAction SilentlyContinue
    # 新实例必须结束旧向导及其子进程，再正常进入自己的 GUI。
    $fresh = Start-TestProcess $runner
    Wait-TestFile (Join-Path $testRoot 'child.pid')
    $freshChildId = [int](Get-Content -LiteralPath (Join-Path $testRoot 'child.pid'))
    $script:installChildren += $freshChildId
    if (-not $fresh.WaitForExit(12000)) { throw '清理旧进程后新向导未正常退出。' }
    if ($fresh.ExitCode -ne 0) { throw '清理旧进程后新向导异常退出。' }
    if (-not $old.WaitForExit(3000)) { throw '旧向导仍未结束。' }
    foreach ($childId in @($oldChildId, $freshChildId)) {
        if (Get-Process -Id $childId -ErrorAction SilentlyContinue) { throw "安装子进程 $childId 未结束。" }
    }
    if (Test-Path -LiteralPath (Join-Path $testRoot 'continued')) { throw '再次启动后关闭窗口仍继续安装。' }
    if (-not (Get-Process -Id $other.Id -ErrorAction SilentlyContinue)) { throw '清理旧向导时误杀其它脚本。' }
    Write-Output '向导退出、安装子进程清理和重复启动验证通过。'
} finally {
    foreach ($p in $script:children) {
        if (Get-Process -Id $p.Id -ErrorAction SilentlyContinue) { & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null }
    }
    foreach ($childId in $script:installChildren) { Stop-Process -Id $childId -Force -ErrorAction SilentlyContinue }
    Write-Output "测试记录：$testRoot"
}

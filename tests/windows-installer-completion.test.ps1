# 运行真实完成对话框，验证跳过与关闭不触发管家绑定，立即绑定复用 ABWeb。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$repository = Split-Path $PSScriptRoot -Parent
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $repository 'installer\setup.ps1'), [ref]$null, [ref]$null)
Invoke-Expression ($ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Show-OptionalHousekeeper' }, $true)).Extent.Text
function Set-WizardStep { }
function Write-SetupLog { }
function Start-Process { param($FilePath) $script:opened += $FilePath }
$script:opened = @()
$script:WizardForm = New-Object Windows.Forms.Form
try {
    foreach ($action in @('skip', 'close', 'bind')) {
        $script:completionAction = $action
        $timer = New-Object Windows.Forms.Timer
        $timer.Interval = 150
        $timer.Add_Tick({
            foreach ($form in @([Windows.Forms.Application]::OpenForms)) {
                if ($form.Text -notlike '安装完成：*') { continue }
                if ($script:completionAction -eq 'close') { $form.Close() }
                elseif ($script:completionAction -eq 'bind') { $form.Controls['BindHousekeeper'].PerformClick() }
                else { $form.AcceptButton.PerformClick() }
            }
        })
        try {
            $timer.Start()
            Show-OptionalHousekeeper 'bridge-test.agentid.cn' 53123
        } finally { $timer.Stop(); $timer.Dispose() }
        $expected = if ($action -eq 'bind') { 1 } else { 0 }
        if ($script:opened.Count -ne $expected) { throw "完成窗口 $action 错误触发浏览器或没有打开绑定页面。" }
    }
    if ($script:opened[0] -ne 'http://127.0.0.1:53123/abweb/channels/aun#bridge-section') { throw '没有使用当前后台的 ABWeb 管家绑定入口。' }
    '管家绑定跳过、关闭和打开 ABWeb 验证通过。'
} finally { $script:WizardForm.Dispose() }

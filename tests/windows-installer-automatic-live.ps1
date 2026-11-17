# .246 验收入口：只运行自动关联阶段，后台使用独立 state 和 SDK 槽位。
param([int]$Port, [string]$StateRoot, [string]$OwnerAid, [string]$SourceRoot)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
. (Join-Path $SourceRoot 'installer\automatic.ps1')
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $SourceRoot 'installer\setup.ps1'), [ref]$null, [ref]$null)
foreach ($name in @('Read-SetupJsonFile', 'Invoke-AunCommand', 'Find-AgentExecutable', 'Test-AgentInstalled')) {
    Invoke-Expression ($ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)).Extent.Text
}
function Write-SetupLog { param($Message) Write-Output $Message | Out-Host }
function Set-WizardStep { param($Index, $Message) Write-Output $Message | Out-Host }
function Show-WizardInput { return $OwnerAid }
function Initialize-WorkbuddyCdp { throw '真机验收不自动关闭客户端；请先让在线 WorkBuddy CDP 就绪。' }
$state = Invoke-AutomaticSetup $Port $StateRoot
if (-not $state.completed) { throw '自动配置未完成。' }
$state | ConvertTo-Json -Depth 10

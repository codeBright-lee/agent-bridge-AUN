# 仅提取向导函数并使用临时文件，不启动客户端或改动 AID。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$setup = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\setup.ps1'
$source = [IO.File]::ReadAllText($setup)
$ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$null)
$definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Find-AgentExecutable' }, $true)
Invoke-Expression $definition.Extent.Text
$fixture = Join-Path $env:TEMP ('mab-detection-' + [guid]::NewGuid().ToString('N'))
$previousLocalAppData = $env:LOCALAPPDATA
$previousProgramFiles = $env:ProgramFiles
$previousProgramFilesX86 = ${env:ProgramFiles(x86)}
try {
    # 只从临时目录发现客户端，不让测试机已安装的版本参与比较。
    $env:LOCALAPPDATA = $fixture
    $env:ProgramFiles = Join-Path $fixture 'Program Files'
    ${env:ProgramFiles(x86)} = Join-Path $fixture 'Program Files (x86)'
    function Get-PSDrive { @() }
    $root = Join-Path $fixture '自定义目录\qwwork\QwenWorkCN'
    $old = Join-Path $root '1.3.9\QwenWorkCN.exe'
    $latest = Join-Path $root '1.3.10\QwenWorkCN.exe'
    foreach ($file in @($old, $latest)) {
        New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
        New-Item -ItemType File $file | Out-Null
    }
    function Get-CimInstance { [pscustomobject]@{ Name = 'QwenWorkCN.exe'; ExecutablePath = $old } }
    function Get-ItemProperty { @() }
    if ((Find-AgentExecutable 'qwenwork' '') -ne $latest) { throw '运行进程所在的自定义目录未检测到最新版本。' }
    function Get-CimInstance { @() }
    function Get-ItemProperty { [pscustomobject]@{ DisplayName = '千问办公'; DisplayIcon = ('"' + (Join-Path $root 'uninstallerIcon.ico') + '",0'); InstallLocation = '' } }
    if ((Find-AgentExecutable 'qwenwork' '') -ne $latest) { throw '卸载注册表图标所在的自定义目录未检测到最新版本。' }
    '自定义安装目录检测验证通过。'
} finally {
    $env:LOCALAPPDATA = $previousLocalAppData
    $env:ProgramFiles = $previousProgramFiles
    ${env:ProgramFiles(x86)} = $previousProgramFilesX86
    Remove-Item Function:\Get-PSDrive
    Remove-Item -LiteralPath $fixture -Recurse -Force
}

# 执行真实 GUI 准备代码，DSH 与其它客户端一样保存检测到的真实路径。
$start = $source.IndexOf('            $agentConfig = Invoke-RestMethod', $source.IndexOf('function Invoke-GuiBindingPlan'))
$end = $source.IndexOf('            Write-SetupLog "步骤：启动 Agent', $start)
$flow = $source.Substring($start, $end - $start)
function Find-AgentExecutable { 'D:\DSH\DeepSeek Harness.exe' }
function Set-WizardStep { }
function Invoke-RestMethod {
    param($Method, $Uri, $TimeoutSec, $ContentType, $Body)
    if ($Method -eq 'Patch') {
        $payload = [Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json
        if ($payload.executablePath -ne 'D:\DSH\DeepSeek Harness.exe') { throw 'DSH 未保存真实客户端路径。' }
        $script:dshPathSaved = $true
    }
    return @{}
}
$agent = 'dsh'; $aid = 'test.agentid.cn'; $port = 51111
Invoke-Expression $flow
if (-not $script:dshPathSaved) { throw 'DSH 启动前没有更新客户端路径。' }
'DSH GUI 配置验证通过。'

$start = $source.IndexOf("            `$sessionId = 'setup:'", $source.IndexOf('function Invoke-GuiBindingPlan'))
$end = $source.IndexOf('            $reply =', $start)
function Invoke-RestMethod {
    param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec)
    if ($Headers.Count) { throw 'DSH 首次验证不应传入不存在的续聊会话。' }
    return @{ choices = @(@{ message = @{ content = '安装验证成功' } }) }
}
Invoke-Expression $source.Substring($start, $end - $start)
'DSH 首次验证使用新会话。'

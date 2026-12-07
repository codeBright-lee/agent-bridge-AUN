# 使用隔离目录验证标准卸载与“清除个人数据”两种模式，不触碰真实后台和注册表。
$ErrorActionPreference = 'Stop'
if (-not $env:TMPDIR) { throw '请设置本次测试的 TMPDIR。' }
$root = Join-Path $env:TMPDIR ('mab-uninstall-options-' + [guid]::NewGuid().ToString('N'))
$state = Join-Path $root 'state'
$aun = Join-Path $root 'aun'
$profile = Join-Path $root 'profile'
$appData = Join-Path $root 'appdata'
$localAppData = Join-Path $root 'localappdata'
$scriptPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\uninstall.ps1'
$previous = @{
    AUN_HOME = $env:AUN_HOME
    EVOLCORE_HOME = $env:EVOLCORE_HOME
    AGENT_BRIDGE_STATE_DIR = $env:AGENT_BRIDGE_STATE_DIR
    USERPROFILE = $env:USERPROFILE
    APPDATA = $env:APPDATA
    LOCALAPPDATA = $env:LOCALAPPDATA
}
New-Item -ItemType Directory -Force $state, $aun, $profile, $appData, $localAppData | Out-Null
try {
    function Get-Command { return $null }
    function Get-ScheduledTask { return $null }
    function Get-CimInstance { return @() }
    function Write-TestFixture {
        New-Item -ItemType Directory -Force (Join-Path $state 'aun'), (Join-Path $aun 'AIDs\created.agentid.cn'), (Join-Path $aun 'AIDs\legacy-created.agentid.cn'), (Join-Path $aun 'AIDs\unrelated.agentid.cn'), (Join-Path $state 'npm'), (Join-Path $state 'downloads') | Out-Null
        New-Item -ItemType Directory -Force (Join-Path $localAppData 'mu-agent-bridge\nodejs') | Out-Null
        [IO.File]::WriteAllText((Join-Path $localAppData 'mu-agent-bridge\nodejs\node.exe'), 'test', [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $localAppData 'mu-agent-bridge\setup.log'), '测试安装日志', [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $state 'aun\config.json'), (@{ created_aids = @('created.agentid.cn'); aun_path = $aun; identities = @('created.agentid.cn', 'office.agentid.cn'); bindings = @{ 'bridge.agentid.cn' = 'manager'; 'office.agentid.cn' = 'workbuddy'; 'other.agentid.cn' = 'custom-agent' }; binding_times = @{ 'office.agentid.cn' = '2026-11-18T00:00:00Z' }; ability_selections = @{ 'office.agentid.cn' = @('file.read') } } | ConvertTo-Json -Depth 8), [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $state 'created-aids.json'), (ConvertTo-Json -InputObject @('legacy-created.agentid.cn')), [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $state 'installer-onboarding.json'), (@{ agents = @{ workbuddy = @{ aid = 'created.agentid.cn'; status = 'bound' } } } | ConvertTo-Json -Depth 6), [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $state 'daemon-address.json'), '{}', [Text.Encoding]::UTF8)
        New-Item -ItemType Directory -Force (Join-Path $profile '.mab') | Out-Null
        New-Item -ItemType Directory -Force (Join-Path $profile '.agent-bridge') | Out-Null
        [IO.File]::WriteAllText((Join-Path $profile '.agent-bridge\keep.txt'), '保留的插件配置', [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $profile '.mab\token.txt'), 'keep-me', [Text.Encoding]::UTF8)
        $script:prefix = Join-Path $appData 'npm'
        $script:customPrefix = Join-Path $root 'custom-npm'
        foreach ($entry in @(
            @{ prefix = $script:prefix; name = 'mu-agent-daemon' },
            @{ prefix = $script:prefix; name = 'agent-bridge-workbuddy' },
            @{ prefix = $script:prefix; name = 'agent-bridge-aun' },
            @{ prefix = $script:prefix; name = 'agent-bridge-auncore' },
            @{ prefix = $script:prefix; name = 'unrelated-tool' },
            @{ prefix = $script:customPrefix; name = 'mu-agent-bridge' }
        )) {
            $directory = Join-Path $entry.prefix ('node_modules\' + $entry.name)
            New-Item -ItemType Directory -Force $directory | Out-Null
            [IO.File]::WriteAllText((Join-Path $directory 'package.json'), (@{ name = $entry.name } | ConvertTo-Json), [Text.Encoding]::UTF8)
        }
        $cli = Join-Path $script:customPrefix 'node_modules\mu-agent-bridge\dist\src-ts\cli.js'
        [IO.File]::WriteAllText((Join-Path $profile '.mab\paths.json'), (@{ cli = $cli } | ConvertTo-Json), [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $script:prefix 'mab.cmd'), 'node "%~dp0\node_modules\mu-agent-daemon\dist\src-ts\cli.js" %*', [Text.Encoding]::UTF8)
        [IO.File]::WriteAllText((Join-Path $script:prefix 'agent-bridge.cmd'), 'node unrelated-tool\cli.js', [Text.Encoding]::UTF8)
    }

    Write-TestFixture
    $env:AGENT_BRIDGE_STATE_DIR = $state
    $env:USERPROFILE = $profile
    $env:APPDATA = $appData
    $env:LOCALAPPDATA = $localAppData
    & $scriptPath -SkipRegistryCleanup | Out-Null
    if (-not (Test-Path -LiteralPath (Join-Path $state 'aun\config.json'))) { throw '默认卸载错误删除了 Bridge 配置。' }
    if (-not (Test-Path -LiteralPath (Join-Path $aun 'AIDs\created.agentid.cn'))) { throw '默认卸载错误删除了 AID 私钥。' }
    if (-not (Test-Path -LiteralPath (Join-Path $aun 'AIDs\legacy-created.agentid.cn'))) { throw '默认卸载错误删除了旧清单 AID 私钥。' }
    if (-not (Test-Path -LiteralPath (Join-Path $profile '.mab\token.txt'))) { throw '默认卸载错误删除了用户凭据。' }
    if (-not (Test-Path -LiteralPath (Join-Path $profile '.agent-bridge\keep.txt'))) { throw '默认卸载错误删除了插件配置。' }
    if (Test-Path -LiteralPath (Join-Path $state 'npm')) { throw '默认卸载没有删除插件缓存。' }
    if (Test-Path -LiteralPath (Join-Path $localAppData 'mu-agent-bridge\nodejs')) { throw '默认卸载没有删除安装器下载的便携 Node.js。' }
    if (-not (Test-Path -LiteralPath (Join-Path $localAppData 'mu-agent-bridge\setup.log'))) { throw '默认保留数据卸载误删了安装日志。' }
    foreach ($path in @((Join-Path $script:prefix 'node_modules\mu-agent-daemon'), (Join-Path $script:prefix 'node_modules\agent-bridge-workbuddy'), (Join-Path $script:prefix 'node_modules\agent-bridge-aun'), (Join-Path $script:prefix 'node_modules\agent-bridge-auncore'), (Join-Path $script:customPrefix 'node_modules\mu-agent-bridge'), (Join-Path $script:prefix 'mab.cmd'))) {
        if (Test-Path -LiteralPath $path) { throw "本工程包或命令没有清理：$path" }
    }
    foreach ($path in @((Join-Path $script:prefix 'node_modules\unrelated-tool'), (Join-Path $script:prefix 'agent-bridge.cmd'))) {
        if (-not (Test-Path -LiteralPath $path)) { throw "误删其它 npm 工具：$path" }
    }

    Remove-Item -LiteralPath $state, $aun, $profile -Recurse -Force
    New-Item -ItemType Directory -Force $state, $aun, $profile | Out-Null
    Write-TestFixture
    & $scriptPath -RemoveBindings -SkipRegistryCleanup | Out-Null
    $config = [IO.File]::ReadAllText((Join-Path $state 'aun\config.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($config.bindings.'office.agentid.cn') { throw '清除关联后仍保留办公 Agent 绑定。' }
    if ($config.binding_times.'office.agentid.cn') { throw '清除关联后仍保留绑定时间。' }
    if ($config.ability_selections.'office.agentid.cn' -notcontains 'file.read') { throw '清除关系时误删了 AID 的其它能力配置。' }
    if ($config.bindings.'bridge.agentid.cn' -ne 'manager' -or $config.bindings.'other.agentid.cn' -ne 'custom-agent') { throw '清除办公关联时影响了管理或其它自定义绑定。' }
    if (-not (Test-Path -LiteralPath (Join-Path $aun 'AIDs\created.agentid.cn'))) { throw '只清除关联时误删了 AID 私钥。' }
    if (-not (Test-Path -LiteralPath (Join-Path $state 'installer-onboarding.json'))) { throw '只清除关联时误删了自动配置恢复进度。' }
    $progress = [IO.File]::ReadAllText((Join-Path $state 'installer-onboarding.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($progress.agents.workbuddy.aid -ne 'created.agentid.cn') { throw '清除关系后丢失了原办公 Agent 的 AID 恢复记录。' }

    Remove-Item -LiteralPath $state, $aun, $profile -Recurse -Force
    New-Item -ItemType Directory -Force $state, $aun, $profile | Out-Null
    Write-TestFixture
    & $scriptPath -RemoveUserData -SkipRegistryCleanup | Out-Null
    if (Test-Path -LiteralPath $state) { throw '清除个人数据后仍保留 Bridge 状态。' }
    if (Test-Path -LiteralPath (Join-Path $aun 'AIDs\created.agentid.cn')) { throw '清除个人数据后仍保留本工程创建的 AID。' }
    if (Test-Path -LiteralPath (Join-Path $aun 'AIDs\legacy-created.agentid.cn')) { throw '清除个人数据后仍保留旧清单中的 AID。' }
    if (-not (Test-Path -LiteralPath (Join-Path $aun 'AIDs\unrelated.agentid.cn'))) { throw '清除个人数据误删了其它 AID。' }
    if (Test-Path -LiteralPath (Join-Path $profile '.mab')) { throw '清除个人数据后仍保留 .mab 用户目录。' }
    if (Test-Path -LiteralPath (Join-Path $profile '.agent-bridge')) { throw '清除个人数据后仍保留 .agent-bridge 用户目录。' }
    if (Test-Path -LiteralPath (Join-Path $localAppData 'mu-agent-bridge\setup.log')) { throw '清除个人数据后仍保留旧安装日志。' }
    foreach ($source in @('config', 'environment', 'default')) {
        Write-TestFixture
        $external = Join-Path $profile '.evolcore'
        $independent = Join-Path $profile 'agent-bridge\aun'
        foreach ($homeRoot in @($external, $independent)) {
            New-Item -ItemType Directory -Force (Join-Path $homeRoot 'AIDs\created.agentid.cn') | Out-Null
            [IO.File]::WriteAllText((Join-Path $homeRoot 'AIDs\created.agentid.cn\sentinel'), '外部身份保留')
        }
        $config = @{ created_aids = @('created.agentid.cn') }
        if ($source -eq 'config') { $config.aun_path = $external }
        $env:AUN_HOME = if ($source -eq 'environment') { $external } else { $null }
        $env:EVOLCORE_HOME = $external
        [IO.File]::WriteAllText((Join-Path $state 'aun\config.json'), ($config | ConvertTo-Json), [Text.Encoding]::UTF8)
        & $scriptPath -RemoveUserData -SkipRegistryCleanup | Out-Null
        if (-not (Test-Path -LiteralPath (Join-Path $external 'AIDs\created.agentid.cn\sentinel'))) { throw '旧身份目录被卸载器清理。' }
        if (Test-Path -LiteralPath (Join-Path $independent 'AIDs\created.agentid.cn')) { throw '独立身份目录未清理。' }
    }
    'Windows 卸载数据、关联保留与清除选项验证通过。'
} finally {
    Remove-Item Function:Get-Command, Function:Get-ScheduledTask, Function:Get-CimInstance -ErrorAction SilentlyContinue
    foreach ($name in $previous.Keys) {
        if ($null -eq $previous[$name]) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
        else { Set-Item "Env:$name" $previous[$name] }
    }
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

# MSI 升级只停止后台；完整卸载默认保留用户数据和共享身份。
param(
    [switch]$RemoveUserData,
    [switch]$RemoveAids,
    [switch]$RemoveBindings,
    [switch]$StopOnly,
    [switch]$Preview,
    [switch]$LibraryOnly,
    [switch]$SkipRegistryCleanup,
    [string]$NodeExecutable
)

function Read-UninstallJson {
    param([string]$Path)
    return [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json -ErrorAction Stop
}

function Get-MabCli {
    param([string]$CommandLine)
    $tokens = @([regex]::Matches($CommandLine, '"([^"]*)"|(\S+)') | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value } })
    if ($tokens.Count -lt 3) { return }
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if ($tokens.Count -eq 7 -and ($tokens[0] -ieq 'powershell.exe' -or $tokens[0] -ieq $powershell) -and
        $tokens[1] -ieq '-NoProfile' -and $tokens[2] -ieq '-ExecutionPolicy' -and $tokens[3] -ieq 'Bypass' -and $tokens[4] -ieq '-File' -and $tokens[6] -ieq '-Run' -and
        $tokens[5] -iin @((Join-Path $env:USERPROFILE 'start-aba.ps1'), (Join-Path $env:USERPROFILE 'start-mab.ps1'))) {
        try {
            # 只核验旧任务参数和后台归属，不读取或执行旧 PowerShell 脚本。
            $pathsFile = @((Join-Path $env:USERPROFILE '.agent-bridge\paths.json'), (Join-Path $env:USERPROFILE '.mab\paths.json')) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
            if (-not $pathsFile) { return }
            $saved = Read-UninstallJson $pathsFile
            if (-not $saved.node -or -not $saved.cli -or -not (Test-Path -LiteralPath $saved.node -PathType Leaf) -or -not (Test-Path -LiteralPath $saved.cli -PathType Leaf)) { return }
            $cli = Get-MabCli ('"{0}" "{1}" start' -f $saved.node, $saved.cli)
            if (-not $cli) { return }
            $package = Read-UninstallJson (Join-Path (Split-Path (Split-Path (Split-Path $cli -Parent) -Parent) -Parent) 'package.json')
            if ($package.name -in @('agent-bridge-aun', 'mu-agent-daemon', 'mu-agent-bridge')) { return $cli }
        } catch { return }
        return
    }
    if ($tokens.Count -eq 5 -and $tokens[1] -eq 'run-hidden' -and [IO.Path]::GetFullPath($tokens[0]) -iin @((Join-Path $env:LOCALAPPDATA 'agent-bridge-aun\windows-host.exe'), (Join-Path $env:LOCALAPPDATA 'mu-agent-bridge\windows-host.exe'))) { $tokens = @($tokens[2..4]) }
    if ([IO.Path]::GetFileName($tokens[0]) -ine 'node.exe') { return }
    if ($tokens[2] -eq 'daemon') {
        $install = Split-Path (Split-Path ([IO.Path]::GetFullPath($tokens[1])) -Parent) -Parent
        $roots = @((Join-Path $env:LOCALAPPDATA 'agent-bridge-aun'), (Join-Path $env:LOCALAPPDATA 'mu-agent-bridge'))
        if ($install -notin $roots) { return }
        if ([IO.Path]::GetFullPath($tokens[0]) -ine (Join-Path $install 'runtime\node.exe') -or [IO.Path]::GetFullPath($tokens[1]) -ine (Join-Path $install 'node\entry.js')) { return }
        foreach ($name in @('agent-bridge-aun', 'mu-agent-daemon', 'mu-agent-bridge')) {
            $cli = Join-Path $install "app\node_modules\$name\dist\src-ts\cli.js"
            if (Test-Path -LiteralPath $cli) { return $cli }
        }
        return
    }
    if ($tokens[2] -notin @('start', '--serve')) { return }
    $cli = $tokens[1].Replace('/', '\')
    if ($cli -notmatch '(?i)\\node_modules\\(?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)\\dist\\src-ts\\cli\.js$') { return }
    return [IO.Path]::GetFullPath($cli)
}

function Get-BridgeStartupTasks {
    param([switch]$Strict)
    foreach ($name in @('aba', 'mab')) {
        $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if (-not $task) { continue }
        $actions = @($task.Actions)
        if ($actions.Count -ne 1 -or -not (Get-MabCli ('"{0}" {1}' -f $actions[0].Execute, $actions[0].Arguments))) {
            if ($Strict) { throw "$name 任务不属于已核验的 Bridge 启动入口，未修改或删除。" }
            continue
        }
        [pscustomobject]@{ Name = $name; Task = $task }
    }
}

function Get-BridgeMaintenanceState {
    $target = Join-Path $env:USERPROFILE '.agent-bridge\state'
    $legacy = Join-Path $env:APPDATA 'agent-bridge\state'
    $state = if ($env:AGENT_BRIDGE_STATE_DIR) { [IO.Path]::GetFullPath($env:AGENT_BRIDGE_STATE_DIR) } elseif (Test-Path -LiteralPath $target) { $target } elseif (Test-Path -LiteralPath $legacy) { $legacy } else { $target }
    $address = $null
    try { $address = Read-UninstallJson (Join-Path $state 'daemon-address.json') } catch { }
    return [pscustomobject]@{ Root = $state; Address = $address }
}

function Get-BridgeProgramsDirectory {
    $directory = [Environment]::GetFolderPath('Programs')
    if ($directory) { return $directory }
    # 首次安装或用户目录尚未建立时，系统 API 可能返回空字符串。
    return Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
}

function Get-MabGlobalModules {
    $directories = @((Join-Path $env:APPDATA 'npm\node_modules'))
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if ($npm) {
        $output = @(& $env:ComSpec /d /c ('call "{0}" root --global' -f $npm.Source) 2>&1)
        $paths = @($output | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -match '^[A-Za-z]:[\\/]' })
        if ($LASTEXITCODE -eq 0 -and $paths) { $directories += $paths[-1] }
    }
    return @($directories | ForEach-Object { [IO.Path]::GetFullPath($_) } | Select-Object -Unique)
}

function Assert-BridgeDirectory {
    param([string]$Path)
    if ((Test-Path -LiteralPath $Path) -and ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "项目目录是链接或重解析点，已停止清理：$Path" }
}

function Get-BridgeProgramInstallation {
    param([string]$Directory)
    $sourcePath = Join-Path $Directory 'install-source.json'
    $source = if (Test-Path -LiteralPath $sourcePath -PathType Leaf) { Read-UninstallJson $sourcePath } else { $null }
    $registration = $null
    foreach ($key in @('HKCU:\Software\agent-bridge-aun', 'HKCU:\Software\mu-agent-bridge')) {
        $candidate = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
        if ($candidate.InstallLocation -and [IO.Path]::GetFullPath([string]$candidate.InstallLocation).TrimEnd('\', '/') -ieq [IO.Path]::GetFullPath($Directory).TrimEnd('\', '/')) { $registration = $candidate; break }
    }
    if ($source.packaging -eq 'msi-online' -or $registration.ProductCode) {
        if ($registration.ProductCode -notmatch '^\{[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\}$' -or -not $registration.InstallLocation -or
            [IO.Path]::GetFullPath([string]$registration.InstallLocation).TrimEnd('\', '/') -ine [IO.Path]::GetFullPath($Directory).TrimEnd('\', '/')) {
            throw 'MSI 产品标识或安装路径无法核验，请从 Windows“已安装的应用”卸载；未手动删除程序文件。'
        }
        return [pscustomobject]@{ Files = @(); MsiProductCode = [string]$registration.ProductCode }
    }
    $bundlePath = Join-Path $Directory 'bundle.json'
    if (-not (Test-Path -LiteralPath $bundlePath -PathType Leaf)) { return }
    $bundle = Read-UninstallJson $bundlePath
    if (-not $bundle.packaging) { throw '检测到旧版 MSI 载荷，请从 Windows“已安装的应用”卸载；未手动删除程序文件。' }
    $package = $null
    foreach ($name in @('agent-bridge-aun', 'mu-agent-daemon', 'mu-agent-bridge')) {
        $path = Join-Path $Directory "app\node_modules\$name"
        Assert-BridgeDirectory $path
        if (Test-Path -LiteralPath (Join-Path $path 'package.json') -PathType Leaf) { $package = Read-UninstallJson (Join-Path $path 'package.json'); break }
    }
    $validMetadata = $bundle.packaging -eq 'script' -and $bundle.version -match '^\d+\.\d+\.\d+$' -and $bundle.installerVersion -match '^\d+\.\d+\.\d+$' -and $bundle.sourceCommit -match '^[a-f0-9]{40}$'
    $validCore = $validMetadata -and $package.name -in @('agent-bridge-aun', 'mu-agent-daemon', 'mu-agent-bridge') -and $package.version -match '^\d+\.\d+\.\d+$' -and [version]$package.version -ge [version]$bundle.version
    $verifiedRetry = $false
    $helper = Join-Path $Directory 'windows-host.exe'
    # 后台包已在中断卸载中删除时，只允许按清单核验过的辅助程序重试清理。
    if (-not $package -and $bundle.nativeSha256 -match '^[a-fA-F0-9]{64}$' -and (Test-Path -LiteralPath $helper -PathType Leaf)) {
        Assert-BridgeDirectory $helper
        $verifiedRetry = (Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash -ieq $bundle.nativeSha256
    }
    if (-not $validMetadata -or (-not $validCore -and -not $verifiedRetry)) {
        throw '程序载荷清单、后台包、辅助程序摘要或版本无法核验，未删除程序文件。'
    }
    $files = @('app', 'node', 'runtime', 'temporary', 'windows-host.exe', 'script-files.json', 'bundle.json', 'install-source.json', 'uninstall.ps1') | ForEach-Object { Join-Path $Directory $_ }
    $desktop = $null
    $desktopRecord = Join-Path $Directory 'desktop-install.json'
    if (Test-Path -LiteralPath $desktopRecord -PathType Leaf) {
        Assert-BridgeDirectory $desktopRecord
        $record = Read-UninstallJson $desktopRecord
        $desktopRoot = Join-Path $Directory 'desktop'
        $desktop = Join-Path $desktopRoot 'agent-bridge-desktop.exe'
        $desktopManifestPath = Join-Path $desktopRoot 'desktop-build.json'
        foreach ($path in @($desktopRoot, $desktopManifestPath, $desktop)) { Assert-BridgeDirectory $path }
        $desktopManifest = Read-UninstallJson $desktopManifestPath
        $digest = $desktopManifest.files.'agent-bridge-desktop.exe'
        if ($record.packageName -ne 'agent-bridge-desktop-win32-x64' -or $record.version -notmatch '^\d+\.\d+\.\d+$' -or
            $record.version -ne $desktopManifest.version -or $desktopManifest.rid -ne 'win-x64' -or $digest -notmatch '^[a-f0-9]{64}$' -or
            (Get-FileHash -LiteralPath $desktop -Algorithm SHA256).Hash -ine $digest) { throw 'npm 桌面载荷无法核验，未删除桌面文件。' }
        $files = @($files) + @($desktopRoot, $desktopRecord, (Join-Path $Directory 'dotnet-root.txt'))
    }
    foreach ($path in $files) { Assert-BridgeDirectory $path }
    return [pscustomobject]@{ Files = @($files); MsiProductCode = $null; Desktop = $desktop; Directory = $Directory }
}

function Invoke-BridgeMsiUninstall {
    param($Plan, [switch]$RemoveUserData, [switch]$RemoveBindings)
    $arguments = @('/x', $Plan.ProgramInstallation.MsiProductCode, '/qn', '/norestart')
    if ($RemoveUserData) { $arguments += 'BRIDGE_REMOVE_DATA=1' }
    if ($RemoveBindings -or $RemoveUserData) { $arguments += 'BRIDGE_REMOVE_BINDINGS=1' }
    $executable = if ($env:WINDIR) { Join-Path $env:WINDIR 'System32\msiexec.exe' } else { 'msiexec.exe' }
    $process = Start-Process -FilePath $executable -ArgumentList $arguments -Wait -PassThru
    if ($process.ExitCode -notin @(0, 3010)) { throw "Windows Installer 卸载未完成，退出码：$($process.ExitCode)。程序文件由 MSI 保留以便重试。" }
    if ($process.ExitCode -eq 3010) { Write-Output 'Windows Installer 卸载成功，需要重启 Windows 完成清理（3010）。' }
    Write-Output 'Windows Installer 已卸载本工程程序文件。'
}

function Remove-BridgeProgramFiles {
    param($Plan)
    foreach ($path in $Plan.ProgramInstallation.Files) { Remove-BridgePath $path }
}

function New-BridgeUninstallPlan {
    param([switch]$StopOnly)
    $state = Get-BridgeMaintenanceState
    $install = Join-Path $env:LOCALAPPDATA 'agent-bridge-aun'
    foreach ($candidate in @($install, (Join-Path $env:LOCALAPPDATA 'mu-agent-bridge'))) {
        if ((Test-Path -LiteralPath (Join-Path $candidate 'install-source.json')) -or (Test-Path -LiteralPath (Join-Path $candidate 'bundle.json'))) { $install = $candidate; break }
    }
    foreach ($path in @($install, (Join-Path $install 'app'), (Join-Path $install 'app\node_modules'), $state.Root, (Join-Path $state.Root 'npm'), (Join-Path $env:USERPROFILE '.mab'), (Join-Path $env:USERPROFILE '.agent-bridge'))) { Assert-BridgeDirectory $path }
    $packages = @{}
    $unverified = @()
    $modules = @()
    $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop | Where-Object { if (Get-MabCli ([string]$_.CommandLine)) { $_ } })
    foreach ($process in $processes) {
        $cli = Get-MabCli ([string]$process.CommandLine)
        $root = Split-Path (Split-Path (Split-Path $cli -Parent) -Parent) -Parent
        $modules += Split-Path $root -Parent
    }
    $tasks = @(Get-BridgeStartupTasks)
    foreach ($entry in $tasks) {
        $action = $entry.Task.Actions[0]
        $cli = Get-MabCli ('"{0}" {1}' -f $action.Execute, $action.Arguments)
        $modules += Split-Path (Split-Path (Split-Path (Split-Path $cli -Parent) -Parent) -Parent) -Parent
    }
    if ($StopOnly) { return [pscustomobject]@{ State = $state; Processes = $processes; Tasks = @($tasks | ForEach-Object { $_.Name }) } }
    $programInstallation = Get-BridgeProgramInstallation $install
    $modules += @(Get-MabGlobalModules)
    $pathsFile = Join-Path $env:USERPROFILE '.agent-bridge\paths.json'
    if (-not (Test-Path -LiteralPath $pathsFile)) { $pathsFile = Join-Path $env:USERPROFILE '.mab\paths.json' }
    if (Test-Path -LiteralPath $pathsFile) {
        $paths = Read-UninstallJson $pathsFile
        $cli = Get-MabCli ('node.exe "{0}" start' -f $paths.cli)
        if ($cli) { $modules += Split-Path (Split-Path (Split-Path (Split-Path $cli -Parent) -Parent) -Parent) -Parent }
    }
    # 只处理本项目已知包名，npm 目录中其它工具保留。
    $names = @('mu-agent-daemon', 'mu-agent-bridge', 'agent-bridge-abweb', 'agent-bridge-aun', 'agent-bridge-auncore', 'agent-bridge-chatgpt', 'agent-bridge-claude-cli', 'agent-bridge-codex-cli', 'agent-bridge-cc-tunnel', 'agent-bridge-codex-tunnel', 'agent-bridge-doubao', 'agent-bridge-dsh', 'agent-bridge-dsh-chrome', 'agent-bridge-feishu', 'agent-bridge-feishu-desktop', 'agent-bridge-hermes', 'agent-bridge-manager', 'agent-bridge-pa', 'agent-bridge-personal-assistant', 'agent-bridge-qwenwork', 'agent-bridge-workbuddy', 'agent-bridge-zcode')
    $modules += Join-Path $install 'app\node_modules'
    foreach ($name in $names) {
        Assert-BridgeDirectory (Join-Path $state.Root "npm\$name")
        Assert-BridgeDirectory (Join-Path $state.Root "npm\$name\node_modules")
        $modules += Join-Path $state.Root "npm\$name\node_modules"
    }
    $modules = @($modules | Select-Object -Unique)
    foreach ($directory in $modules) {
        foreach ($name in $names) {
            $root = Join-Path $directory $name
            if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
            Assert-BridgeDirectory $root
            if (-not (Test-Path -LiteralPath (Join-Path $root 'package.json') -PathType Leaf)) { $unverified += $root; continue }
            $metadata = Read-UninstallJson (Join-Path $root 'package.json')
            $renamedCore = $name -in @('mu-agent-bridge', 'mu-agent-daemon') -and $metadata.name -in @('mu-agent-bridge', 'mu-agent-daemon', 'agent-bridge-aun') -and (Test-Path -LiteralPath (Join-Path $root 'dist\src-ts\cli.js') -PathType Leaf)
            if ($metadata.name -ne $name -and -not $renamedCore) { throw "安装目录与包名不一致，已停止卸载：$root" }
            $packages[$root] = [pscustomobject]@{ Root = $root; Name = $name; Prefix = (Split-Path $directory -Parent) }
        }
    }
    $rootPath = [IO.Path]::GetFullPath($state.Root).TrimEnd('\')
    foreach ($protected in @($env:USERPROFILE, $env:APPDATA, $env:LOCALAPPDATA, $env:WINDIR, $env:ProgramFiles, [IO.Path]::GetPathRoot($rootPath))) {
        if ($protected -and $rootPath -ieq ([IO.Path]::GetFullPath($protected).TrimEnd('\'))) { throw 'Bridge 状态路径指向系统或用户根目录，已停止卸载。' }
    }
    $maintenanceName = 'agent-bridge-aun'
    if (-not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\agent-bridge-aun\Maintenance.exe')) -and (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\mu-agent-daemon\Maintenance.exe'))) { $maintenanceName = 'mu-agent-daemon' }
    return [pscustomobject]@{
        State = $state; Packages = @($packages.Values); UnverifiedDirectories = $unverified; Processes = $processes; Tasks = @($tasks | ForEach-Object { $_.Name })
        Prefixes = @($modules | ForEach-Object { Split-Path $_ -Parent } | Select-Object -Unique)
        UserDirectory = (Join-Path $env:USERPROFILE '.agent-bridge')
        LegacyUserDirectory = (Join-Path $env:USERPROFILE '.mab')
        AgentDirectory = (Join-Path $env:USERPROFILE '.agent-bridge')
        InstallDirectory = (Join-Path $env:LOCALAPPDATA ('Programs\' + $maintenanceName))
        LegacyDirectory = $install
        ProgramInstallation = $programInstallation
        RegistryKey = ('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $maintenanceName)
        Shortcut = (Join-Path (Get-BridgeProgramsDirectory) ($maintenanceName + ' 安装维护.lnk'))
    }
}

function Close-BridgeInstallerUi {
    $path = Join-Path $env:LOCALAPPDATA 'agent-bridge-aun\installer-ui.json'
    if (-not (Test-Path -LiteralPath $path)) { $path = Join-Path $env:LOCALAPPDATA 'mu-agent-bridge\installer-ui.json' }
    if (-not (Test-Path -LiteralPath $path)) { return }
    $ui = Read-UninstallJson $path
    if ($ui.port -lt 1 -or $ui.port -gt 65535 -or $ui.token -notmatch '^[a-f0-9]{64}$') { throw '安装界面记录无效，未继续卸载。' }
    $base = 'http://127.0.0.1:{0}' -f [int]$ui.port
    $headers = @{ 'x-installer-token' = [string]$ui.token }
    try { Invoke-RestMethod -Method Post -Uri "$base/close" -Headers $headers -TimeoutSec 5 -ErrorAction Stop | Out-Null }
    catch { if ($_.Exception -is [Net.WebException] -and $_.Exception.Status -eq [Net.WebExceptionStatus]::ConnectFailure) { return }; throw }
    $deadline = [DateTime]::UtcNow.AddSeconds(180)
    while ($true) {
        try { Invoke-RestMethod -Method Get -Uri "$base/state" -Headers $headers -TimeoutSec 1 -ErrorAction Stop | Out-Null }
        catch { if ($_.Exception -is [Net.WebException] -and $_.Exception.Status -eq [Net.WebExceptionStatus]::ConnectFailure) { return }; throw }
        if ([DateTime]::UtcNow -gt $deadline) { throw '旧安装界面尚未停止，未继续卸载。' }
        Start-Sleep -Milliseconds 200
    }
}

function Write-BridgeUninstallPreview {
    param($Plan)
    Write-Output '扫描发现的 Agent Bridge 后台和插件：'
    foreach ($entry in $Plan.Packages) { Write-Output ("{0}：{1}" -f $entry.Name, $entry.Root) }
    foreach ($directory in $Plan.UnverifiedDirectories) { Write-Output "缺少包清单，保留未核验的残留：$directory" }
    if (-not $Plan.Packages.Count) { Write-Output '未发现已安装的项目包；仍可清理本工程缓存和启动入口。' }
    Write-Output '扫描发现的安装和数据目录：'
    foreach ($directory in @($Plan.LegacyDirectory, $Plan.InstallDirectory, $Plan.State.Root, $Plan.UserDirectory, $Plan.LegacyUserDirectory)) {
        if (Test-Path -LiteralPath $directory -PathType Container) { Write-Output $directory }
    }
    foreach ($name in $Plan.Tasks) { Write-Output "已发现本工程的 $name 启动任务。" }
    if ($Plan.ProgramInstallation.MsiProductCode) { Write-Output "程序文件由 Windows Installer 卸载：$($Plan.ProgramInstallation.MsiProductCode)" }
    elseif ($Plan.ProgramInstallation.Files.Count) { Write-Output '将删除清单核验通过的程序文件，保留安装目录中的未知文件。' }
    else { Write-Output '缺少完整载荷清单，保留未核验的程序文件；仅移除已确认归属的包和入口。' }
    Write-Output '清理范围：停止 Bridge，移除本工程后台、接入插件、缓存和命令入口。办公 AI 应用本身保留。'
}

function Stop-MabForUninstall {
    param($Plan, [switch]$RemoveTask)
    # 插件停止会退出桌面 Agent；卸载只结束已核验的后台，不结束客户端进程。
    foreach ($name in $Plan.Tasks) {
        try { Stop-ScheduledTask -TaskName $name -ErrorAction Stop } catch { Write-Output "停止 $name 任务需要进一步清理，将按实际进程继续处理。" }
    }
    foreach ($process in $Plan.Processes) {
        $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.ProcessId)" -ErrorAction SilentlyContinue
        if (-not $current) { continue }
        if ([string]$current.CommandLine -ne [string]$process.CommandLine) { throw "后台进程已发生变化，已停止卸载：$($process.ProcessId)" }
        if ($process.CreationDate -and $current.CreationDate -ne $process.CreationDate) { throw "后台 PID 已被复用，已停止卸载：$($process.ProcessId)" }
        $handle = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
        if (-not $handle) { continue }
        try {
            # Windows 可在进程退出后暂时保留进程对象；对象存在不能代表进程仍在运行。
            if ($handle.HasExited) { continue }
            if ($current.CreationDate -and [math]::Abs(($handle.StartTime.ToUniversalTime() - $current.CreationDate.ToUniversalTime()).TotalSeconds) -gt 2) { throw '后台进程身份已变化，已停止卸载。' }
            Stop-Process -InputObject $handle -Force -ErrorAction Stop
            if (-not $handle.WaitForExit(15000)) { throw "后台进程未在 15 秒内退出，已停止卸载：$($process.ProcessId)" }
            $handle.Refresh()
            if (-not $handle.HasExited) { throw "后台进程仍在运行，已停止卸载：$($process.ProcessId)" }
            Write-Output "后台进程已退出：$($process.ProcessId)。"
        } finally { $handle.Dispose() }
    }
    if ($RemoveTask -and $Plan.Tasks.Count) {
        $command = ($Plan.Tasks | ForEach-Object { "if (Get-ScheduledTask -TaskName '$_' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName '$_' -Confirm:`$false -ErrorAction Stop }" }) -join '; '
        try { Invoke-Expression $command }
        catch {
            $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes('$ErrorActionPreference=''Stop'';' + $command))
            $elevated = Start-Process -FilePath 'powershell.exe' -ArgumentList "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded" -Verb RunAs -Wait -PassThru -ErrorAction Stop
            if ($elevated.ExitCode -ne 0) { throw 'Windows 未允许删除 Bridge 启动任务，卸载已停止。' }
        }
    }
}

function Remove-BridgePath {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    # Node.js 的递归删除支持长路径，并且不会沿目录链接删除其它位置的内容。
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($node) {
        if (-not $env:TMPDIR) { $env:TMPDIR = Join-Path $env:LOCALAPPDATA ('agent-bridge-aun\temporary\' + [guid]::NewGuid().ToString('N')) }
        New-Item -ItemType Directory -Force $env:TMPDIR | Out-Null
        $scriptPath = Join-Path $env:TMPDIR ('uninstall-cleanup-' + [guid]::NewGuid().ToString('N') + '.cjs')
        try {
            # PowerShell 5.1 会丢失原生 -e 参数中的双引号，独立脚本避免重新解释 JavaScript。
            [IO.File]::WriteAllText($scriptPath, 'try { require("node:fs").rmSync(process.argv[2], {recursive:true,force:true,maxRetries:3,retryDelay:200}); } catch (error) { console.log(error.stack || String(error)); process.exitCode = 1; }', [Text.UTF8Encoding]::new($false))
            $output = @(& $node.Source $scriptPath $Path)
            if ($LASTEXITCODE -ne 0) { throw "文件占用或权限不足，未能删除：$Path；$($output -join ' ')" }
        } finally { if (Test-Path -LiteralPath $scriptPath) { Remove-Item -LiteralPath $scriptPath -Force } }
    } else {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
    }
    if (Test-Path -LiteralPath $Path) { throw "文件仍然存在，卸载未完成：$Path" }
}

function Remove-BridgeCreatedAids {
    param($Plan)
    $configPath = Join-Path $Plan.State.Root 'aun\config.json'
    $config = if (Test-Path -LiteralPath $configPath -PathType Leaf) { Read-UninstallJson $configPath } else { @{} }
    $aids = @($config.created_aids)
    $legacyCreatedAids = Join-Path $Plan.State.Root 'created-aids.json'
    if (Test-Path -LiteralPath $legacyCreatedAids -PathType Leaf) {
        $legacyJson = [IO.File]::ReadAllText($legacyCreatedAids, [Text.Encoding]::UTF8)
        # PowerShell 会展开仅含一个元素的数组，先核验 JSON 根类型再收集身份。
        if (-not $legacyJson.TrimStart().StartsWith('[')) { throw '旧版 AID 创建清单格式错误，未清理身份密钥。' }
        $legacy = ConvertFrom-Json -InputObject $legacyJson -ErrorAction Stop
        foreach ($aid in $legacy) { $aids += $aid }
    }
    $aids = @($aids | Where-Object { $_ -is [string] -and $_ -match '^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$' } | Select-Object -Unique)
    if (-not $aids.Count) { Write-Output '没有本工程创建的 AID 清单，跳过 AID 密钥清理。'; return }
    # 卸载仅处理独立目录；不沿目录联接访问外部身份。
    function Test-IndependentAunPath([string]$Value) {
        $path = [IO.Path]::GetFullPath($Value)
        if (@($path -split '[\\/]' | Where-Object { $_ -ieq '.evolcore' }).Count) { return $false }
        while ($path) {
            if (Test-Path -LiteralPath $path) {
                $item = Get-Item -LiteralPath $path -Force
                if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
            }
            $path = [IO.Path]::GetDirectoryName($path)
        }
        return $true
    }
    $fallback = Join-Path $env:USERPROFILE '.agent-bridge\aun'
    $candidate = if ($config.aun_path) { [string]$config.aun_path } elseif ($env:AUN_HOME) { $env:AUN_HOME } else { $fallback }
    $aunPath = if (@(([IO.Path]::GetFullPath($candidate)) -split '[\\/]' | Where-Object { $_ -ieq '.evolcore' }).Count) { $fallback } else { [IO.Path]::GetFullPath($candidate) }
    if (-not (Test-IndependentAunPath $aunPath) -or -not (Test-IndependentAunPath (Join-Path $aunPath 'AIDs'))) { throw 'AUN 数据目录必须与外部身份完全分开，未清理身份。' }
    $aidsRoot = [IO.Path]::GetFullPath((Join-Path $aunPath 'AIDs'))
    foreach ($aid in $aids) {
        $path = [IO.Path]::GetFullPath((Join-Path $aidsRoot $aid))
        if ([IO.Path]::GetDirectoryName($path) -ine $aidsRoot -or -not (Test-Path -LiteralPath $path -PathType Container)) { continue }
        if (-not (Test-IndependentAunPath $path)) { throw 'AID 目录指向外部身份，未清理身份。' }
        Remove-BridgePath $path
        Write-Output "已删除本工程记录创建的 AID 本地密钥：$aid。网络身份注册保留。"
    }
}

function Remove-BridgeOfficeBindings {
    param($Plan, [switch]$Online)
    $path = Join-Path $Plan.State.Root 'aun\config.json'
    if (-not (Test-Path -LiteralPath $path)) { return }
    $config = Read-UninstallJson $path
    $office = @('workbuddy', 'qwenwork', 'doubao', 'dsh', 'dsh-chrome', 'chatgpt', 'zcode', 'hermes')
    $entries = @($config.bindings.psobject.Properties | Where-Object { $_.Value -in $office })
    if ($Online) {
        # 后台可用时复用正常解绑，先撤销已发布能力；失败时停止卸载，保留重试条件。
        $address = $Plan.State.Address
        if ($address -and @($Plan.Processes.ProcessId) -contains [int]$address.pid) {
            foreach ($entry in $entries) {
                $body = @{ aid = $entry.Name } | ConvertTo-Json -Compress
                $result = Invoke-RestMethod -Method Post -Uri ('http://127.0.0.1:{0}/api/plugins/aun/unbind' -f [int]$address.port) -ContentType 'application/json' -Body $body -TimeoutSec 30
                if (-not $result.ok) { throw "解除关联失败：$($entry.Name)" }
            }
        }
        return
    }
    foreach ($entry in $entries) {
        $config.bindings.psobject.Properties.Remove($entry.Name)
        if ($config.binding_times) { $config.binding_times.psobject.Properties.Remove($entry.Name) }
        Write-Output "已清除办公 Agent 关联：$($entry.Name) -> $($entry.Value)。AID 和私钥保留。"
    }
    # 后台已停止，原子替换配置；保留身份清单、归属和其它管理关联。
    $temporary = $path + '.' + [guid]::NewGuid().ToString('N') + '.new'
    $backup = $temporary + '.previous'
    try {
        [IO.File]::WriteAllText($temporary, ($config | ConvertTo-Json -Depth 100), [Text.UTF8Encoding]::new($false))
        [IO.File]::Replace($temporary, $path, $backup)
        Remove-Item -LiteralPath $backup -Force
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}

function Invoke-BridgeUninstall {
    param($Plan, [switch]$RemoveUserData, [switch]$RemoveAids, [switch]$RemoveBindings)
    Close-BridgeInstallerUi
    $program = $Plan.ProgramInstallation
    if ($NodeExecutable -and $program.Files.Count -and (Test-Path -LiteralPath (Join-Path $program.Directory 'mobile\server\bin.mjs') -PathType Leaf)) {
        & $NodeExecutable (Join-Path $PSScriptRoot 'node\entry.js') 'stop-mobile-for-uninstall' $program.Directory $Plan.State.Root
        if ($LASTEXITCODE -ne 0) { throw '未能停止已登记的手机共享进程，卸载尚未移除后台文件。' }
        Write-Output '已停止本工程手机共享进程，保留共享设置和授权。'
    }
    if ($RemoveBindings -or $RemoveUserData) { Remove-BridgeOfficeBindings $Plan -Online }
    Stop-MabForUninstall $Plan -RemoveTask
    if ($Plan.ProgramInstallation.Desktop) {
        $program = $Plan.ProgramInstallation
        $oldRuntime = $env:DOTNET_ROOT_X64
        try {
            $marker = Join-Path $program.Directory 'dotnet-root.txt'
            if (Test-Path -LiteralPath $marker -PathType Leaf) { $env:DOTNET_ROOT_X64 = [IO.File]::ReadAllText($marker).Trim() }
            $result = Start-Process -FilePath $program.Desktop -ArgumentList ('--install-root "{0}" --remove-desktop-updates' -f $program.Directory) -Wait -PassThru
            if ($result.ExitCode -ne 0) { throw "桌面退出或更新缓存清理失败（$($result.ExitCode)），可重试卸载。" }
        } finally { $env:DOTNET_ROOT_X64 = $oldRuntime }
    }
    if ($RemoveBindings -and -not $RemoveUserData) { Remove-BridgeOfficeBindings $Plan }
    foreach ($entry in $Plan.Packages) {
        Remove-BridgePath $entry.Root
        Write-Output "已卸载：$($entry.Name)。"
    }
    foreach ($prefix in $Plan.Prefixes) {
        foreach ($name in @('aba', 'aba.cmd', 'aba.ps1', 'mab', 'mab.cmd', 'mab.ps1', 'agent-bridge', 'agent-bridge.cmd', 'agent-bridge.ps1')) {
            $path = Join-Path $prefix $name
            if ((Test-Path -LiteralPath $path -PathType Leaf) -and ([IO.File]::ReadAllText($path) -match '(?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)[\\/]dist[\\/]src-ts[\\/]cli\.js|(?:mu-agent-bridge|agent-bridge-aun)-msi')) { Remove-BridgePath $path }
        }
        foreach ($backup in @(Get-ChildItem -LiteralPath $prefix -Directory -Filter '.aba-migration-*' -ErrorAction SilentlyContinue)) {
            # 迁移备份中只删除已核验的本工程包和命令，不递归删除未知文件。
            foreach ($name in @('mu-agent-bridge', 'mu-agent-daemon', 'agent-bridge-aun')) {
                $path = Join-Path $backup.FullName $name
                if ((Test-Path -LiteralPath $path) -and (Read-UninstallJson (Join-Path $path 'package.json')).name -eq $name) { Remove-BridgePath $path }
            }
            foreach ($name in @('aba', 'aba.cmd', 'aba.ps1', 'mab', 'mab.cmd', 'mab.ps1', 'agent-bridge', 'agent-bridge.cmd', 'agent-bridge.ps1')) {
                $path = Join-Path $backup.FullName $name
                if ((Test-Path -LiteralPath $path -PathType Leaf) -and ([IO.File]::ReadAllText($path) -match '(?:mu-agent-(?:bridge|daemon)|agent-bridge-aun)[\\/]dist[\\/]src-ts[\\/]cli\.js')) { Remove-BridgePath $path }
            }
            if (@(Get-ChildItem -LiteralPath $backup.FullName -Force).Count -eq 0) { Remove-BridgePath $backup.FullName }
        }
    }
    foreach ($name in @('npm', 'downloads')) {
        $path = Join-Path $Plan.State.Root $name
        $unverified = @($Plan.UnverifiedDirectories | Where-Object { $_.StartsWith($path + '\', [StringComparison]::OrdinalIgnoreCase) })
        if ($unverified.Count -and -not $RemoveUserData) { Write-Output "缓存目录包含未核验的残留，已保留：$path"; continue }
        Remove-BridgePath $path
    }
    Remove-BridgePath (Join-Path $Plan.State.Root 'daemon-address.json')
    Remove-BridgePath (Join-Path $Plan.State.Root 'daemon.lock')
    if ($RemoveAids) { Remove-BridgeCreatedAids $Plan }
    if ($RemoveUserData) {
        Remove-BridgePath $Plan.State.Root
        foreach ($name in @('paths.json', 'token.txt', 'daemon.log', 'daemon-error.log', 'startup-error.log')) { Remove-BridgePath (Join-Path $Plan.UserDirectory $name) }
        Remove-BridgePath $Plan.LegacyUserDirectory
        try { [IO.Directory]::Delete($Plan.UserDirectory, $false) } catch { }
        foreach ($name in @('setup.log', 'maintenance.log', 'maintenance-error.log', 'workbuddy-install.log', 'daemon-startup.log')) { Remove-BridgePath (Join-Path $Plan.LegacyDirectory $name) }
        Write-Output '已清除 Bridge 配置、插件数据、会话、日志和本地访问凭据。共享 AID 密钥库保留。'
    } else { Write-Output '已保留 Bridge 配置、会话和 AID，重装后可继续使用。' }
    if (-not $SkipRegistryCleanup) {
        Remove-BridgePath $Plan.Shortcut
        if (Test-Path -LiteralPath $Plan.RegistryKey) { Remove-Item -LiteralPath $Plan.RegistryKey -Recurse -Force -ErrorAction Stop }
    }
    # 最后删除安装器下载的 Node.js，确保前面的长路径清理仍能使用它。
    Remove-BridgePath (Join-Path $Plan.LegacyDirectory 'nodejs')
    Write-Output '后台、插件和启动入口已卸载。'
}

if ($LibraryOnly) { return }
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$plan = New-BridgeUninstallPlan -StopOnly:$StopOnly
if ($Preview) { Write-BridgeUninstallPreview $plan; return }
if ($StopOnly) { Stop-MabForUninstall $plan; return }
if ($plan.ProgramInstallation.MsiProductCode) { Invoke-BridgeMsiUninstall $plan -RemoveUserData:$RemoveUserData -RemoveBindings:$RemoveBindings; return }
# “清除 Bridge 个人数据”同时清除本工程记录创建的 AID 本地密钥；共享密钥库中的其它身份保留。
Invoke-BridgeUninstall $plan -RemoveUserData:$RemoveUserData -RemoveAids:($RemoveAids -or $RemoveUserData) -RemoveBindings:$RemoveBindings
Remove-BridgeProgramFiles $plan

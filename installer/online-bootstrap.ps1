param(
    [ValidateSet('install', 'cleanup', 'rollback', 'commit')][string]$Operation = 'install',
    [string]$InstallRoot,
    [string]$InstallerVersion,
    [int]$UiLevel = 2,
    [switch]$MsiProgress,
    [switch]$Transactional
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Write-BootstrapStatus([string]$Message) {
    $line = '{0} [在线下载] {1}' -f [DateTime]::UtcNow.ToString('o'), $Message
    [IO.File]::AppendAllText($script:log, $line + "`r`n", [Text.UTF8Encoding]::new($false))
    if ($MsiProgress) { [Console]::Out.WriteLine($Message.Replace("`r", ' ').Replace("`n", ' ')); [Console]::Out.Flush() }
    if ($script:details) { $script:details.AppendText($Message + "`r`n"); $script:details.ScrollToCaret(); [Windows.Forms.Application]::DoEvents() }
}

function Get-BootstrapPath([string]$Root, [string]$Name) {
    if (-not $Name -or $Name.Contains('\') -or $Name -match '[<>:"|?*\x00-\x1f]' -or @($Name.Split('/') | Where-Object { -not $_ -or $_ -eq '.' -or $_ -eq '..' -or $_.EndsWith('.') -or $_.EndsWith(' ') }).Count) { throw "下载清单路径无效：$Name" }
    $full = [IO.Path]::GetFullPath(([IO.Path]::Combine($Root, $Name)))
    if (-not $full.StartsWith([IO.Path]::GetFullPath($Root).TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw '下载清单超出程序目录。' }
    return $full
}

function Get-BootstrapNativePath([string]$Path) {
    if ($Path.StartsWith('\\?\')) { return $Path }
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.StartsWith('\\')) { return '\\?\UNC\' + $full.Substring(2) }
    return '\\?\' + $full
}

function Test-BootstrapFiles([string]$Root, $Files) {
    if (-not $Files -or -not @($Files.PSObject.Properties).Count) { throw '下载文件清单为空。' }
    $expected = @{}
    foreach ($item in $Files.PSObject.Properties) {
        $file = Get-BootstrapNativePath (Get-BootstrapPath $Root $item.Name)
        if ($expected.ContainsKey($item.Name) -or $item.Value -notmatch '^[a-f0-9]{64}$') { throw '下载文件清单重复或摘要无效。' }
        $expected[$item.Name] = $true
        if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -ne $item.Value) { throw "下载文件校验失败：$($item.Name)" }
    }
    foreach ($item in Get-ChildItem -LiteralPath (Get-BootstrapNativePath $Root) -Recurse -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '下载载荷不接受目录或文件链接。' }
        if (-not $item.PSIsContainer) {
            $name = $item.FullName.Substring((Get-BootstrapNativePath $Root).TrimEnd('\').Length + 1).Replace('\', '/')
            if ($name -notin @('desktop-build.json', 'setup-build.json') -and -not $expected.ContainsKey($name)) { throw "下载载荷混入清单外文件：$name" }
        }
    }
}

function Format-BootstrapSize([double]$Bytes) {
    if ($Bytes -ge 1GB) { return ('{0:F1} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:F1} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:F1} KB' -f ($Bytes / 1KB)) }
    return ('{0:F0} B' -f $Bytes)
}

function Get-BootstrapProgressText([string]$Name, [long]$Received, [long]$Total, [double]$Speed) {
    $size = if ($Total -ge 0) { Format-BootstrapSize $Total } else { '总大小未知' }
    $percentage = if ($Total -gt 0) { ' | {0:F0}%' -f [Math]::Min(100, [Math]::Floor(100.0 * $Received / $Total)) } else { '' }
    return ('{0} | 已下载 {1} / {2} | 速度 {3}/s{4}' -f $Name, (Format-BootstrapSize $Received), $size, (Format-BootstrapSize $Speed), $percentage)
}

function Write-BootstrapProgress([string]$Name, [long]$Received, [long]$Total, [double]$Speed) {
    if ($MsiProgress -and $Total -gt 0) { [Console]::Out.WriteLine('BRIDGE_DOWNLOAD_PROGRESS:' + [Math]::Min(1000, [Math]::Floor(1000.0 * $Received / $Total))) }
    $message = Get-BootstrapProgressText $Name $Received $Total $Speed
    if ($script:transferStatus) { $script:transferStatus.Text = $message; [Windows.Forms.Application]::DoEvents() }
    Write-BootstrapStatus $message
}

function Test-BootstrapArchive([string]$Archive, [string]$Integrity) {
    if ($Integrity -cnotmatch '^sha512-[A-Za-z0-9+/]{86}==$') { throw 'npm 桌面归档缺少有效 SHA-512 完整性摘要。' }
    $inputFile = [IO.File]::OpenRead($Archive); $hash = [Security.Cryptography.SHA512]::Create()
    try {
        if (('sha512-' + [Convert]::ToBase64String($hash.ComputeHash($inputFile))) -cne $Integrity) { throw 'npm 桌面归档完整性校验失败，未安装。' }
    } finally { $inputFile.Dispose(); $hash.Dispose() }
}

function Invoke-BootstrapDownload([string]$Url, [string]$Destination) {
    $uri = [Uri]$Url
    if ($uri.Scheme -ne 'https' -or $uri.Host -notin @('nodejs.org', 'registry.npmjs.org', 'dotnetcli.blob.core.windows.net', 'builds.dotnet.microsoft.com', 'dotnetcli.azureedge.net') -or -not $uri.IsDefaultPort -or $uri.UserInfo) { throw '在线下载来源无效。' }
    $name = [IO.Path]::GetFileName($uri.AbsolutePath)
    if ($name -eq 'latest') { $name = 'agent-bridge-desktop-win32-x64 最新版本信息' }
    $request = [Net.HttpWebRequest]::Create($uri); $request.AllowAutoRedirect = $false
    $response = $null; $inputStream = $null; $output = $null; $complete = $false
    try {
        $deadline = [DateTime]::UtcNow.AddMinutes(15)
        Write-BootstrapProgress $name 0 -1 0
        $task = $request.GetResponseAsync()
        while (-not $task.IsCompleted) {
            if ([DateTime]::UtcNow -gt $deadline) { throw '在线下载超时，请检查网络后重试。' }
            if ($script:details) { [Windows.Forms.Application]::DoEvents() }; Start-Sleep -Milliseconds 50
        }
        $response = $task.GetAwaiter().GetResult()
        if ([int]$response.StatusCode -ne 200) { throw "在线下载失败，HTTP $([int]$response.StatusCode)。" }
        $total = $response.ContentLength
        if ($total -gt 256MB) { throw '在线下载文件超过大小限制。' }
        $inputStream = $response.GetResponseStream(); $output = [IO.File]::Create($Destination)
        $buffer = New-Object byte[] 65536; $received = 0L; $previousBytes = 0L; $previousTime = 0.0
        $clock = [Diagnostics.Stopwatch]::StartNew()
        Write-BootstrapProgress $name 0 $total 0
        $task = $inputStream.ReadAsync($buffer, 0, $buffer.Length)
        while ($true) {
            if ([DateTime]::UtcNow -gt $deadline) { throw '在线下载超时，请检查网络后重试。' }
            $seconds = $clock.Elapsed.TotalSeconds
            if ($seconds - $previousTime -ge 1) {
                Write-BootstrapProgress $name $received $total (($received - $previousBytes) / ($seconds - $previousTime))
                $previousBytes = $received; $previousTime = $seconds
            }
            if ($task.IsCompleted) {
                $count = $task.GetAwaiter().GetResult()
                if ($count -eq 0) { break }
                $received += $count
                if ($received -gt 256MB) { throw '在线下载文件超过大小限制。' }
                $output.Write($buffer, 0, $count)
                $task = $inputStream.ReadAsync($buffer, 0, $buffer.Length)
            } else {
                if ($script:details) { [Windows.Forms.Application]::DoEvents() }; [void]$task.Wait(20)
            }
        }
        if ($total -ge 0 -and $received -ne $total) { throw '下载字节数与服务器声明大小不一致。' }
        Write-BootstrapProgress $name $received $total ($received / [Math]::Max($clock.Elapsed.TotalSeconds, 0.001))
        Write-BootstrapStatus ('下载完成：{0}，共 {1}。' -f $name, (Format-BootstrapSize $received))
        $complete = $true
    } finally {
        $request.Abort()
        if ($inputStream) { $inputStream.Dispose() }; if ($output) { $output.Dispose() }; if ($response) { $response.Dispose() }
        if (-not $complete -and (Test-Path -LiteralPath $Destination)) { Remove-Item -LiteralPath $Destination -Force }
    }
}

function Invoke-BootstrapProcess([string]$Exe, [string[]]$Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new($Exe)
    $info.UseShellExecute = $false; $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8; $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $info.Arguments = ($Arguments | ForEach-Object { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }) -join ' '
    $process = [Diagnostics.Process]::new(); $process.StartInfo = $info
    try {
        if (-not $process.Start()) { throw '无法启动在线下载进程。' }
        $output = $process.StandardOutput.ReadToEndAsync(); $errors = $process.StandardError.ReadToEndAsync()
        $deadline = [DateTime]::UtcNow.AddMinutes(15)
        while (-not $process.WaitForExit(100)) {
            if ([DateTime]::UtcNow -gt $deadline) { $process.Kill(); $process.WaitForExit(); throw 'npm 下载超时，请检查网络后重试。' }
            if ($script:details) { [Windows.Forms.Application]::DoEvents() }
        }
        $text = $output.GetAwaiter().GetResult() + $errors.GetAwaiter().GetResult()
        if ($text.Trim()) { Write-BootstrapStatus $text.Trim() }
        if ($process.ExitCode -ne 0) { throw "在线下载进程失败，退出码 $($process.ExitCode)。" }
    } finally { $process.Dispose() }
}

function Test-CompatibleNodeVersion([string]$Version) {
    try {
        $parsed = [version](($Version -replace '^v', ''))
        return $parsed -ge [version]'22.16.0'
    } catch { return $false }
}

function Test-BootstrapX64Executable([string]$Path) {
    $stream = $null; $reader = $null
    try {
        $stream = [IO.File]::OpenRead($Path); $reader = [IO.BinaryReader]::new($stream)
        if ($stream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5a4d) { return $false }
        $stream.Position = 60; $offset = $reader.ReadInt32()
        if ($offset -lt 64 -or $offset -gt $stream.Length - 6) { return $false }
        $stream.Position = $offset
        return $reader.ReadUInt32() -eq 0x4550 -and $reader.ReadUInt16() -eq 0x8664
    } catch { return $false }
    finally { if ($reader) { $reader.Dispose() } elseif ($stream) { $stream.Dispose() } }
}

function Find-CompatibleNode([string]$InstallRoot) {
    $candidates = @([IO.Path]::Combine($InstallRoot, 'runtime', 'node.exe')) + @(Get-Command node.exe -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
    foreach ($node in @($candidates | Select-Object -Unique)) {
        if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { continue }
        if (-not (Test-BootstrapX64Executable $node)) { continue }
        try { $versionText = (& $node --version) -replace '^v', '' } catch { continue }
        if (-not (Test-CompatibleNodeVersion $versionText)) { continue }
        $version = [version]$versionText
        $npm = Join-Path (Split-Path -Parent $node) 'node_modules\npm\bin\npm-cli.js'
        if (Test-Path -LiteralPath $npm -PathType Leaf) {
            Write-BootstrapStatus "复用现有 Node.js $version 和 npm，不下载 Node.js。"
            return @{ Node = $node; Npm = $npm; Source = 'system' }
        }
    }
    return $null
}

function Get-DotnetRootFromRuntimeList([string[]]$Lines) {
    foreach ($line in $Lines) {
        $match = [regex]::Match($line, '^Microsoft\.NETCore\.App\s+10\.\d+\.\d+\s+\[(.+)\\shared\\Microsoft\.NETCore\.App\]$')
        if ($match.Success) {
            $root = [IO.Path]::GetFullPath($match.Groups[1].Value)
            if (Test-Path -LiteralPath ([IO.Path]::Combine($root, 'dotnet.exe')) -PathType Leaf) { return $root }
        }
    }
    return $null
}

function Get-DotnetRuntimeFile($Metadata) {
    foreach ($release in $Metadata.releases) {
        if ($release.runtime.version -notmatch '^10\.\d+\.\d+$') { continue }
        $file = @($release.runtime.files | Where-Object { $_.rid -eq 'win-x64' -and $_.name -eq 'dotnet-runtime-win-x64.zip' } | Select-Object -First 1)[0]
        if (-not $file) { continue }
        if ($file.hash -notmatch '^[a-fA-F0-9]{128}$') { throw '官方 .NET 10 Runtime 缺少 SHA-512 摘要。' }
        $uri = [Uri]$file.url
        if ($uri.Host -notin @('builds.dotnet.microsoft.com', 'dotnetcli.azureedge.net')) { throw '官方 .NET 10 Runtime 下载地址无效。' }
        return $file
    }
    return $null
}

function Find-InstalledDotnet10([string]$InstallRoot) {
    $candidates = @()
    foreach ($command in @(Get-Command dotnet.exe -All -ErrorAction SilentlyContinue)) { $candidates += $command.Source }
    foreach ($root in @([Environment]::GetEnvironmentVariable('DOTNET_ROOT_X64', 'Process'), [Environment]::GetEnvironmentVariable('DOTNET_ROOT', 'Process'))) {
        if ($root) { $candidates += [IO.Path]::Combine($root, 'dotnet.exe') }
    }
    foreach ($folder in @((Join-Path $env:ProgramFiles 'dotnet'), (Join-Path $env:LOCALAPPDATA 'Microsoft\dotnet'), (Join-Path $env:USERPROFILE '.dotnet'))) {
        if ($folder) { $candidates += [IO.Path]::Combine($folder, 'dotnet.exe') }
    }
    $candidates += [IO.Path]::Combine($InstallRoot, 'dotnet-runtime', 'dotnet.exe')
    $marker = [IO.Path]::Combine($InstallRoot, 'dotnet-root.txt')
    if (Test-Path -LiteralPath $marker -PathType Leaf) {
        $previousRoot = [IO.File]::ReadAllText($marker).Trim()
        if ($previousRoot) { $candidates += [IO.Path]::Combine($previousRoot, 'dotnet.exe') }
    }
    foreach ($candidate in @($candidates | Select-Object -Unique)) {
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf) -or -not (Test-BootstrapX64Executable $candidate)) { continue }
        try {
            $root = Get-DotnetRootFromRuntimeList @(& $candidate --list-runtimes 2>$null)
            if ($root) { Write-BootstrapStatus "复用现有 .NET 10 Runtime：$root"; return $root }
        } catch { }
    }
    return $null
}

function Install-DotnetRuntime([string]$Destination, [string]$Stage) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Write-BootstrapStatus '未检测到 .NET 10 Runtime，正在单独下载官方运行时。'
    $metadataPath = [IO.Path]::Combine($Stage, 'dotnet-releases.json')
    Invoke-BootstrapDownload 'https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/10.0/releases.json' $metadataPath
    $metadata = [IO.File]::ReadAllText($metadataPath) | ConvertFrom-Json
    $file = Get-DotnetRuntimeFile $metadata
    if (-not $file) { throw '官方 .NET 10 发布清单缺少 Windows x64 Runtime。' }
    $uri = [Uri]$file.url
    $archive = [IO.Path]::Combine($Stage, 'dotnet-runtime.zip')
    Invoke-BootstrapDownload $uri.AbsoluteUri $archive
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash -ine $file.hash) { throw '官方 .NET 10 Runtime 校验失败。' }
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $Destination)
    if (-not (Test-Path -LiteralPath ([IO.Path]::Combine($Destination, 'dotnet.exe')) -PathType Leaf) -or
        -not (Test-Path -LiteralPath ([IO.Path]::Combine($Destination, 'shared\Microsoft.NETCore.App')) -PathType Container)) { throw '解压后的 .NET 10 Runtime 不完整。' }
    Write-BootstrapStatus '官方 .NET 10 Runtime 已校验并准备完成。'
}

function Complete-BootstrapFiles([string]$Root, [switch]$Rollback) {
    $Root = Get-BootstrapNativePath $Root
    $backup = [IO.Path]::Combine($Root, '.online-rollback')
    if (-not (Test-Path -LiteralPath $backup)) { return }
    $state = [IO.File]::ReadAllText(([IO.Path]::Combine($backup, 'state.json'))) | ConvertFrom-Json
    if (@($state.original | Where-Object { $_ -notin $script:payloadNames }).Count) { throw '在线恢复清单无效，已保留备份。' }
    if ($Rollback) {
        foreach ($name in $script:payloadNames) {
            $saved = [IO.Path]::Combine($backup, $name); $target = [IO.Path]::Combine($Root, $name)
            if (Test-Path -LiteralPath $saved) {
                if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
                Move-Item -LiteralPath $saved -Destination $target
            } elseif ($name -notin $state.original -and (Test-Path -LiteralPath $target)) { Remove-Item -LiteralPath $target -Recurse -Force }
        }
    }
    Remove-Item -LiteralPath $backup -Recurse -Force
}

function Install-BootstrapFiles([string]$Source, [string]$Destination) {
    $Source = Get-BootstrapNativePath $Source; $Destination = Get-BootstrapNativePath $Destination
    $backup = [IO.Path]::Combine($Destination, '.online-rollback')
    if (Test-Path -LiteralPath $backup) { throw "上次安装备份尚未处理，请保留并核对：$backup" }
    New-Item -ItemType Directory -Force $backup | Out-Null
    $original = @($script:payloadNames | Where-Object { Test-Path -LiteralPath ([IO.Path]::Combine($Destination, $_)) })
    [IO.File]::WriteAllText(([IO.Path]::Combine($backup, 'state.json')), (@{ original = $original } | ConvertTo-Json))
    try {
        foreach ($name in $script:payloadNames) {
            $target = [IO.Path]::Combine($Destination, $name)
            if ($name -in $original) { Move-Item -LiteralPath $target -Destination ([IO.Path]::Combine($backup, $name)) }
            $inputFile = [IO.Path]::Combine($Source, $name)
            if ($name -eq 'dotnet-root.txt' -and -not (Test-Path -LiteralPath $inputFile)) { continue }
            if (-not (Test-Path -LiteralPath $inputFile)) { throw "在线安装配套缺失：$name" }
            Copy-Item -LiteralPath $inputFile -Destination $target -Recurse
            if (-not (Test-Path -LiteralPath $target)) { throw "在线安装配套未复制：$name" }
        }
    } catch {
        $failure = $_
        try { Complete-BootstrapFiles $Destination -Rollback }
        catch { throw "在线载荷切换及恢复未完成，原文件保留在 $backup；$($_.Exception.Message)" }
        throw $failure
    }
}

function Remove-BootstrapFiles([string]$Root) {
    $Root = Get-BootstrapNativePath $Root
    $marker = [IO.Path]::Combine($Root, '.online-desktop.json')
    if (-not (Test-Path -LiteralPath $marker)) { return }
    $data = [IO.File]::ReadAllText($marker) | ConvertFrom-Json
    if ($data.packageName -ne 'agent-bridge-desktop-win32-x64' -or $data.version -notmatch '^\d+\.\d+\.\d+$') { throw '在线安装来源无效，未删除程序文件。' }
    foreach ($name in $script:payloadNames) {
        $target = [IO.Path]::Combine($Root, $name)
        if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
    }
}

function Install-OnlineDesktop([string]$Root, [string]$Version) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $stage = [IO.Path]::Combine([IO.Path]::GetTempPath(), ('ab-online-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)))
    New-Item -ItemType Directory -Force $stage | Out-Null
    try {
        $nodeInfo = Find-CompatibleNode $Root
        if (-not $nodeInfo) {
            Write-BootstrapStatus '未检测到 Node.js 22.16.0 或更高版本，正在下载官方 Node.js。'
            $sums = [IO.Path]::Combine($stage, 'SHASUMS256.txt')
            Invoke-BootstrapDownload 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt' $sums
            $match = [regex]::Match([IO.File]::ReadAllText($sums), '(?m)^([a-f0-9]{64})\s+(node-v[0-9.]+-win-x64.zip)\r?$')
            if (-not $match.Success) { throw '官方 Node.js 校验清单缺少 Windows x64 归档。' }
            $archive = [IO.Path]::Combine($stage, $match.Groups[2].Value)
            Invoke-BootstrapDownload ('https://nodejs.org/dist/latest-v22.x/' + $match.Groups[2].Value) $archive
            if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $match.Groups[1].Value) { throw '官方 Node.js 归档校验失败。' }
            $nodeExtract = [IO.Path]::Combine($stage, 'node-runtime'); [IO.Compression.ZipFile]::ExtractToDirectory($archive, $nodeExtract)
            $nodeRoot = Join-Path $nodeExtract ($match.Groups[2].Value -replace '\.zip$', '')
            $nodeInfo = @{ Node = [IO.Path]::Combine($nodeRoot, 'node.exe'); Npm = [IO.Path]::Combine($nodeRoot, 'node_modules\npm\bin\npm-cli.js'); Source = 'download' }
        }
        $node = $nodeInfo.Node; $npm = $nodeInfo.Npm
        if ($nodeInfo.Source -eq 'download') { Write-BootstrapStatus '已下载并校验 Node.js 运行环境，将仅复制 Node 与 npm 必需文件。' }
        Write-BootstrapStatus '正在从 npm 下载最新 Agent Bridge 桌面和首次安装配套；完成后继续原安装向导。'
        $download = [IO.Path]::Combine($stage, 'npm')
        New-Item -ItemType Directory $download | Out-Null
        [IO.File]::WriteAllText(([IO.Path]::Combine($download, 'package.json')), '{"name":"agent-bridge-online-download","version":"1.0.0","private":true}')
        $releaseFile = [IO.Path]::Combine($stage, 'latest.json')
        Write-BootstrapStatus '正在查询 agent-bridge-desktop-win32-x64@latest。'
        Invoke-BootstrapDownload 'https://registry.npmjs.org/agent-bridge-desktop-win32-x64/latest' $releaseFile
        $release = [IO.File]::ReadAllText($releaseFile) | ConvertFrom-Json
        if ($release.name -ne 'agent-bridge-desktop-win32-x64' -or $release.version -notmatch '^\d+\.\d+\.\d+$') { throw 'npm 最新桌面元数据名称或版本无效。' }
        $expectedUrl = 'https://registry.npmjs.org/agent-bridge-desktop-win32-x64/-/agent-bridge-desktop-win32-x64-' + $release.version + '.tgz'
        if ($release.dist.tarball -cne $expectedUrl) { throw 'npm 桌面归档下载地址无效。' }
        $archive = [IO.Path]::Combine($stage, 'desktop.tgz')
        Invoke-BootstrapDownload $release.dist.tarball $archive
        Write-BootstrapStatus '正在校验 npm 桌面归档完整性。'
        Test-BootstrapArchive $archive $release.dist.integrity
        Write-BootstrapStatus ('桌面 {0} 下载校验完成，正在本地解包安装。' -f $release.version)
        Invoke-BootstrapProcess $node @($npm, 'install', '--prefix', $download, $archive, '--registry=https://registry.npmjs.org', '--offline', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--engine-strict')
        $package = [IO.Path]::Combine($download, 'node_modules\agent-bridge-desktop-win32-x64')
        $metadata = [IO.File]::ReadAllText(([IO.Path]::Combine($package, 'package.json'))) | ConvertFrom-Json
        if ($metadata.name -ne 'agent-bridge-desktop-win32-x64' -or $metadata.version -cne $release.version) { throw '下载的桌面包名称或版本无效。' }
        $desktop = [IO.Path]::Combine($package, 'payload'); $setup = [IO.Path]::Combine($stage, 'setup')
        $setupArchive = [IO.Path]::Combine($package, 'setup.zip')
        if (Test-Path -LiteralPath $setupArchive) { [IO.Compression.ZipFile]::ExtractToDirectory($setupArchive, $setup) }
        if (-not (Test-Path -LiteralPath ([IO.Path]::Combine($setup, 'setup-build.json')))) { throw 'npm 最新桌面包尚未提供在线安装配套，请等待完整桌面包发布后重试；未使用旧内嵌文件。' }
        $desktopManifest = [IO.File]::ReadAllText(([IO.Path]::Combine($desktop, 'desktop-build.json'))) | ConvertFrom-Json
        $setupManifest = [IO.File]::ReadAllText(([IO.Path]::Combine($setup, 'setup-build.json'))) | ConvertFrom-Json
        foreach ($manifest in @($desktopManifest, $setupManifest)) {
            if ($manifest.protocolVersion -ne 1 -or $manifest.version -ne $metadata.version -or $manifest.rid -ne 'win-x64' -or $manifest.sourceCommit -notmatch '^[a-f0-9]{40}$') { throw '桌面与安装配套清单版本无效。' }
        }
        if ($desktopManifest.sourceCommit -ne $setupManifest.sourceCommit) { throw '桌面与安装配套源码不一致。' }
        Write-BootstrapStatus ('正在校验桌面 {0} 与全部配套文件。' -f $metadata.version)
        Test-BootstrapFiles $desktop $desktopManifest.files
        Test-BootstrapFiles $setup $setupManifest.files
        $dotnetRoot = $null; $dotnetLocal = $false; $dotnetDownload = $null
        if ($desktopManifest.runtime) {
            if ($desktopManifest.runtime.framework -ne 'Microsoft.NETCore.App' -or $desktopManifest.runtime.minimumVersion -ne '10.0.0') { throw '桌面运行时要求清单无效。' }
            $dotnetRoot = Find-InstalledDotnet10 $Root
            if (-not $dotnetRoot) {
                if ($desktopManifest.runtimeBundled -eq $true) {
                    $dotnetDownload = [IO.Path]::Combine($desktop, 'dotnet-runtime')
                } else {
                    $dotnetDownload = [IO.Path]::Combine($stage, 'dotnet-runtime')
                    Install-DotnetRuntime $dotnetDownload $stage
                }
                $dotnetLocal = $true
            } else {
                $standardRoots = @((Join-Path $env:ProgramFiles 'dotnet')) | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') }
                $dotnetLocal = -not ($standardRoots -contains [IO.Path]::GetFullPath($dotnetRoot).TrimEnd('\'))
            }
        }
        foreach ($name in @('agent-bridge-desktop.exe', 'agent-bridge-desktop.dll', 'maintenance/entry.js', 'maintenance/desktop.js')) {
            if (-not $desktopManifest.files.PSObject.Properties[$name]) { throw "桌面包缺少必需入口：$name" }
        }
        foreach ($name in @('node/entry.js', 'node/desktop.js', 'node/desktop-acp.js', 'node_modules/ws/package.json', 'node_modules/qrcode/package.json', 'mobile/server/bin.mjs', 'mobile/runtime/node.exe', 'mobile/provenance.json', 'windows-host.exe', 'windows-host.exe.json', 'install-source.json', 'uninstall.ps1')) {
            if (-not $setupManifest.files.PSObject.Properties[$name]) { throw "在线安装配套缺少必需文件：$name" }
        }
        $prepared = [IO.Path]::Combine($stage, 'prepared'); New-Item -ItemType Directory $prepared | Out-Null
        foreach ($name in @('node', 'node_modules', 'mobile', 'windows-host.exe', 'windows-host.exe.json', 'install-source.json', 'uninstall.ps1')) { Copy-Item -LiteralPath (Get-BootstrapNativePath ([IO.Path]::Combine($setup, $name))) -Destination (Get-BootstrapNativePath ([IO.Path]::Combine($prepared, $name))) -Recurse }
        $preparedRuntime = [IO.Path]::Combine($prepared, 'runtime'); New-Item -ItemType Directory $preparedRuntime | Out-Null
        Copy-Item -LiteralPath $node -Destination ([IO.Path]::Combine($preparedRuntime, 'node.exe'))
        $npmRoot = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($npm))
        New-Item -ItemType Directory -Force ([IO.Path]::Combine($preparedRuntime, 'node_modules')) | Out-Null
        Copy-Item -LiteralPath $npmRoot -Destination ([IO.Path]::Combine($preparedRuntime, 'node_modules', 'npm')) -Recurse
        if ($dotnetLocal) {
            $localDotnet = [IO.Path]::Combine([IO.Path]::GetFullPath($Root), 'dotnet-runtime')
            $dotnetSource = if ($dotnetDownload) { $dotnetDownload } else { $dotnetRoot }
            if ([IO.Path]::GetFullPath($dotnetSource) -ne [IO.Path]::GetFullPath($localDotnet)) {
                New-Item -ItemType Directory -Force $localDotnet | Out-Null
                Copy-Item -LiteralPath ([IO.Path]::Combine($dotnetSource, 'dotnet.exe')) -Destination $localDotnet -Force
                Copy-Item -LiteralPath ([IO.Path]::Combine($dotnetSource, 'host')) -Destination $localDotnet -Recurse -Force
                $shared = [IO.Path]::Combine($localDotnet, 'shared', 'Microsoft.NETCore.App'); New-Item -ItemType Directory -Force $shared | Out-Null
                Get-ChildItem -LiteralPath ([IO.Path]::Combine($dotnetSource, 'shared', 'Microsoft.NETCore.App')) -Directory | Where-Object { $_.Name -match '^10\.\d+\.\d+$' } | Copy-Item -Destination $shared -Recurse -Force
            }
            $dotnetRoot = $localDotnet
        }
        if ($dotnetRoot) { [IO.File]::WriteAllText(([IO.Path]::Combine($prepared, 'dotnet-root.txt')), $dotnetRoot, [Text.UTF8Encoding]::new($false)) }
        Move-Item -LiteralPath $desktop -Destination ([IO.Path]::Combine($prepared, 'desktop'))
        $source = [IO.File]::ReadAllText(([IO.Path]::Combine($prepared, 'install-source.json'))) | ConvertFrom-Json
        $source | Add-Member -NotePropertyName packaging -NotePropertyValue 'msi-online' -Force
        $source | Add-Member -NotePropertyName installerVersion -NotePropertyValue $Version -Force
        $source | Add-Member -NotePropertyName onlineDesktop -NotePropertyValue $true -Force
        [IO.File]::WriteAllText(([IO.Path]::Combine($prepared, 'install-source.json')), ($source | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText(([IO.Path]::Combine($prepared, '.online-desktop.json')), (@{ packageName = $metadata.name; version = $metadata.version } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
        Install-BootstrapFiles $prepared $Root
        if (-not $Transactional) { Complete-BootstrapFiles $Root }
        Write-BootstrapStatus ('桌面 {0} 下载并校验完成，即将继续原安装向导。' -f $metadata.version)
    } catch { Write-BootstrapStatus $_.Exception.ToString(); throw }
    finally { try { Remove-Item -LiteralPath (Get-BootstrapNativePath $stage) -Recurse -Force } catch { Write-BootstrapStatus ('下载暂存目录未清理，请保留日志后处理：' + $stage) } }
}

$script:payloadNames = @('runtime', 'node', 'node_modules', 'mobile', 'desktop', 'windows-host.exe', 'windows-host.exe.json', 'install-source.json', 'uninstall.ps1', '.online-desktop.json', 'dotnet-root.txt')

# 点源加载供隔离测试复用函数，不执行下载或修改安装。
if ($MyInvocation.InvocationName -eq '.') { return }
$script:details = $null; $script:transferStatus = $null; $form = $null
try {
    if (-not $InstallRoot -or -not [IO.Path]::IsPathRooted($InstallRoot)) { throw '必须提供完整程序安装目录。' }
    $InstallRoot = [IO.Path]::GetFullPath($InstallRoot)
    $logDirectory = Join-Path $env:LOCALAPPDATA 'agent-bridge-aun'
    New-Item -ItemType Directory -Force $logDirectory | Out-Null
    $script:log = [IO.Path]::Combine($logDirectory, 'maintenance.log')
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    if ($Operation -eq 'cleanup') { Remove-BootstrapFiles $InstallRoot; exit 0 }
    if ($Operation -eq 'rollback') { Complete-BootstrapFiles $InstallRoot -Rollback; exit 0 }
    if ($Operation -eq 'commit') { Complete-BootstrapFiles $InstallRoot; exit 0 }
    if ($UiLevel -ge 5 -and -not $MsiProgress) {
        Add-Type -AssemblyName System.Windows.Forms
        $form = [Windows.Forms.Form]::new(); $form.Text = 'Agent Bridge 桌面 — 下载组件'; $form.Width = 690; $form.Height = 410
        $form.StartPosition = 'CenterScreen'; $form.ControlBox = $false
        $script:details = [Windows.Forms.RichTextBox]::new(); $script:details.Dock = 'Fill'; $script:details.ReadOnly = $true
        $script:transferStatus = [Windows.Forms.Label]::new(); $script:transferStatus.Dock = 'Top'; $script:transferStatus.Height = 64
        $script:transferStatus.Padding = [Windows.Forms.Padding]::new(8); $script:transferStatus.UseMnemonic = $false
        $form.Controls.Add($script:details); $form.Controls.Add($script:transferStatus); $form.Show(); [Windows.Forms.Application]::DoEvents()
    }
    Install-OnlineDesktop $InstallRoot $InstallerVersion
} catch {
    if ($script:log) { Write-BootstrapStatus $_.Exception.ToString() }
    if ($UiLevel -ge 5) { Add-Type -AssemblyName System.Windows.Forms; [void][Windows.Forms.MessageBox]::Show(("在线下载未完成：{0}`r`n日志：{1}" -f $_.Exception.Message, $script:log), 'Agent Bridge 桌面') }
    exit 1
} finally { if ($form) { $form.Dispose() } }

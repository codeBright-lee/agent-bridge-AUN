param([string]$InstallRoot, [switch]$LibraryOnly)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)

function Read-BridgeAuditLog([string]$Path) {
    if(-not(Test-Path -LiteralPath $Path -PathType Leaf)){return @()}
    # PowerShell 5.1 的日志字符串带有 Provider 对象，序列化前必须移除扩展属性。
    @(Get-Content -LiteralPath $Path -Tail 200 -Encoding UTF8 |
        Where-Object {$_ -match '桌面已升级|桌面版本入口不可用|桌面更新失败'} |
        Select-Object -Last 16 | ForEach-Object {$_.ToString()})
}

function Get-BridgeDesktopVersionAudit([string]$Root) {
    if(-not $Root){
        $saved=Get-Content (Join-Path $env:USERPROFILE '.agent-bridge\paths.json') -Raw -Encoding UTF8|ConvertFrom-Json
        $Root=Split-Path (Split-Path ([string]$saved.node) -Parent) -Parent
    }
    $processes=@(Get-Process -Name agent-bridge-desktop -ErrorAction SilentlyContinue|ForEach-Object {
        $dll=Join-Path (Split-Path $_.Path -Parent) 'agent-bridge-desktop.dll'
        [ordered]@{pid=[int]$_.Id;session=[int]$_.SessionId;path=[string]$_.Path;version=[string](Get-Item -LiteralPath $dll).VersionInfo.ProductVersion}
    })
    $scopes=@(Get-ChildItem (Join-Path $env:LOCALAPPDATA 'agent-bridge-aun\desktop-update') -Directory -ErrorAction SilentlyContinue|ForEach-Object {
        $scope=$_.FullName;$pointer=Join-Path $scope 'current.json';$version=$null
        if(Test-Path -LiteralPath $pointer){$version=[string](Get-Content -LiteralPath $pointer -Raw -Encoding UTF8|ConvertFrom-Json).version}
        [ordered]@{scope=[string]$_.Name;version=$version;logs=@(Read-BridgeAuditLog (Join-Path $scope 'update.log'))}
    })
    $installers=@(foreach($desktop in @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('CommonDesktopDirectory'))){
        if($desktop -and (Test-Path -LiteralPath $desktop)){
            Get-ChildItem -LiteralPath $desktop -Filter '*.msi' -File|Where-Object {$_.Name -match '(?i)agent.?bridge'}|ForEach-Object {
                [ordered]@{path=[string]$_.FullName;bytes=[long]$_.Length;modified=$_.LastWriteTime.ToString('o')}
            }
        }
    })
    $dll=Join-Path $Root 'desktop\agent-bridge-desktop.dll'
    $installedVersion=if(Test-Path -LiteralPath $dll){[string](Get-Item -LiteralPath $dll).VersionInfo.ProductVersion}else{$null}
    [ordered]@{hostName=[string]$env:COMPUTERNAME;time=(Get-Date).ToString('o');install=$Root;installedVersion=$installedVersion;processes=$processes;updateScopes=$scopes;desktopInstallers=$installers}
}

if(-not $LibraryOnly){Get-BridgeDesktopVersionAudit $InstallRoot|ConvertTo-Json -Depth 6 -Compress}

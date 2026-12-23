[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\scripts\windows-desktop-version-audit.ps1') -LibraryOnly
$root=Join-Path ([IO.Path]::GetTempPath()) ('bridge-json-audit-'+[guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($root)
try {
    $log=Join-Path $root 'update.log'
    @(1..500|ForEach-Object {'桌面已升级至 1.0.161'})|Set-Content -LiteralPath $log -Encoding UTF8
    $lines=@(Read-BridgeAuditLog $log)
    if($lines.Count -ne 16){throw '版本核验日志必须限制为最近16条'}
    foreach($line in $lines){
        if($line.PSObject.Properties.Name -contains 'PSProvider'){throw '版本核验仍包含PowerShell Provider对象'}
    }
    for($n=0;$n -lt 500;$n++){$json=@{logs=$lines}|ConvertTo-Json -Depth 10 -Compress}
    if($json.Length -gt 1024 -or $json -match 'PSDrive|PSProvider|PSPath'){throw '纯文本日志序列化仍存在对象展开'}
    Write-Output '版本核验纯文本序列化500次通过，日志读取有界。'
} finally {Remove-Item -LiteralPath $root -Recurse -Force}

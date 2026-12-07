import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const loginEntries = [
  "Local State", "saman_app_state", "saman_shell_db_storage", "saman_shell_persistent_storage_v1",
  "Default/Network", "Default/Local Storage", "Default/IndexedDB", "Default/Session Storage",
  "Default/WebStorage", "Default/DoubaoStorage", "Default/Preferences", "Default/Secure Preferences",
  "Default/Remote_State", "Default/Remote_State_Aha_Chromium",
];
const ignoredFiles = new Set(["LOCK", "LOG", "LOG.old", "lockfile"]);
const copyOptions = { recursive: true, force: true, filter: (value: string) => !ignoredFiles.has(value.split(/[\\/]/).at(-1) ?? "") };

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function runPowerShell(script: string, timeout: number): Promise<void> {
  await new Promise<void>((resolve, reject) => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout }, (error, _stdout, stderr) => {
    if (error) reject(new Error(`豆包登录数据快照复制失败：${stderr.trim() || error.message}`, { cause: error }));
    else resolve();
  }));
}

async function copySnapshot(source: string, target: string): Promise<void> {
  const snapshotRecord = `${target}.shadow-id`;
  const spec = Buffer.from(JSON.stringify({ source, target, snapshotRecord, entries: loginEntries })).toString("base64");
  // 备份权限不能解除文件共享锁；整套登录数据必须从同一个卷影副本读取。
  const script = `
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
# 避免继承的 PowerShell 7 模块目录遮蔽 Windows PowerShell 自带命令。
Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Utility') -ErrorAction Stop
$spec=([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${spec}'))|ConvertFrom-Json)
$volume=[IO.Path]::GetPathRoot($spec.source)
$shadowId=$null
try {
  $result=Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName Create -Arguments @{Volume=$volume;Context='ClientAccessible'}
  if($result.ReturnValue -ne 0){throw "无法创建登录数据快照，返回码 $($result.ReturnValue)，请确认后台有卷影复制权限"}
  $shadowId=$result.ShadowID
  [IO.File]::WriteAllText($spec.snapshotRecord,$shadowId,[Text.Encoding]::ASCII)
  $shadow=Get-CimInstance Win32_ShadowCopy|Where-Object {$_.ID -eq $result.ShadowID}
  if(-not $shadow){throw '无法读取登录数据快照'}
  $root=$shadow.DeviceObject+'\\'+$spec.source.Substring($volume.Length)
  foreach($entry in $spec.entries){
    $from=Join-Path $root $entry
    if(-not (Test-Path -LiteralPath $from)){continue}
    $to=Join-Path $spec.target $entry
    if(Test-Path -LiteralPath $to){Remove-Item -LiteralPath $to -Recurse -Force}
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to))|Out-Null
    Copy-Item -LiteralPath $from -Destination $to -Recurse -Force
  }
  foreach($entry in @('Local State','Default/Network/Cookies')){
    $from=Join-Path $root $entry
    if(Test-Path -LiteralPath $from){
      $to=Join-Path $spec.target $entry
      if((Get-FileHash -LiteralPath $from -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $to -Algorithm SHA256).Hash){throw '登录数据快照复制校验失败'}
    }
  }
} finally {
  if($shadowId){Get-CimInstance Win32_ShadowCopy|Where-Object {$_.ID -eq $shadowId}|Remove-CimInstance}
}`;
  try { await runPowerShell(script, 120_000); }
  finally {
    if (await exists(snapshotRecord)) {
      const id = (await readFile(snapshotRecord, "utf8")).trim();
      if (!/^\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/i.test(id)) throw new Error(`豆包快照清理记录无效：${snapshotRecord}`);
      // 子进程被超时终止时 finally 不会运行，宿主按本轮 ID 再核查并清理。
      await runPowerShell(`$ErrorActionPreference='Stop';$id='${id}';Get-CimInstance Win32_ShadowCopy|Where-Object {$_.ID -eq $id}|Remove-CimInstance;if(Get-CimInstance Win32_ShadowCopy|Where-Object {$_.ID -eq $id}){throw '豆包登录快照清理失败'}`, 30_000);
      await rm(snapshotRecord);
    }
  }
}

export async function ensureDoubaoLoginState(target: string, source = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Doubao", "User Data")): Promise<void> {
  if (await exists(join(target, "Local State"))) return;
  const staged = `${target}.mab-copy-${randomUUID()}`;
  const backup = `${staged}.previous`;
  const hadTarget = await exists(target);
  const prepare = async () => {
    await rm(staged, { recursive: true, force: true });
    if (hadTarget) await cp(target, staged, { recursive: true });
    else await mkdir(staged, { recursive: true });
  };
  try {
    await prepare();
    try {
      for (const entry of loginEntries) {
        const from = join(source, entry);
        if (!await exists(from)) continue;
        const to = join(staged, entry);
        await rm(to, { recursive: true, force: true });
        await mkdir(dirname(to), { recursive: true });
        await cp(from, to, copyOptions);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || process.platform !== "win32") throw error;
      await prepare();
      await copySnapshot(source, staged);
    }
    for (const entry of ["Local State", "Default/Network/Cookies"]) {
      if (await exists(join(source, entry)) && !await exists(join(staged, entry))) throw new Error(`豆包登录数据复制不完整：${entry}`);
    }
    if (hadTarget) await rename(target, backup);
    try { await rename(staged, target); }
    catch (error) { if (hadTarget) await rename(backup, target); throw error; }
    if (hadTarget) await rm(backup, { recursive: true, force: true });
  } finally { await rm(staged, { recursive: true, force: true }); }
}

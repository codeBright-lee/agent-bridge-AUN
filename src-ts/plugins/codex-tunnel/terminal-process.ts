import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
export interface CodexTerminalProcess { pid: number; start: string; threadId: string; memoryBytes: number; managed?: boolean; parentPid?: number }

function managedDescendants(rows: CodexTerminalProcess[]): CodexTerminalProcess[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  for (const row of rows) {
    const seen = new Set<number>();
    let parent = row;
    while (!parent.managed && parent.parentPid && !seen.has(parent.pid)) {
      seen.add(parent.pid);
      const next = byPid.get(parent.parentPid);
      if (!next || next.threadId !== row.threadId || BigInt(next.start) > BigInt(parent.start)) break;
      parent = next;
    }
    if (parent.managed) row.managed = true;
  }
  return rows;
}

/** 按 Windows 原生引号与反斜杠规则解析，不使用 shell 执行命令行。 */
export function splitWindowsCommandLine(value: string): string[] {
  const args: string[] = [];
  let text = "", quoted = false, started = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (/\s/.test(char) && !quoted) { if (started) args.push(text); text = ""; started = false; continue; }
    started = true;
    if (char === "\\") {
      let count = 1;
      while (value[i + 1] === "\\") { i++; count++; }
      if (value[i + 1] === '"') { text += "\\".repeat(Math.floor(count / 2)); i++; if (count % 2) text += '"'; else quoted = !quoted; }
      else text += "\\".repeat(count);
    } else if (char === '"') quoted = !quoted;
    else text += char;
  }
  if (started) args.push(text);
  return args;
}

export function codexTerminalThread(args: string[], socketPath: string): string | undefined {
  const name = (value = "") => value.split(/[\\/]/).at(-1)?.toLowerCase();
  const program = name(args[0]);
  if (program === "powershell.exe") {
    const encoded = args.findIndex(arg => arg.toLowerCase() === "-encodedcommand");
    if (encoded < 1 || !args[encoded + 1]) return;
    const script = Buffer.from(args[encoded + 1], "base64").toString("utf16le");
    const match = /'resume' '([a-zA-Z0-9-]+)'(?:;exit \$LASTEXITCODE)?$/.exec(script);
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    return match && script.startsWith("$ErrorActionPreference='Stop';$Host.UI.RawUI.WindowTitle=")
      && script.includes(`$Host.UI.RawUI.WindowTitle=${quote(`Codex ${match[1]}`)};`)
      && script.includes(`'--remote' ${quote(`unix://${socketPath}`)} 'resume'`) ? match[1] : undefined;
  }
  let command = args.slice(1);
  if (program === "node" || program === "node.exe") {
    if (name(args[1]) === "terminal-entry.js") command = args.slice(4);
    else if (name(args[1]) === "codex.js") command = args.slice(2);
    else return;
  } else if (program !== "codex" && program !== "codex.exe") return;
  // 只接受明确恢复线程的终端，不把 exec、app-server 或 --last 当作可关闭窗口。
  let remote: string | undefined, index = 0;
  while (index < command.length) {
    const option = command[index++];
    if (option === "--remote") remote = command[index++];
    else if (option.startsWith("--remote=")) remote = option.slice(9);
    else if (["-c", "--config", "-C", "--cd", "-a", "--ask-for-approval", "-s", "--sandbox"].includes(option)) index++;
    else if (option === "resume") {
      const thread = command[index++];
      return remote === `unix://${socketPath}` && thread && !thread.startsWith("-") && index === command.length ? thread : undefined;
    } else return;
  }
}

async function linuxProcess(pid: number, socketPath: string): Promise<CodexTerminalProcess | undefined> {
  try {
    const root = `/proc/${pid}`;
    if ((await stat(root)).uid !== process.getuid!()) return;
    const args = (await readFile(`${root}/cmdline`, "utf8")).split("\0").filter(Boolean);
    const threadId = codexTerminalThread(args, socketPath);
    if (!threadId) return;
    const raw = await readFile(`${root}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" "), start = fields[19];
    const memory = /VmRSS:\s+(\d+) kB/.exec(await readFile(`${root}/status`, "utf8"));
    return { pid, start, threadId, parentPid: Number(fields[1]), memoryBytes: Number(memory?.[1] ?? 0) * 1024,
      ...(args[1]?.endsWith("/terminal-entry.js") ? { managed: true } : {}) };
  } catch (error) { if (["ENOENT", "ESRCH", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return; throw error; }
}

export async function codexTerminalProcesses(socketPath: string): Promise<CodexTerminalProcess[]> {
  if (process.platform === "linux") {
    const result: CodexTerminalProcess[] = [];
    for (const entry of await readdir("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const item = await linuxProcess(Number(entry), socketPath);
      if (item) result.push(item);
    }
    return managedDescendants(result);
  }
  if (process.platform !== "win32") throw new Error("CODEX_TERMINAL_STATUS_UNSUPPORTED：当前系统不支持终端进程检测");
  // 沿用 socket 连接的本地令牌核验，避免逐个 CIM 归属查询随终端数量线性拖慢。
  const script = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class MabCodexTerminalOwner {
 [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
 [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 public static string Sid(int pid) {
  IntPtr process=OpenProcess(0x1000,false,pid), token=IntPtr.Zero;
  if(process==IntPtr.Zero)throw new Win32Exception();
  try {
   if(!OpenProcessToken(process,8,out token))throw new Win32Exception();
   using(var identity=new WindowsIdentity(token))return identity.User.Value;
  } finally { if(token!=IntPtr.Zero)CloseHandle(token);CloseHandle(process); }
 }
}
'@
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$all=@(Get-CimInstance Win32_Process -Filter "Name='codex.exe' OR Name='node.exe' OR Name='powershell.exe' OR Name='cmd.exe'")
$byPid=@{};foreach($item in $all){$byPid[[int]$item.ProcessId]=$item}
$rows=@($all|ForEach-Object{
 try {
  $command=$_.CommandLine
  if($_.Name -eq 'powershell.exe' -and $command -match '(?i)-EncodedCommand\s+"?([A-Za-z0-9+/=]+)"?(?:\s|$)'){
   $command=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1]))
  }
  if($command -notlike '*--remote*resume*'){return}
  if([MabCodexTerminalOwner]::Sid($_.ProcessId) -eq $sid){
   $p=Get-Process -Id $_.ProcessId -ErrorAction Stop
   $parentId=$_.ParentProcessId;$parent=$byPid[[int]$parentId];$seen=@{}
   while($parent -and $parent.Name -eq 'cmd.exe' -and -not $seen.ContainsKey([int]$parent.ProcessId)) {
    $seen[[int]$parent.ProcessId]=$true
    if($parent.CreationDate -gt $_.CreationDate -or [MabCodexTerminalOwner]::Sid($parent.ProcessId) -ne $sid){return}
    $parentId=$parent.ParentProcessId;$parent=$byPid[[int]$parentId]
   }
   @{pid=$p.Id;parentPid=$parentId;start=$p.StartTime.ToFileTimeUtc().ToString();command=$_.CommandLine;memoryBytes=$p.WorkingSet64}
  }
 } catch {}
})
ConvertTo-Json -Compress -InputObject $rows
`;
  const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
  const rows = JSON.parse(stdout.replace(/^\uFEFF/, ""));
  if (!Array.isArray(rows)) throw new Error("CODEX_TERMINAL_STATUS_INVALID：Windows 进程检测结果无效");
  return managedDescendants(rows.flatMap(row => {
    const threadId = typeof row.command === "string" ? codexTerminalThread(splitWindowsCommandLine(row.command), socketPath) : undefined;
    return threadId && Number.isSafeInteger(row.pid) && row.pid > 0 && /^\d+$/.test(row.start) && Number.isSafeInteger(row.memoryBytes) && row.memoryBytes >= 0
      ? [{ pid: row.pid, start: row.start, memoryBytes: row.memoryBytes, threadId, parentPid: row.parentPid,
        ...(splitWindowsCommandLine(row.command)[0]?.split(/[\\/]/).at(-1)?.toLowerCase() === "powershell.exe"
          || splitWindowsCommandLine(row.command)[1]?.replace(/\\/g, "/").endsWith("/terminal-entry.js") ? { managed: true } : {}) }] : [];
  }));
}

export async function closeCodexTerminals(socketPath: string, threadId: string, signal?: AbortSignal, managedOnly = false): Promise<number> {
  signal?.throwIfAborted();
  const matches = (item: CodexTerminalProcess) => item.threadId === threadId && (!managedOnly || item.managed === true);
  // 先退出子进程，再退出宿主；宿主消失后不能再把孤儿进程推断为受管终端。
  const targets = (await codexTerminalProcesses(socketPath)).filter(matches);
  if (managedOnly) {
    const parents = new Map(targets.map(row => [row.pid, row.parentPid]));
    const depth = (row: CodexTerminalProcess) => {
      const seen = new Set<number>();
      for (let pid: number | undefined = row.pid; pid && parents.has(pid) && !seen.has(pid); pid = parents.get(pid)) seen.add(pid);
      return seen.size;
    };
    targets.sort((a, b) => depth(b) - depth(a));
  }
  for (const item of targets) {
    const current = (await codexTerminalProcesses(socketPath)).find(row => row.pid === item.pid);
    if (!current) continue;
    if (current.start !== item.start || !matches(current)) throw new Error("CODEX_TERMINAL_CHANGED：终端进程身份已变化，拒绝关闭");
    signal?.throwIfAborted();
    if (process.platform === "linux") { try { process.kill(item.pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } }
    else {
      // Stop-Process 返回异常退出码，Windows Terminal 默认会因此保留已退出的页签。
      const script = `$ErrorActionPreference='Stop';Add-Type 'using System;using System.Runtime.InteropServices;public static class MabCodexTerminalExit{[DllImport("kernel32.dll",SetLastError=true)]public static extern bool TerminateProcess(IntPtr handle,uint code);}';$p=Get-Process -Id ${item.pid} -ErrorAction SilentlyContinue;if(-not $p){exit 0};$handle=$p.Handle;if($p.StartTime.ToFileTimeUtc().ToString() -ne '${item.start}'){throw 'CODEX_TERMINAL_CHANGED'};if(-not [MabCodexTerminalExit]::TerminateProcess($handle,0) -and -not $p.HasExited){throw 'CODEX_TERMINAL_EXIT_FAILED'}`;
      await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 5000 });
    }
  }
  const deadline = Date.now() + 5000;
  while ((await codexTerminalProcesses(socketPath)).some(matches)) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("CODEX_TERMINAL_EXIT_TIMEOUT：对应终端尚未退出，未强杀其它进程");
    await delay(100);
  }
  return targets.length;
}

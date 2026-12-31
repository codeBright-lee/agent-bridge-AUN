import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { readdir } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export type ManagedDesktopProcess = Pick<ChildProcess, "pid" | "unref" | "exitCode" | "signalCode">;
type WindowsDiscoveryRunner = (file: string, args: string[], options?: { timeout?: number; windowsHide?: boolean; signal?: AbortSignal }) => Promise<{ stdout: string }>;

function interactiveDesktopTools(): { install: string; node: string; host: string; common: string; process: string } | undefined {
  const configured = process.env.AGENT_BRIDGE_INSTALL_ROOT?.trim();
  const candidates = [
    resolve(__dirname, "../..", "agent-bridge-install"),
    resolve(__dirname, "../..", "skills", "agent-bridge-install", "scripts"),
    ...(process.argv[1] ? [resolve(dirname(process.argv[1]), "..", "agent-bridge-install"), resolve(dirname(process.argv[1]), "..", "skills", "agent-bridge-install", "scripts")] : []),
    ...(configured ? [resolve(configured)] : []),
    resolve(dirname(process.execPath), ".."),
  ];
  for (const tools of [...new Set(candidates)]) {
    const common = join(tools, "node", "common.js"), processScript = join(tools, "node", "desktop-process.js"), host = join(tools, "windows-host.exe");
    if (existsSync(common) && existsSync(processScript) && existsSync(host)) {
      const install = configured ? resolve(configured) : existsSync(join(tools, "runtime", "node.exe")) ? tools : resolve(tools, "..");
      const node = join(install, "runtime", "node.exe");
      return { install, node: existsSync(node) ? node : process.execPath, host, common, process: processScript };
    }
  }
  return undefined;
}

export function assertWindowsDesktopInteractiveAvailable(): void {
  if (!interactiveDesktopTools()) throw new Error("Windows 桌面交互启动组件不存在；已保留原客户端进程。");
}

/** 复用安装器的 InteractiveToken 任务启动器，避免服务会话直接拉起桌面 GUI。 */
export async function launchWindowsDesktopInteractive(executable: string, args: string[], env: NodeJS.ProcessEnv = {}, unsetEnv: string[] = [], signal?: AbortSignal): Promise<ManagedDesktopProcess> {
  const tools = interactiveDesktopTools();
  if (!tools) throw new Error("Windows 桌面交互启动组件不存在；未从后台会话直接启动客户端。");
  const { paths } = require(tools.common) as { paths(install: string, env: NodeJS.ProcessEnv): { state: string; node: string; host: string; [key: string]: unknown } };
  const { launchDesktopProcess } = require(tools.process) as { launchDesktopProcess(context: unknown, spec: unknown, io?: { signal?: AbortSignal }): Promise<{ pid: number; exitPath: string }> };
  const context = { ...paths(tools.install, process.env), node: tools.node, host: tools.host }, id = randomUUID(), directory = join(context.state, "desktop-processes");
  const result = await launchDesktopProcess(context, { id, directory, executable, args, cwd: dirname(executable), env, unsetEnv, logPath: join(directory, `${id}.stderr.log`) }, { signal });
  if (!Number.isSafeInteger(result.pid) || result.pid < 1 || typeof result.exitPath !== "string") throw new Error("Windows 桌面交互启动未返回有效进程回执。");
  const exit = () => { try { return JSON.parse(readFileSync(result.exitPath, "utf8")) as { code?: number | null; signal?: string | null }; } catch { return undefined; } };
  return {
    pid: result.pid,
    get exitCode() { return exit()?.code ?? null; },
    get signalCode() { return (exit()?.signal as NodeJS.Signals | null | undefined) ?? null; },
    unref() {},
  };
}

/** 原生服务自行管理长期进程；这里只等待启动命令，不接管或终止服务。 */
export async function runDesktopCommand(executable: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (process.platform !== "win32") {
    await execFileAsync(executable, args, { env: { ...process.env, ...env }, timeout: 30_000, signal });
    return;
  }
  const child = await launchWindowsDesktopInteractive(executable, args, env, [], signal);
  await waitFor(async () => {
    if (child.exitCode === null && child.signalCode === null) throw new Error("原生服务启动命令尚未完成");
  }, 30_000, 100, signal);
  if (child.exitCode !== 0 || child.signalCode) throw new Error(`原生服务启动命令失败（${child.exitCode ?? child.signalCode}），请检查桌面进程日志`);
}

const versionDirectory = /^(?:app[-_ ]?)?v?\d+(?:[.-]\d+)+$/i;

export function desktopLaunchEnvironment(env: NodeJS.ProcessEnv = process.env, readText: (path: string) => string = path => readFileSync(path, "utf8")): NodeJS.ProcessEnv {
  if (process.platform !== "linux") return env;
  const display = env.DISPLAY?.match(/:(\d+)(?:\.\d+)?$/)?.[1];
  try {
    const busDirectory = join(env.HOME ?? "", ".config", "ibus", "bus");
    const files = readdirSync(busDirectory).filter(file => /-unix-\d+$/.test(file));
    files.sort((a, b) => Number(b.endsWith(`-unix-${display}`)) - Number(a.endsWith(`-unix-${display}`)));
    for (const file of files) {
      try {
        const bus = Object.fromEntries(readText(join(busDirectory, file)).split(/\r?\n/).filter(line => line.includes("=")).map(line => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }));
        if (!/^\d+$/.test(bus.IBUS_DAEMON_PID ?? "") || !bus.IBUS_ADDRESS) continue;
        const daemonEnv = Object.fromEntries(readText(`/proc/${bus.IBUS_DAEMON_PID}/environ`).split("\0").filter(line => line.includes("=")).map(line => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }));
        if (!daemonEnv.DBUS_SESSION_BUS_ADDRESS || !daemonEnv.DISPLAY) continue;
        return { ...env, DISPLAY: daemonEnv.DISPLAY, DBUS_SESSION_BUS_ADDRESS: daemonEnv.DBUS_SESSION_BUS_ADDRESS, IBUS_ADDRESS: bus.IBUS_ADDRESS, GTK_IM_MODULE: "ibus", QT_IM_MODULE: "ibus", XMODIFIERS: "@im=ibus" };
      } catch { continue; }
    }
  } catch { return env; }
  return env;
}

/** 先从 Windows 注册信息和开始菜单解析，失败时再查常见安装目录。 */
export async function findWindowsExecutable(fileName: string, configured?: string, run: WindowsDiscoveryRunner = execFileAsync as WindowsDiscoveryRunner): Promise<string | undefined> {
  if (configured?.trim()) {
    const configuredPath = resolve(configured);
    if (fileName.toLowerCase() === "doubao.exe") {
      let root = dirname(configuredPath);
      while (/^(?:app|launcher|doubao_update)$/i.test(basename(root)) || versionDirectory.test(basename(root))) root = dirname(root);
      const latest = await findExecutableInTree(root, fileName, /^/, 3);
      if (latest) return latest;
    }
    // 千问升级会保留或删除旧版本目录，从同一安装位置重新定位新版。
    if (fileName.toLowerCase() === "qwenworkcn.exe" && /^v?\d+(?:[.-]\d+)+$/i.test(basename(dirname(configuredPath)))) {
      const latest = await findExecutableInTree(dirname(dirname(configuredPath)), fileName, /^/, 1);
      if (latest) return latest;
    }
    if (existsSync(configuredPath)) return configuredPath;
  }
  if (process.platform !== "win32") return undefined;
  const fileNames = fileName.toLowerCase() === "deepseek harness.exe" ? ["DSH NEXT.exe", fileName] : [fileName];
  for (const name of fileNames) {
    const registered = await findRegisteredWindowsExecutable(name, run);
    if (registered) return registered;
  }
  const pattern = /doubao|豆包|qwen|qwwork|千问|deepseek|harness|dsh|zcode/i;
  const roots = [...new Set([
    process.env.DSH_INSTALL_DIR,
    "D:\\Programs\\DeepSeek Harness",
    "D:\\DSH",
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"),
    process.env.LOCALAPPDATA,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    ...Array.from({ length: 24 }, (_, index) => `${String.fromCharCode(67 + index)}:\\`),
  ].filter((value): value is string => typeof value === "string" && existsSync(value)))];
  for (const root of roots) {
    for (const name of fileNames) {
      const found = await findExecutableInTree(root, name, pattern, 6);
      if (found) return found;
    }
  }
  return undefined;
}

export async function isWindowsExecutableRunning(executable: string, platform = process.platform, run: WindowsDiscoveryRunner = execFileAsync as WindowsDiscoveryRunner): Promise<boolean> {
  if (platform !== "win32") return false;
  const target = resolve(executable).replace(/'/g, "''");
  // 启动器或客户端升级后，仍需识别同一安装目录中的旧版本窗口。
  const script = `$ErrorActionPreference='Stop'
$target='${target}'
$name=[IO.Path]::GetFileName($target)
$versions=if($name -match '^WorkBuddy(?:AI)?\\.exe$'){[IO.Path]::Combine([IO.Path]::GetDirectoryName($target),'versions')+'\\'}else{$null}
$qwenRoot=if([IO.Path]::GetFileName($target) -ieq 'QwenWorkCN.exe' -and [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($target)) -match '^\\d+\\.\\d+\\.\\d+(?:[-.][A-Za-z0-9]+)*$'){[IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($target))}else{$null}
$running=Get-CimInstance Win32_Process | Where-Object {
  $_.ExecutablePath -ieq $target -or
  (-not $_.ExecutablePath -and ($_.Name -ieq $name -or ($versions -and $_.Name -ieq 'WorkBuddy-app.exe'))) -or
  ($versions -and $_.Name -ieq 'WorkBuddy-app.exe' -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($versions,[StringComparison]::OrdinalIgnoreCase)) -or
  ($qwenRoot -and $_.Name -ieq 'QwenWorkCN.exe' -and $_.ExecutablePath -and [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($_.ExecutablePath)) -ieq $qwenRoot -and [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($_.ExecutablePath)) -match '^\\d+\\.\\d+\\.\\d+(?:[-.][A-Za-z0-9]+)*$')
} | Select-Object -First 1
if($running){'true'}else{'false'}`;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true });
  const result = stdout.trim().toLowerCase();
  if (result !== "true" && result !== "false") throw new Error("无法确认桌面进程状态，已跳过自动启动");
  return result === "true";
}

export async function windowsDesktopEndpointIdentity(executable: string, port: number, signal: AbortSignal, run: WindowsDiscoveryRunner = execFileAsync as WindowsDiscoveryRunner): Promise<string> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("桌面调试端口无效");
  const target = resolve(executable).replace(/'/g, "''");
  const script = `$ErrorActionPreference='Stop'
$target='${target}'
$versions=if([IO.Path]::GetFileName($target) -match '^WorkBuddy(?:AI)?\\.exe$'){[IO.Path]::Combine([IO.Path]::GetDirectoryName($target),'versions')+'\\'}else{$null}
$qwenRoot=if([IO.Path]::GetFileName($target) -ieq 'QwenWorkCN.exe' -and [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($target)) -match '^\\d+\\.\\d+\\.\\d+(?:[-.][A-Za-z0-9]+)*$'){[IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($target))}else{$null}
function MatchesDesktop($item) {
  $item.ExecutablePath -ieq $target -or ($versions -and $item.Name -ieq 'WorkBuddy-app.exe' -and $item.ExecutablePath -and $item.ExecutablePath.StartsWith($versions,[StringComparison]::OrdinalIgnoreCase)) -or ($qwenRoot -and $item.Name -ieq 'QwenWorkCN.exe' -and $item.ExecutablePath -and [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($item.ExecutablePath)) -ieq $qwenRoot -and [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($item.ExecutablePath)) -match '^\\d+\\.\\d+\\.\\d+(?:[-.][A-Za-z0-9]+)*$')
}
$owners=@(Get-NetTCPConnection -State Listen -LocalPort ${port} | Select-Object -ExpandProperty OwningProcess -Unique)
if($owners.Count -ne 1 -or $owners[0] -eq 0){throw 'CDP 端口进程不唯一'}
$current=Get-CimInstance Win32_Process -Filter "ProcessId=$($owners[0])"
if(-not $current -or -not (MatchesDesktop $current)){throw 'CDP 端口不属于配置的桌面程序'}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
while($current){
  $owner=Invoke-CimMethod -InputObject $current -MethodName GetOwnerSid
  if($owner.ReturnValue -ne 0 -or $owner.Sid -ne $sid -or -not $current.CreationDate){throw 'CDP 进程归属无法确认'}
  $parent=Get-CimInstance Win32_Process -Filter "ProcessId=$($current.ParentProcessId)"
  if(-not $parent -or -not (MatchesDesktop $parent) -or $parent.CreationDate -ge $current.CreationDate){break}
  $current=$parent
}
"$($current.ProcessId):$($current.CreationDate.Ticks)"`;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true, signal });
  const identity = stdout.trim();
  if (!/^\d+:\d+$/.test(identity)) throw new Error("CDP 进程归属无法确认");
  return identity;
}

/** 读取安装文件的完整客户端版本，不启动程序，也不把路径写入公开布局。 */
export async function readWindowsExecutableVersion(executable: string, platform = process.platform, run: WindowsDiscoveryRunner = execFileAsync as WindowsDiscoveryRunner): Promise<string | undefined> {
  if (platform !== "win32") return undefined;
  // DSH 的产品版本是四段 Windows 数字，文件版本才保留 rc、next 渠道。
  const field = /^(?:DSH NEXT|DeepSeek Harness)\.exe$/i.test(basename(executable)) ? "FileVersion" : "ProductVersion";
  const script = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$item=Get-Item -LiteralPath '${resolve(executable).replace(/'/g, "''")}';[Console]::WriteLine($item.VersionInfo.${field})`;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true });
  const version = stdout.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(version) ? version : undefined;
}

async function findRegisteredWindowsExecutable(fileName: string, run: WindowsDiscoveryRunner): Promise<string | undefined> {
  const target = fileName.replace(/'/g, "''");
  const script = `$ErrorActionPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$target='${target}'
function Emit-Path($value){if(-not $value){return};$value=[Environment]::ExpandEnvironmentVariables(([string]$value).Trim());if($value.StartsWith('"')){$end=$value.IndexOf('"',1);if($end -gt 1){$value=$value.Substring(1,$end-1)}}elseif($value -match '^(\S+?\.exe)(?:\s|$)'){$value=$Matches[1]};if($value -match '(?i)\.exe$'){[Console]::WriteLine($value)}}
$keys=@("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$target","HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$target","HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$target","HKCU:\\Software\\Classes\\Applications\\$target\\shell\\open\\command","HKLM:\\Software\\Classes\\Applications\\$target\\shell\\open\\command")
foreach($key in $keys){$item=Get-Item $key -ErrorAction SilentlyContinue;if($item){Emit-Path $item.GetValue('')}}
$dirs=@();if($env:APPDATA){$dirs+=[IO.Path]::Combine($env:APPDATA,'Microsoft\\Windows\\Start Menu\\Programs')};if($env:ProgramData){$dirs+=[IO.Path]::Combine($env:ProgramData,'Microsoft\\Windows\\Start Menu\\Programs')};$shell=New-Object -ComObject WScript.Shell
foreach($dir in $dirs){Get-ChildItem $dir -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue|ForEach-Object{$link=$shell.CreateShortcut($_.FullName);if($link.TargetPath -and [IO.Path]::GetFileName($link.TargetPath) -ieq $target){Emit-Path $link.TargetPath}}}`;
  try {
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true });
    for (const candidate of stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      const found = await resolveRegisteredCandidate(fileName, candidate);
      if (found) return found;
    }
  } catch { /* 注册表或开始菜单不可读时继续使用目录兜底 */ }
  return undefined;
}

async function resolveRegisteredCandidate(fileName: string, candidate: string): Promise<string | undefined> {
  const candidatePath = resolve(candidate.replace(/^"|"$/g, ""));
  if (fileName.toLowerCase() === "doubao.exe" && basename(dirname(candidatePath)).toLowerCase() === "application") {
    const client = join(dirname(candidatePath), "app", fileName);
    if (existsSync(client)) return client;
  }
  if (existsSync(candidatePath) && basename(candidatePath).toLowerCase() === fileName.toLowerCase()) return candidatePath;
  return findExecutableInTree(dirname(candidatePath), fileName, /^/, 3);
}

export async function findExecutableInTree(directory: string, fileName: string, pattern: RegExp, depth: number): Promise<string | undefined> {
  return search(directory, fileName, pattern, depth, pattern.test(directory));
}

export function findChromeExecutable(): string | undefined {
  return ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/opt/google/chrome/chrome"].find(existsSync);
}

async function search(directory: string, fileName: string, pattern: RegExp, depth: number, insideProduct: boolean): Promise<string | undefined> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    // 豆包更新临时目录可能尚未安装完整，优先使用版本目录或 app 中的客户端。
    if (insideProduct && depth > 0 && fileName.toLowerCase() === "doubao.exe") {
      const versions = entries.filter(entry => entry.isDirectory() && (versionDirectory.test(entry.name) || /^(?:app|doubao_update)$/i.test(entry.name)));
      versions.sort((left, right) => {
        const rank = (name: string) => /^doubao_update$/i.test(name) ? 0 : /^app$/i.test(name) ? 1 : 2;
        return rank(right.name) - rank(left.name) || right.name.replace(/^\D+/, "").localeCompare(left.name.replace(/^\D+/, ""), "en", { numeric: true });
      });
      for (const entry of versions) {
        const found = await search(join(directory, entry.name), fileName, pattern, depth - 1, true);
        if (found) return found;
      }
    }
    for (const entry of entries) if (entry.isFile() && insideProduct && entry.name.toLowerCase() === fileName.toLowerCase() && !(fileName.toLowerCase() === "doubao.exe" && /^(?:launcher|doubao)$/i.test(basename(directory)))) return join(directory, entry.name);
    if (depth <= 0) return undefined;
    // 按数字比较版本目录，避免 1.2.5 排在 1.2.10 之前。
    entries.sort((left, right) => right.name.localeCompare(left.name, "en", { numeric: true }));
    for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith(".") && (insideProduct || pattern.test(entry.name) || /^(?:Program Files(?: \(x86\))?|Programs)$/i.test(entry.name))) {
      const found = await search(join(directory, entry.name), fileName, pattern, depth - 1, insideProduct || pattern.test(entry.name));
      if (found) return found;
    }
  } catch { /* 无权限或目录在扫描期间消失时继续查找 */ }
  return undefined;
}

export async function launchAndWait<T>(executable: string, args: string[], connect: () => Promise<T>, timeoutMs: number, launch: (file: string, args: string[]) => Pick<ChildProcess, "unref"> = (file, argv) => spawn(file, argv, { env: desktopLaunchEnvironment(), detached: true, stdio: "ignore", windowsHide: false })): Promise<T> {
  const child = launch(executable, args);
  child.unref();
  return waitFor(connect, timeoutMs, 250);
}

export async function launchManagedAndWait<T>(executable: string, args: string[], connect: () => Promise<T>, timeoutMs: number, onProcess: (child: ManagedDesktopProcess | undefined) => void, launch: (file: string, args: string[], signal?: AbortSignal) => ManagedDesktopProcess | Promise<ManagedDesktopProcess> = (file, argv) => spawn(file, argv, { env: desktopLaunchEnvironment(), detached: true, stdio: "ignore", windowsHide: false }), signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const launched = launch(executable, args, signal);
  const isAsync = typeof (launched as PromiseLike<ManagedDesktopProcess>)?.then === "function";
  // 同步 ChildProcess 必须当场订阅事件；异步启动器返回的已经是启动回执。
  const child = isAsync ? await launched : launched as ManagedDesktopProcess;
  // 先等待 spawn，避免异步 error 终止 daemon 或在启动失败后继续轮询。
  const events = child as ChildProcess;
  const started = !isAsync && typeof events.once === "function" ? new Promise<void>((resolve, reject) => {
    events.once("error", reject);
    events.once("spawn", resolve);
  }) : Promise.resolve();
  child.unref();
  onProcess(child);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal?.aborted) reject(signal.reason);
    else if (signal) { onAbort = () => reject(signal.reason); signal.addEventListener("abort", onAbort, { once: true }); }
  });
  try {
    await (signal ? Promise.race([started, aborted]) : started);
    return await waitFor(connect, timeoutMs, 250, signal);
  }
  catch (error) {
    try { await terminateOwnedProcess(child); }
    catch (cleanupError) { throw new Error(`桌面启动取消后清理托管进程失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`, { cause: cleanupError }); }
    onProcess(undefined);
    throw error;
  } finally { if (signal && onAbort) signal.removeEventListener("abort", onAbort); }
}

export async function selectDesktopPort(preferred: number, forceNew = false): Promise<number> {
  const available = (port: number) => new Promise<boolean>(resolve => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(error => resolve(!error)));
  });
  if (!forceNew && await available(preferred)) return preferred;
  for (let attempt = 0; attempt < 8; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(error => error ? reject(error) : address && typeof address !== "string" ? resolve(address.port) : reject(new Error("无法分配桌面 CDP 端口")));
      });
    });
    if (!forceNew || port !== preferred) return port;
  }
  throw new Error(`无法为桌面分配不同于 ${preferred} 的 CDP 端口`);
}

/** 启动桥接桌面前清理同一安装路径的旧实例，再选择可用 CDP 端口。 */
export async function prepareDesktopPort(executable: string, preferred: number, platform = process.platform, terminate: (path: string) => Promise<number[]> = terminateWindowsDesktop, forceNew = false): Promise<number> {
  if (platform === "win32") await terminate(executable);
  return selectDesktopPort(preferred, forceNew);
}

export function errorHasCode(error: unknown, code: string): boolean {
  const seen = new Set<object>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === code) return true;
    current = candidate.cause;
  }
  return false;
}

/** 清理同一用户、同一安装路径的主进程；已有有效 CDP 时保留普通实例。 */
export async function terminateWindowsDesktop(executable: string, keepPort?: number, platform = process.platform, run: WindowsDiscoveryRunner = execFileAsync as WindowsDiscoveryRunner, expectedIdentity?: string): Promise<number[]> {
  if (platform !== "win32") return [];
  if (keepPort !== undefined && (!Number.isInteger(keepPort) || keepPort < 1 || keepPort > 65535)) throw new Error("要保留的桌面 CDP 端口无效");
  if (expectedIdentity !== undefined && !/^\d+:\d+$/.test(expectedIdentity)) throw new Error("待重启的桌面进程身份无效");
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$target = '${resolve(executable).replace(/'/g, "''")}'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$all = @(Get-CimInstance Win32_Process)
$isDoubao = [IO.Path]::GetFileName($target) -ieq 'Doubao.exe'
$isCodex = [IO.Path]::GetFileName($target) -match '^(?:codex|chatgpt)(?:-desktop)?\\.exe$'
$isWorkbuddy = [IO.Path]::GetFileName($target) -match '^WorkBuddy(?:AI|-app)?\\.exe$'
$versions = if ([IO.Path]::GetFileName($target) -match '^WorkBuddy(?:AI)?\\.exe$') { [IO.Path]::Combine([IO.Path]::GetDirectoryName($target), 'versions') + [char]92 } else { $null }
$qwenRoot = if ([IO.Path]::GetFileName($target) -ieq 'QwenWorkCN.exe' -and [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($target)) -match '^\\d+\\.\\d+\\.\\d+(?:[-.][A-Za-z0-9]+)*$') { [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($target)) } else { $null }
$candidates = @($all | Where-Object {
  $command = [string]$_.CommandLine
  $matchesTarget = $_.ExecutablePath -ieq $target -or ($versions -and $_.Name -ieq 'WorkBuddy-app.exe' -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($versions, [StringComparison]::OrdinalIgnoreCase)) -or ($qwenRoot -and $_.Name -ieq 'QwenWorkCN.exe' -and $_.ExecutablePath -and [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($_.ExecutablePath)) -ieq $qwenRoot -and [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($_.ExecutablePath)) -match '^\\d+\\.\\d+\\.\\d+(?:[-.][A-Za-z0-9]+)*$')
  $mainCommand = $command.Trim().Trim('"') -ieq $_.ExecutablePath -or $command.TrimStart().StartsWith('"' + $_.ExecutablePath + '" ', [StringComparison]::OrdinalIgnoreCase) -or $command.TrimStart().StartsWith($_.ExecutablePath + ' ', [StringComparison]::OrdinalIgnoreCase)
  $hasCdpArguments = $command -match '(?i)--remote-debugging-(port|address)'
  $codexDesktopCommand = -not $isCodex -or ($mainCommand -and $command -notmatch '(?i)(?:^|[ "])(?:app-server|exec|resume|mcp-server|--headless)(?:$|[ "])')
  $matchesTarget -and $command -and
    ($isDoubao -or ($isWorkbuddy -and $command -match '(?i)workbuddy://') -or $hasCdpArguments -or $mainCommand) -and
    $codexDesktopCommand -and
    $command -notmatch '(?i)--type(?:=| )|browser-extension-relay-worker'
})
$processes = @(); $foreign = @()
foreach ($item in $candidates) {
  try {
    $owner = Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid -ErrorAction Stop
    if ($owner.ReturnValue -ne 0 -or -not $owner.Sid) { throw "GetOwnerSid 返回码=$($owner.ReturnValue)" }
  } catch { throw "无法读取桌面进程用户：PID=$($item.ProcessId)；当前用户 SID=$sid；系统错误=$($_.Exception.Message)" }
  if ($owner.Sid -eq $sid) { $processes += $item } else { $foreign += [pscustomobject]@{ ProcessId = $item.ProcessId; Sid = $owner.Sid } }
}
if ($foreign.Count) { $details = ($foreign | ForEach-Object { "PID=$($_.ProcessId),SID=$($_.Sid)" }) -join ';'; throw "桌面进程属于其它 Windows 用户，未跨用户终止：$details；当前用户 SID=$sid" }
$ids = @($processes.ProcessId)
$roots = @($processes | Where-Object { $ids -notcontains $_.ParentProcessId })
${expectedIdentity === undefined ? "" : `
if ($roots.Count -ne 1 -or "$($roots[0].ProcessId):$($roots[0].CreationDate.Ticks)" -ne '${expectedIdentity}') { throw '桌面主进程不是已核验的单一实例，已保留现有进程' }
`}
${keepPort === undefined ? "" : `
# 保留有效 CDP 所属进程树，只结束同安装路径的其它重复实例。
try { $owners = @(Get-NetTCPConnection -State Listen -LocalPort ${keepPort} | Select-Object -ExpandProperty OwningProcess -Unique) }
catch { Write-Output '[]'; return }
# 端口查询可能被系统网络组件隐藏，不能因此中断有效连接或猜测要结束的进程。
if ($owners.Count -ne 1 -or $owners[0] -eq 0) { Write-Output '[]'; return }
$byId = @{}; foreach ($item in $all) { $byId[[int]$item.ProcessId] = $item }
$current = $byId[[int]$owners[0]]
$keepRoot = $null
$visited = @{}
while ($current -and -not $visited.ContainsKey([int]$current.ProcessId)) {
  $visited[[int]$current.ProcessId] = $true
  if ($roots.ProcessId -contains $current.ProcessId) { $keepRoot = $current; break }
  $parent = $byId[[int]$current.ParentProcessId]
  if ($parent -and $parent.CreationDate -gt $current.CreationDate) { break }
  $current = $parent
}
if (-not $keepRoot) { Write-Output '[]'; return }
# 保留有效 CDP 所属实例，并清理所有桌面插件的 Remote 重复实例。
$roots = @($roots | Where-Object { $_.ProcessId -ne $keepRoot.ProcessId -and ([string]$_.CommandLine) -match '(?i)--remote-debugging-(port|address)' })
`}
$terminated = @()
foreach ($item in $roots) {
  $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($item.ProcessId)"
  if (-not $current -or $current.CreationDate -ne $item.CreationDate) { continue }
  $previousPreference = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $output = & taskkill.exe /PID $item.ProcessId /T /F 2>&1
    $exitCode = $LASTEXITCODE
  } finally { $ErrorActionPreference = $previousPreference }
  $remaining = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
  if ($remaining -and -not $remaining.WaitForExit(10000)) {
    if ($exitCode -ne 0) { throw "taskkill 结束桌面进程失败：PID=$($item.ProcessId)；用户 SID=$sid；退出码=$exitCode；系统错误=$($output -join ' ')" }
    throw "等待桌面进程退出超时：PID=$($item.ProcessId)；用户 SID=$sid；请核对进程权限。"
  }
  $terminated += [int]$item.ProcessId
}
ConvertTo-Json -Compress -InputObject @($terminated)
`;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 30_000, windowsHide: true });
  return JSON.parse(stdout.trim()) as number[];
}

export async function terminateOwnedProcess(child?: ManagedDesktopProcess, platform = process.platform, run: (file: string, args: string[]) => Promise<unknown> = async (file, args) => execFileAsync(file, args, { timeout: 10_000, windowsHide: true })): Promise<void> {
  const pid = child?.pid;
  if (!Number.isSafeInteger(pid) || !pid || child?.exitCode !== null && child?.exitCode !== undefined || child?.signalCode) return;
  if (platform === "win32") {
    try { await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]); }
    catch (error) { if (child.exitCode === null && !child.signalCode && (error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  } else {
    try { process.kill(pid, "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

export async function findChatgptExecutable(configured?: string): Promise<string | undefined> {
  if (configured?.trim() && existsSync(resolve(configured))) return resolve(configured);
  if (process.platform !== "win32") return undefined;
  const script = "$candidates = foreach ($package in (Get-AppxPackage | Where-Object { $_.Name -like 'OpenAI.Codex*' })) { $appDir = Join-Path $package.InstallLocation 'app'; $path = Join-Path $appDir 'ChatGPT.exe'; if (-not (Test-Path -LiteralPath $path)) { $path = Get-ChildItem -LiteralPath $appDir -Filter 'ChatGPT*.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName }; if ($path) { [pscustomobject]@{ Version = [version]$package.Version; Executable = $path } } }; $candidate = $candidates | Sort-Object Version -Descending | Select-Object -First 1; if ($candidate) { $candidate.Executable }";
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 10_000, windowsHide: true });
    return stdout.trim().split(/\r?\n/).at(-1)?.trim() || undefined;
  } catch { return undefined; }
}

export async function waitFor<T>(action: () => Promise<T>, timeoutMs: number, intervalMs = 500, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  let onAbort: (() => void) | undefined;
  const aborted = signal && new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else { onAbort = () => reject(signal.reason); signal.addEventListener("abort", onAbort, { once: true }); }
  });
  try {
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      try { return await (aborted ? Promise.race([action(), aborted]) : action()); }
      catch (error) {
        if (signal?.aborted) throw signal.reason;
        last = error;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const delay = new Promise<void>(resolve => { timer = setTimeout(resolve, intervalMs); });
          await (aborted ? Promise.race([delay, aborted]) : delay);
        } finally { clearTimeout(timer); }
      }
    }
    throw last instanceof Error ? last : new Error("桌面程序启动超时");
  } finally { if (signal && onAbort) signal.removeEventListener("abort", onAbort); }
}

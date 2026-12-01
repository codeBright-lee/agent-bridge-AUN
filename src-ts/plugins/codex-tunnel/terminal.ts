import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { promisify } from "node:util";
import { openTerminalGroup, terminalGroupKey, withTerminalGroupLaunch } from "./terminal-group";

const run = promisify(execFile);
export interface CodexTerminalOptions { socketPath: string; threadId: string; rolloutPath?: string; cwd?: string; codexHome?: string; dataDir?: string; onFallback?: (reason: string) => void }
const psString = (value: string) => `'${value.replace(/'/g, "''")}'`;

async function executable(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const searchPath = process.platform === "win32" ? Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] : env.PATH;
  for (const directory of (searchPath ?? "").split(delimiter).filter(Boolean)) {
    for (const candidate of [join(directory, name), join(directory, `${name}.exe`)]) {
      try { await access(candidate, constants.X_OK); return candidate; } catch { /* 继续查找当前用户 PATH */ }
    }
  }
  return undefined;
}

/** 终端附着到插件新建线程，沿用其 Full Access 权限及模型。 */
export async function openCodexTerminal(options: CodexTerminalOptions): Promise<void> {
  if (!options.threadId || options.threadId.startsWith("-") || /[\u0000-\u001f\u007f]/.test(options.threadId + options.socketPath)) throw new Error("CODEX_TERMINAL_ARGUMENT_INVALID：线程或 socket 参数无效");
  const env: NodeJS.ProcessEnv = { ...process.env, ...(options.codexHome ? { CODEX_HOME: options.codexHome } : {}) };
  // 只对本次启动沿用原线程目录；首条 /cd 在落盘前修改的目录也能保留。
  const args = ["-c", "check_for_update_on_startup=false", "-c", 'tui.resume_cwd="session"', "-a", "never", "-s", "danger-full-access", "--remote", `unix://${options.socketPath}`, "resume", options.threadId];
  if (process.platform === "win32") {
    const wait = options.rolloutPath ? `Write-Host '等待 AUN 首条消息，然后连接 Codex 会话…';while(-not (Test-Path -LiteralPath ${psString(options.rolloutPath)})){Start-Sleep -Milliseconds 200};` : "";
    const inner = `$ErrorActionPreference='Stop';$Host.UI.RawUI.WindowTitle=${psString(`Codex ${options.threadId}`)};$exe=Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue|Select-Object -First 1;if(-not $exe){throw 'CODEX_EXECUTABLE_NOT_FOUND'};${wait}& $exe.Source ${args.map(psString).join(" ")};exit $LASTEXITCODE`;
    const encoded = Buffer.from(inner, "utf16le").toString("base64");
    const wt = await executable("wt", env);
    if (wt && options.dataDir) {
      const group = await terminalGroupKey({ cwd: options.cwd ?? process.cwd(), socketPath: options.socketPath, dataDir: options.dataDir, display: `${env.USERNAME ?? ""}:${env.SESSIONNAME ?? ""}` });
      await withTerminalGroupLaunch(group.hash, () => run(wt, ["-w", `codex-${group.hash.slice(0, 16)}`, "new-tab", "--title", `${basename(group.cwd) || group.cwd} · Codex ${options.threadId}`, "--suppressApplicationTitle", "powershell.exe", "-NoLogo", "-NoProfile", "-EncodedCommand", encoded], { env, windowsHide: false, timeout: 15_000 }).then(() => undefined));
      return;
    }
    if (options.dataDir) options.onFallback?.("CODEX_TERMINAL_DEGRADED：未找到 Windows Terminal，已退回独立 PowerShell 窗口");
    const launch = `$ErrorActionPreference='Stop';if(-not (Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue)){throw 'CODEX_EXECUTABLE_NOT_FOUND'};Start-Process powershell.exe -ArgumentList '-NoLogo','-NoProfile','-EncodedCommand','${encoded}' -ErrorAction Stop`;
    await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(launch, "utf16le").toString("base64")], { env, windowsHide: true, timeout: 15_000 });
    return;
  }
  if (process.platform !== "linux") throw new Error("CODEX_TERMINAL_UNSUPPORTED：当前系统尚未支持自动打开 Codex 终端");
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    try {
      const { stdout } = await run("systemctl", ["--user", "show-environment"], { timeout: 5000 });
      for (const line of stdout.split("\n")) {
        const match = /^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS)=(.*)$/.exec(line);
        if (match) env[match[1]] = match[2];
      }
    } catch { /* 下方报告缺少桌面会话，不猜测 DISPLAY */ }
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw new Error("CODEX_DESKTOP_UNAVAILABLE：当前用户没有可用桌面会话，无法打开终端窗口");
  const codex = await executable("codex", env);
  if (!codex) throw new Error("CODEX_EXECUTABLE_NOT_FOUND：当前用户 PATH 中找不到 codex");
  const mate = await executable("mate-terminal", env), gnome = mate ? undefined : await executable("gnome-terminal", env);
  const terminal = mate ?? gnome ?? await executable("x-terminal-emulator", env);
  if (!terminal) throw new Error("CODEX_TERMINAL_NOT_FOUND：找不到可用桌面终端");
  const command = [process.execPath, join(__dirname, "terminal-entry.js"), options.rolloutPath ?? "-", codex, ...args];
  const title = `${basename(options.cwd ?? process.cwd()) || options.cwd} · Codex ${options.threadId}`;
  const dbusReady = await executable("dbus-daemon", env) && await executable("dbus-send", env);
  let gnomeService = false;
  if (gnome) for (const directory of (env.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share").split(delimiter)) {
    try { await access(join(directory, "dbus-1", "services", "org.gnome.Terminal.service")); gnomeService = true; break; } catch { /* 继续检查终端服务描述 */ }
  }
  if ((mate || gnome && gnomeService) && options.dataDir && dbusReady) {
    const group = await terminalGroupKey({ cwd: options.cwd ?? process.cwd(), socketPath: options.socketPath, dataDir: options.dataDir, display: env.DISPLAY ?? env.WAYLAND_DISPLAY });
    await openTerminalGroup({ ...group, terminal, kind: mate ? "mate" : "gnome", command, title, threadId: options.threadId, env });
    return;
  }
  if (options.dataDir) options.onFallback?.(`CODEX_TERMINAL_DEGRADED：${!dbusReady ? "缺少 dbus-daemon 或 dbus-send" : gnome && !gnomeService ? "未找到 GNOME Terminal 私有 factory 服务" : "当前终端不支持可靠目录分组"}，已退回独立窗口`);
  const terminalArgs = mate || gnome ? ["--window", "--title", title, ...(options.cwd ? ["--working-directory", options.cwd] : []), "--", ...command] : ["-e", ...command];
  // 终端窗口可一直打开，不能等待窗口退出后才投递首条消息。
  await new Promise<void>((resolve, reject) => {
    const child = spawn(terminal, terminalArgs, { env, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export interface CodexTerminalOptions { socketPath: string; threadId: string; rolloutPath?: string; cwd?: string; codexHome?: string }
const psString = (value: string) => `'${value.replace(/'/g, "''")}'`;

async function executable(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name);
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* 继续查找当前用户 PATH */ }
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
  const command = options.rolloutPath ? [process.execPath, join(__dirname, "terminal-entry.js"), options.rolloutPath, codex, ...args] : [codex, ...args];
  const terminalArgs = mate || gnome ? ["--window", "--title", `Codex ${options.threadId}`, "--", ...command] : ["-e", ...command];
  // 终端窗口可一直打开，不能等待窗口退出后才投递首条消息。
  await new Promise<void>((resolve, reject) => {
    const child = spawn(terminal, terminalArgs, { env, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

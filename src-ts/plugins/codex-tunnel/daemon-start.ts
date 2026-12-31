import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** 由后台共享运行层在当前用户桌面执行，Codex 自行处理启动锁与已有实例。 */
async function start(): Promise<void> {
  const run = promisify(execFile);
  const args = ["-c", "check_for_update_on_startup=false", "app-server", "daemon", "start"];
  if (process.platform === "win32") {
    const script = "$ErrorActionPreference='Stop';$exe=Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue|Select-Object -First 1;if(-not $exe){throw 'CODEX_EXECUTABLE_NOT_FOUND'};& $exe.Source '-c' 'check_for_update_on_startup=false' 'app-server' 'daemon' 'start';exit $LASTEXITCODE";
    await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 30_000 });
  } else await run("codex", args, { timeout: 30_000 });
}

if (require.main === module) void start().catch(error => { console.error(`Codex 原生服务启动失败：${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });

import { execFile } from "node:child_process";
import { lstat, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { findWindowsExecutable } from "./plugins/desktop-launch";

const execute = promisify(execFile);

async function readProcessPaths(): Promise<string[]> {
  if (process.platform === "win32") {
    const script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath; $_.CommandLine; if($_.Name -match '^WorkBuddy(?:AI|-app)?\\.exe$'){'WORKBUDDY_RUNNING'} })";
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    const result: unknown = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
    if (!Array.isArray(result)) throw new Error("无法核对桌面进程引用");
    return result.filter((value): value is string => typeof value === "string");
  }
  const { stdout } = await execute("ps", ["-axww", "-o", "command="], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout.split("\n");
}

function normalized(path: string): string { return path.replace(/\\/g, "/").toLowerCase(); }
function inside(path: string, root: string): boolean { return normalized(path) === normalized(root) || normalized(path).startsWith(`${normalized(root)}/`); }

async function ordinaryDirectory(path: string): Promise<boolean> {
  for (let current = resolve(path); ; current = dirname(current)) {
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    if (dirname(current) === current) return true;
  }
}

/** 在迁移和后续启动时补清理，固定旧路径；不关闭桌面、不备份整套用户数据。 */
export async function cleanupLegacyDesktopData(stateDir: string, options: {
  home?: string;
  localAppData?: string;
  readProcessPaths?: () => Promise<string[]>;
  findQwen?: () => Promise<string | undefined>;
  dryRun?: boolean;
} = {}): Promise<{ removed: string[]; deferred: string[]; candidates: string[] }> {
  const root = join(options.home ?? homedir(), ".agent-bridge");
  const nativeDoubao = join(options.localAppData ?? (options.home ? join(options.home, "AppData", "Local") : process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")), "Doubao", "User Data");
  const candidates = [
    ...["doubao", "chatgpt", "qwenwork", "zcode", "workbuddy"].map(id => join(stateDir, id, "desktop-profile")),
    join(stateDir, "workbuddy", "desktop"), join(stateDir, "workbuddy", "workbuddy-desktop-profile"), join(stateDir, "workbuddy-desktop"),
    join(options.home ?? homedir(), ".local", "share", "agent-bridge", "dsh-chrome-profile"),
  ];
  const result: { removed: string[]; deferred: string[]; candidates: string[] } = { removed: [], deferred: [], candidates: [] };
  for (const directory of [root, join(stateDir, "doubao"), nativeDoubao]) {
    try {
      if (!await ordinaryDirectory(directory)) { result.deferred.push(directory); continue; }
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const known = directory === root ? /^qwen-original-\d{8}$/ : directory === nativeDoubao ? /^sandbox_runtime\.bad-\d+$/ : /^desktop-profile\.before-login-copy-[A-Za-z0-9-]+$/;
        if (known.test(entry.name)) candidates.push(join(directory, entry.name));
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.deferred.push(directory); }
  }
  let processes: string[] | undefined;
  for (const path of candidates) {
    try { await lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.deferred.push(path); continue; }
    try {
      result.candidates.push(path);
      if (!await ordinaryDirectory(path)) { result.deferred.push(path); continue; }
      processes ??= (await (options.readProcessPaths ?? readProcessPaths)()).map(normalized);
      // 旧 WorkBuddy 用环境变量选择目录，进程命令无法证明已停用，等待用户正常退出后重试。
      if (processes.some(value => value.includes(normalized(path))) || path.includes(`${sep}workbuddy`) && processes.includes("workbuddy_running")) { result.deferred.push(path); continue; }
      if (/^qwen-original-\d{8}$/.test(path.slice(path.lastIndexOf(sep) + 1))) {
        const configPath = join(stateDir, "qwenwork", "config.json");
        const config = JSON.parse(await readFile(configPath, "utf8"));
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("千问配置无效");
        if (typeof config.executablePath === "string" && inside(config.executablePath, path)) {
          const executable = await (options.findQwen ?? (() => findWindowsExecutable("QwenWorkCN.exe")))();
          if (!executable || inside(executable, root) || inside(executable, stateDir) || !(await lstat(executable)).isFile()) { result.deferred.push(path); continue; }
          if (!options.dryRun) {
            const temporary = `${configPath}.${process.pid}.tmp`;
            try { await writeFile(temporary, JSON.stringify({ ...config, executablePath: executable }, null, 2), { mode: 0o600 }); await rename(temporary, configPath); }
            finally { await rm(temporary, { force: true }); }
          }
        }
      }
      if (options.dryRun) continue;
      await rm(path, { recursive: true });
      result.removed.push(path);
    } catch { result.deferred.push(path); }
  }
  return result;
}

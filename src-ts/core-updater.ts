import { cp, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compareVersions } from "./version-manager";

const execFileAsync = promisify(execFile);
export interface CoreUpdaterOptions {
  packageRoot: string;
  stateDir: string;
  globalRoot?: string;
  npm?: (args: string[]) => Promise<string>;
  stopDaemon: () => Promise<void>;
  startDaemon: () => Promise<void>;
  waitForHealth: () => Promise<boolean>;
  log?: (level: "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
}

function normalizePath(value: string): string {
  const path = resolve(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? path.toLowerCase() : path;
}

async function sameDirectory(left: string, right: string): Promise<boolean> {
  try { return normalizePath(await realpath(left)) === normalizePath(await realpath(right)); }
  catch { return normalizePath(left) === normalizePath(right); }
}

async function runNpm(args: string[]): Promise<string> {
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  const { stdout } = await execFileAsync(command, args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...(process.platform === "win32" ? { shell: true } : {}) });
  return stdout.trim();
}

export async function updateCoreAtStartup(options: CoreUpdaterOptions): Promise<boolean> {
  const npm = options.npm ?? runNpm;
  try {
    const globalRoot = options.globalRoot ?? await npm(["root", "-g"]);
    const packageRoot = resolve(options.packageRoot);
    if (!await sameDirectory(packageRoot, join(globalRoot, "mu-agent-bridge"))) return false;

    const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { name?: string; version?: string };
    if (metadata.name !== "mu-agent-bridge" || !metadata.version) throw new Error("当前全局核心包信息无效");
    const rawVersion = await npm(["view", "mu-agent-bridge", "version", "--json"]);
    const latestVersion = (() => { try { return String(JSON.parse(rawVersion)); } catch { return rawVersion.replace(/^['\"]|['\"]$/g, ""); } })();
    if (compareVersions(latestVersion, metadata.version) <= 0) return false;

    options.log?.("info", "发现 daemon 新版本，开始自动升级", { currentVersion: metadata.version, latestVersion });
    await mkdir(options.stateDir, { recursive: true });
    const backupRoot = await mkdtemp(join(options.stateDir, "mab-core-update-"));
    const backup = join(backupRoot, "package");
    await cp(packageRoot, backup, { recursive: true });
    try {
      await options.stopDaemon();
      await npm(["install", "-g", `mu-agent-bridge@${latestVersion}`, "--no-fund", "--no-audit"]);
      const installed = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { name?: string; version?: string };
      if (installed.name !== "mu-agent-bridge" || installed.version !== latestVersion) throw new Error(`核心安装结果不匹配：${installed.version ?? "未知版本"}`);
      await options.startDaemon();
      if (!await options.waitForHealth()) throw new Error("新 daemon 健康检查失败");
      options.log?.("info", "daemon 自动升级成功", { version: latestVersion });
      await rm(backupRoot, { recursive: true, force: true });
      return true;
    } catch (error) {
      await options.stopDaemon().catch(() => undefined);
      await rm(packageRoot, { recursive: true, force: true });
      await cp(backup, packageRoot, { recursive: true });
      options.log?.("error", "daemon 自动升级失败，已恢复旧版本", { error: error instanceof Error ? error.message : String(error), version: metadata.version });
      await options.startDaemon().catch((restartError) => options.log?.("error", "旧 daemon 恢复启动失败", { error: restartError instanceof Error ? restartError.message : String(restartError), version: metadata.version }));
      await rm(backupRoot, { recursive: true, force: true });
      return false;
    }
  } catch (error) {
    options.log?.("warn", "daemon 自动升级检查失败，继续使用当前版本", { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compareVersions } from "./version-manager";

const execFileAsync = promisify(execFile);

export class CoreUpdateBusyError extends Error {
  constructor() { super("已有核心升级检查正在运行，请等待完成后重试"); this.name = "CoreUpdateBusyError"; }
}

export async function acquireCoreUpdateLock(path: string): Promise<() => Promise<void>> {
  const lockPath = resolve(path), parent = dirname(lockPath);
  await mkdir(parent, { recursive: true });
  for (;;) {
    let candidate: string | undefined;
    try {
      candidate = await mkdtemp(join(parent, `${basename(lockPath)}-`));
      await writeFile(join(candidate, String(process.pid)), "");
      await rename(candidate, lockPath);
      candidate = undefined;
      return async () => { await rm(lockPath, { recursive: true, force: true }); };
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const owners = await readdir(lockPath).catch(readError => {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw readError;
      });
      if (!owners) continue;
      for (const owner of owners.filter(value => /^\d+$/.test(value) && Number(value) > 0)) {
        try { process.kill(Number(owner), 0); } catch (ownerError) {
          if ((ownerError as NodeJS.ErrnoException).code === "ESRCH") await rm(join(lockPath, owner), { force: true });
        }
      }
      const remaining = await readdir(lockPath).catch(readError => {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw readError;
      });
      if (remaining && !remaining.length) {
        await rmdir(lockPath).catch(() => undefined);
        continue;
      }
      throw new CoreUpdateBusyError();
    } finally {
      if (candidate) await rm(candidate, { recursive: true, force: true });
    }
  }
}

async function removePublishedEntry(target: string): Promise<void> {
  try { await rm(target, { recursive: true, force: true }); }
  catch (error) {
    if (!["EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") || !(await lstat(target)).isDirectory()) throw error;
    // 桌面进程可继承工作目录；保留被占用的目录，仍须清理全部旧发布文件。
    for (const entry of await readdir(target)) await removePublishedEntry(join(target, entry));
  }
}
export interface CoreUpdaterOptions {
  packageRoot: string;
  stateDir: string;
  lockPath?: string;
  npm?: (args: string[]) => Promise<string>;
  stopDaemon: (additionalPid?: number) => Promise<void>;
  startDaemon: () => Promise<{ pid?: number } | void>;
  waitForHealth: () => Promise<boolean>;
  log?: (level: "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
}

async function runNpm(args: string[]): Promise<string> {
  const options = { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
  let command = "npm";
  if (process.platform === "win32") {
    // 直接调用 npm 的 Node 入口，保证带空格的暂存路径不会被 cmd 拆分。
    const { stdout } = await execFileAsync("where.exe", ["npm.cmd"], options);
    args = [join(dirname(stdout.trim().split(/\r?\n/)[0]), "node_modules", "npm", "bin", "npm-cli.js"), ...args];
    command = process.execPath;
  }
  const { stdout } = await execFileAsync(command, args, options);
  return stdout.trim();
}

async function replaceFile(file: string, content: string | Buffer): Promise<void> {
  const temporary = `${file}.${process.pid}.new`;
  try { await writeFile(temporary, content); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }); }
}

export async function updateCoreAtStartup(options: CoreUpdaterOptions): Promise<boolean> {
  const npm = options.npm ?? runNpm;
  let workRoot: string | undefined;
  let lockPath: string | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  let busy = false;
  let keepBackup = false;
  try {
    const packageRoot = resolve(options.packageRoot);
    await mkdir(options.stateDir, { recursive: true });
    lockPath = resolve(options.lockPath ?? join(resolve(options.stateDir), "core-update.lock"));
    try {
      releaseLock = await acquireCoreUpdateLock(lockPath);
    } catch (error) {
      if (!(error instanceof CoreUpdateBusyError)) throw error;
      busy = true; throw error;
    }
    const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { name?: string; version?: string };
    if (!["agent-bridge-aun", "mu-agent-daemon", "mu-agent-bridge"].includes(metadata.name ?? "") || !metadata.version) throw new Error("当前核心包信息无效");
    // 仅安装器的 app 目录有外层清单；源码和普通 npm 安装不改动外部文件。
    const bundleFile = resolve(packageRoot, "..", "..", "..", "bundle.json");
    let installerBundle: { content: string; value: Record<string, unknown> } | undefined;
    if (basename(dirname(packageRoot)) === "node_modules" && basename(resolve(packageRoot, "..", "..")) === "app") {
      const content = await readFile(bundleFile, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; return undefined; });
      if (content !== undefined) {
        const value = JSON.parse(content);
        if (!["msi-online", "script"].includes(value.packaging)) throw new Error("后台安装清单来源无效，未自动升级");
        installerBundle = { content, value };
      }
    }
    const rawVersion = await npm(["view", "agent-bridge-aun@latest", "version", "--json", "--registry=https://registry.npmjs.org"]);
    const latestVersion = (() => { try { return String(JSON.parse(rawVersion)); } catch { return rawVersion.replace(/^['\"]|['\"]$/g, ""); } })();
    const comparison = compareVersions(latestVersion, metadata.version);
    // 旧包过渡版与新总包 使用可能使用同一源码版本，允许仅迁移包名。
    if (comparison < 0 || comparison === 0 && metadata.name === "agent-bridge-aun") {
      options.log?.("info", "当前核心版本不低于 npmjs 最新版本，保留当前版本", { currentVersion: metadata.version, latestVersion });
      return false;
    }

    options.log?.("info", "发现 后台新版本，开始自动升级", { currentVersion: metadata.version, latestVersion });
    workRoot = await mkdtemp(join(options.stateDir, "mab-core-update-"));
    const staging = join(workRoot, "staging");
    const candidate = join(staging, "node_modules", "agent-bridge-aun");
    const backup = join(workRoot, "backup");
    await npm(["install", "--prefix", staging, "--install-strategy=nested", `agent-bridge-aun@${latestVersion}`, "--registry=https://registry.npmjs.org", "--no-fund", "--no-audit"]);
    const downloaded = JSON.parse(await readFile(join(candidate, "package.json"), "utf8")) as { name?: string; version?: string };
    if (downloaded.name !== "agent-bridge-aun" || downloaded.version !== latestVersion) throw new Error(`核心包名称或版本不匹配：${downloaded.version ?? "未知版本"}`);
    await readFile(join(candidate, "dist", "src-ts", "cli.js"));
    const entries = (await readdir(candidate)).filter(entry => entry !== "plugins" && entry !== "node_modules");
    for (const entry of await readdir(join(candidate, "node_modules"), { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    })) {
      if (entry.name === ".package-lock.json") continue;
      if (entry.name === ".bin" && entry.isDirectory()) {
        for (const binary of await readdir(join(candidate, "node_modules", entry.name))) entries.push(join("node_modules", entry.name, binary));
      } else if (entry.name.startsWith("@") && entry.isDirectory()) {
        for (const scoped of await readdir(join(candidate, "node_modules", entry.name))) entries.push(join("node_modules", entry.name, scoped));
      } else entries.push(join("node_modules", entry.name));
    }
    // 插件由独立包管理；旧副本由新后台接管成功后清理，不随后台覆盖。
    const previousEntries = new Set<string>();
    await mkdir(backup);
    if (installerBundle) await writeFile(join(backup, "installer-bundle.json"), installerBundle.content);
    // 手机共享使用安装器外层入口，ACP 与聊天映射必须随后台一起升级、回滚。
    const adapters: Array<{ name: string; existed: boolean }> = [];
    const adapterRoot = join(dirname(bundleFile), "node");
    if (installerBundle) await mkdir(adapterRoot, { recursive: true });
    if (installerBundle) for (const name of ["desktop-acp.js", "desktop-chat.js"]) {
      const previous = await readFile(join(adapterRoot, name)).catch(error => { if (error.code !== "ENOENT") throw error; return undefined; });
      await readFile(join(candidate, "dist", "installer", "node", name));
      if (previous !== undefined) {
        await mkdir(join(backup, "desktop-adapters"), { recursive: true });
        await writeFile(join(backup, "desktop-adapters", name), previous);
      }
      adapters.push({ name, existed: previous !== undefined });
    }
    for (const entry of entries) {
      const exists = await lstat(join(packageRoot, entry)).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) {
        previousEntries.add(entry);
        await mkdir(dirname(join(backup, entry)), { recursive: true });
        await cp(join(packageRoot, entry), join(backup, entry), { recursive: true, verbatimSymlinks: true });
      }
    }
    let stopped = false;
    let startedPid: number | undefined;
    try {
      await options.stopDaemon();
      stopped = true;
      for (const entry of entries) {
        await removePublishedEntry(join(packageRoot, entry));
        await mkdir(dirname(join(packageRoot, entry)), { recursive: true });
        await cp(join(candidate, entry), join(packageRoot, entry), { recursive: true, verbatimSymlinks: true });
      }
      const installed = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { name?: string; version?: string };
      if (installed.name !== "agent-bridge-aun" || installed.version !== latestVersion) throw new Error(`核心安装结果不匹配：${installed.version ?? "未知版本"}`);
      for (const { name } of adapters) await replaceFile(join(adapterRoot, name), await readFile(join(candidate, "dist", "installer", "node", name)));
      if (installerBundle) await replaceFile(bundleFile, JSON.stringify({ ...installerBundle.value, version: latestVersion }, null, 2) + "\n");
      startedPid = (await options.startDaemon())?.pid;
      if (!await options.waitForHealth()) throw new Error("新后台健康检查失败");
      options.log?.("info", "后台自动升级成功", { version: latestVersion });
      return true;
    } catch (error) {
      if (!stopped) throw error;
      keepBackup = true;
      await options.stopDaemon(startedPid);
      for (const entry of entries) {
        await removePublishedEntry(join(packageRoot, entry));
        if (previousEntries.has(entry)) await cp(join(backup, entry), join(packageRoot, entry), { recursive: true, verbatimSymlinks: true });
      }
      for (const { name, existed } of adapters) {
        const target = join(adapterRoot, name);
        if (existed) await replaceFile(target, await readFile(join(backup, "desktop-adapters", name)));
        else await rm(target, { force: true });
      }
      if (installerBundle) await replaceFile(bundleFile, installerBundle.content);
      options.log?.("error", "后台自动升级失败，已恢复旧版本", { error: error instanceof Error ? error.message : String(error), version: metadata.version });
      startedPid = (await options.startDaemon())?.pid;
      if (!await options.waitForHealth()) {
        await options.stopDaemon(startedPid);
        throw new Error("旧后台恢复后的健康检查失败");
      }
      keepBackup = false;
      return false;
    }
  } catch (error) {
    options.log?.("warn", keepBackup ? "后台恢复失败，升级备份已保留" : "后台自动升级检查失败，继续使用当前版本", { error: error instanceof Error ? error.message : String(error), ...(keepBackup ? { backup: workRoot } : {}) });
    if (keepBackup || busy) throw error;
    return false;
  } finally {
    if (workRoot && !keepBackup) await rm(workRoot, { recursive: true, force: true });
    await releaseLock?.();
  }
}

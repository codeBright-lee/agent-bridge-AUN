import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const versionDirectory = /^(?:app[-_ ]?)?v?\d+(?:[.-]\d+)+$/i;

/** 在 Windows 常见安装目录中查找桌面程序，避免依赖单一盘符。 */
export async function findWindowsExecutable(fileName: string, configured?: string): Promise<string | undefined> {
  if (configured?.trim()) {
    const configuredPath = resolve(configured);
    if (fileName.toLowerCase() === "doubao.exe") {
      let root = dirname(configuredPath);
      while (/^app$/i.test(basename(root)) || versionDirectory.test(basename(root))) root = dirname(root);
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
  const pattern = /doubao|豆包|qwen|qwwork|千问|deepseek|harness|dsh/i;
  const roots = [...new Set([
    process.env.DSH_INSTALL_DIR,
    "D:\\Programs\\DeepSeek Harness",
    "D:\\DSH",
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"),
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    ...Array.from({ length: 24 }, (_, index) => `${String.fromCharCode(67 + index)}:\\`),
  ].filter((value): value is string => typeof value === "string" && existsSync(value)))];
  for (const root of roots) {
    const found = await findExecutableInTree(root, fileName, pattern, 6);
    if (found) return found;
  }
  return undefined;
}

export async function findExecutableInTree(directory: string, fileName: string, pattern: RegExp, depth: number): Promise<string | undefined> {
  return search(directory, fileName, pattern, depth, pattern.test(directory));
}

async function search(directory: string, fileName: string, pattern: RegExp, depth: number, insideProduct: boolean): Promise<string | undefined> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    // 豆包上层文件是启动器，优先查找新版目录或 app 中的实际程序。
    if (insideProduct && depth > 0 && fileName.toLowerCase() === "doubao.exe") {
      const versions = entries.filter(entry => entry.isDirectory() && (versionDirectory.test(entry.name) || /^app$/i.test(entry.name)));
      versions.sort((left, right) => right.name.replace(/^\D+/, "").localeCompare(left.name.replace(/^\D+/, ""), "en", { numeric: true }));
      for (const entry of versions) {
        const found = await search(join(directory, entry.name), fileName, pattern, depth - 1, true);
        if (found) return found;
      }
    }
    for (const entry of entries) if (entry.isFile() && insideProduct && entry.name.toLowerCase() === fileName.toLowerCase()) return join(directory, entry.name);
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

export async function launchAndWait<T>(executable: string, args: string[], connect: () => Promise<T>, timeoutMs: number, launch: (file: string, args: string[]) => Pick<ChildProcess, "unref"> = (file, argv) => spawn(file, argv, { detached: true, stdio: "ignore", windowsHide: false })): Promise<T> {
  const child = launch(executable, args);
  child.unref();
  return waitFor(connect, timeoutMs, 250);
}

export async function waitFor<T>(action: () => Promise<T>, timeoutMs: number, intervalMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try { return await action(); } catch (error) { last = error; await new Promise((resolve) => setTimeout(resolve, intervalMs)); }
  }
  throw last instanceof Error ? last : new Error("桌面程序启动超时");
}
import { spawn, type ChildProcess } from "node:child_process";

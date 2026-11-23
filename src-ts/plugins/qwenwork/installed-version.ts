import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
type VersionRunner = (file: string, args: string[], options: { timeout: number; windowsHide: boolean }) => Promise<{ stdout: string }>;

/** 千问的产品版本可能省略构建号，必须用文件版本和安装目录交叉确认。 */
export function qwenInstalledVersion(metadata: { productVersion?: unknown; fileVersion?: unknown; directory?: unknown }): string | undefined {
  const { productVersion: product, fileVersion: file, directory } = metadata;
  if (typeof product !== "string" || typeof file !== "string" || typeof directory !== "string") return;
  const installed = /^(\d+\.\d+\.\d+)-(\d+)$/.exec(directory);
  const explicit = /^(\d+\.\d+\.\d+)-(\d+)$/.exec(product);
  const full = installed ?? explicit;
  if (full) {
    const [, core, build] = full, version = `${core}-${build}`;
    if (![version, `${core}.${build}`].includes(file)) return;
    if (![core, `${core}.0`, version, `${core}.${build}`].includes(product)) return;
    // 不忽略另一个具有版本含义的安装目录，避免把目录和文件错配当成同一构建。
    if (!installed && /^\d+(?:[.-]\d+)+$/.test(directory) && directory !== core) return;
    return version;
  }
  if (/^\d+\.\d+\.\d+$/.test(directory)
    && [directory, `${directory}.0`].includes(product)
    && [directory, `${directory}.0`].includes(file)) return directory;
  return;
}

/** 只读取已经发现的安装文件，不启动桌面或访问 CDP。 */
export async function readQwenInstalledVersion(executable: string, platform = process.platform, run: VersionRunner = execFileAsync as VersionRunner): Promise<string | undefined> {
  if (platform !== "win32") return;
  const target = resolve(executable).replace(/'/g, "''");
  const script = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$item=Get-Item -LiteralPath '${target}';@{productVersion=$item.VersionInfo.ProductVersion;fileVersion=$item.VersionInfo.FileVersion;directory=$item.Directory.Name}|ConvertTo-Json -Compress`;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true });
  const metadata: unknown = JSON.parse(stdout.trim().replace(/^\uFEFF/, ""));
  return metadata && typeof metadata === "object" && !Array.isArray(metadata) ? qwenInstalledVersion(metadata) : undefined;
}

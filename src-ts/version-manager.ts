import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export type VersionState = "latest" | "update-available" | "error";
export interface PackageVersionStatus { packageName: string; currentVersion: string; latestVersion?: string; state: VersionState; error?: string; checkedAt: string; }
export interface VersionManagerOptions { stateDir: string; npm?: (args: string[]) => Promise<string>; }

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) throw new Error("版本号必须是 x.y.z 或预发布版本");
  for (let i = 0; i < 3; i++) if (pa.n[i] !== pb.n[i]) return pa.n[i] > pb.n[i] ? 1 : -1;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, "en", { numeric: true });
}
export function satisfiesVersion(version: string, constraint: string): boolean {
  const parts = constraint.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return true;
  return parts.every((part) => {
    const match = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(part);
    if (!match) return false;
    const result = compareVersions(version, match[2]);
    switch (match[1] ?? "=") { case ">=": return result >= 0; case "<=": return result <= 0; case ">": return result > 0; case "<": return result < 0; default: return result === 0; }
  });
}
function parseVersion(value: string): { n: number[]; pre?: string } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value);
  return match ? { n: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] } : undefined;
}

export class VersionManager {
  private statuses = new Map<string, PackageVersionStatus>();
  private saveTask: Promise<void> = Promise.resolve();
  constructor(private readonly options: VersionManagerOptions) {}
  async load(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(join(this.options.stateDir, "versions.json"), "utf8"));
      if (Array.isArray(value)) for (const item of value) if (item?.packageName) this.statuses.set(item.packageName, item);
    } catch { /* 首次运行没有版本状态 */ }
  }
  list(): PackageVersionStatus[] { return [...this.statuses.values()]; }
  get(packageName: string): PackageVersionStatus | undefined { return this.statuses.get(packageName); }
  async checkPackage(packageName: string, currentVersion: string): Promise<PackageVersionStatus> {
    let status: PackageVersionStatus;
    try {
      if (!parseVersion(currentVersion)) throw new Error("当前版本号无效");
      const raw = await (this.options.npm ?? this.queryNpm)(["view", packageName, "version", "dist-tags", "--json"]);
      const value = JSON.parse(raw) as string | { version?: string; [key: string]: unknown };
      const latestVersion = typeof value === "string" ? value : String(value.version ?? value.latest ?? "");
      if (!parseVersion(latestVersion)) throw new Error("npm 返回的版本号无效");
      status = { packageName, currentVersion, latestVersion, state: compareVersions(latestVersion, currentVersion) > 0 ? "update-available" : "latest", checkedAt: new Date().toISOString() };
    } catch (error) {
      status = { packageName, currentVersion, state: "error", error: error instanceof Error ? error.message : String(error), checkedAt: new Date().toISOString() };
    }
    this.statuses.set(packageName, status); await this.save(); return status;
  }
  private async save(): Promise<void> {
    this.saveTask = this.saveTask.catch(() => undefined).then(async () => { await mkdir(this.options.stateDir, { recursive: true }); await writeFile(join(this.options.stateDir, "versions.json"), JSON.stringify(this.list(), null, 2)); });
    await this.saveTask;
  }
  private async queryNpm(args: string[]): Promise<string> { return (await execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", args, { timeout: 30_000, maxBuffer: 1024 * 1024, ...(process.platform === "win32" ? { shell: true } : {}) })).stdout; }
}

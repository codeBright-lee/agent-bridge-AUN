import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import semver from "semver";

const execFileAsync = promisify(execFile);
export type VersionState = "latest" | "update-available" | "unpublished" | "error";
export interface PackageVersionStatus { packageName: string; currentVersion: string; latestVersion?: string; latestPublishedAt?: string; state: VersionState; error?: string; checkedAt: string; }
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
  // 兼容性约束也用于本机验收候选包；预发布身份不应排除范围内的候选版本。
  return Boolean(semver.valid(version) && semver.validRange(constraint) && semver.satisfies(version, constraint, { includePrerelease: true }));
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
      const raw = await (this.options.npm ?? this.queryNpm)(["view", packageName, "version", "dist-tags", "time", "--json"]);
      const parsed: unknown = JSON.parse(raw);
      const value = (Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed) as string | { version?: string; latest?: string; time?: Record<string, unknown> } | null;
      const latestVersion = typeof value === "string" ? value : String(value?.version ?? value?.latest ?? "");
      if (!parseVersion(latestVersion)) throw new Error("npm 返回的版本号无效");
      const publishedAt = typeof value === "object" && value?.time?.[latestVersion];
      const latestPublishedAt = typeof publishedAt === "string" && Number.isFinite(Date.parse(publishedAt)) ? new Date(publishedAt).toISOString() : undefined;
      status = { packageName, currentVersion, latestVersion, ...(latestPublishedAt ? { latestPublishedAt } : {}), state: compareVersions(latestVersion, currentVersion) > 0 ? "update-available" : "latest", checkedAt: new Date().toISOString() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const unpublished = /npm\s+error\s+code\s+E404\b|404\s+Not Found/i.test(message);
      status = { packageName, currentVersion, state: unpublished ? "unpublished" : "error", error: unpublished ? "npm 包未发布或当前无权访问" : message, checkedAt: new Date().toISOString() };
    }
    this.statuses.set(packageName, status); await this.save(); return status;
  }
  private async save(): Promise<void> {
    this.saveTask = this.saveTask.catch(() => undefined).then(async () => { await mkdir(this.options.stateDir, { recursive: true }); await writeFile(join(this.options.stateDir, "versions.json"), JSON.stringify(this.list(), null, 2)); });
    await this.saveTask;
  }
  private async queryNpm(args: string[]): Promise<string> { return (await execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", args, { timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true, ...(process.platform === "win32" ? { shell: true } : {}) })).stdout; }
}

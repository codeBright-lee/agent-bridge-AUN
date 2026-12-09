import { lstatSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export function resolveStateDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.AGENT_BRIDGE_STATE_DIR) return resolve(env.AGENT_BRIDGE_STATE_DIR);
  const target = join(home, ".agent-bridge", "state");
  if (pathExists(target)) return target;
  const legacy = [
    env.APPDATA && join(env.APPDATA, "agent-bridge", "state"),
    join(home, ".agent-bridge", "agent-bridge", "state"),
  ].filter((path): path is string => !!path && pathExists(path));
  return legacy.length === 1 ? legacy[0] : target;
}

export async function migrateLegacyStateDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<string> {
  if (env.AGENT_BRIDGE_STATE_DIR) return resolve(env.AGENT_BRIDGE_STATE_DIR);
  const target = join(home, ".agent-bridge", "state");
  const candidates = [...new Set([
    env.APPDATA && join(env.APPDATA, "agent-bridge", "state"),
    join(home, ".agent-bridge", "agent-bridge", "state"),
  ].filter((path): path is string => !!path && resolve(path) !== resolve(target) && pathExists(path)))];
  if (!candidates.length) return target;
  if (candidates.length > 1 || pathExists(target)) throw new Error(`新旧后台状态目录同时存在，已保留全部数据，请先整理后重试：${[...candidates, ...(pathExists(target) ? [target] : [])].join("；")}`);
  if (!await moveDirectory(candidates[0], target)) {
    console.warn(`旧后台状态目录暂时无法移动，本次沿用旧目录，下次启动自动重试：${candidates[0]}`);
    return candidates[0];
  }
  for (const parent of [dirname(candidates[0]), dirname(dirname(candidates[0]))]) {
    if (parent === resolve(home) || parent === resolve(join(home, ".agent-bridge"))) continue;
    try { await rmdir(parent); } catch { /* 仅清理由迁移留下的空父目录。 */ }
  }
  return target;
}

export async function migrateLegacyUserConfig(home = homedir()): Promise<void> {
  const legacy = join(home, ".mab"), target = join(home, ".agent-bridge");
  let entries: Array<import("node:fs").Dirent<string>>;
  try {
    const legacyInfo = await lstat(legacy);
    if (!legacyInfo.isDirectory() || legacyInfo.isSymbolicLink()) throw new Error(`旧安装配置路径不是普通目录，未迁移：${legacy}`);
    entries = await readdir(legacy, { withFileTypes: true });
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (pathExists(target)) {
    const targetInfo = await lstat(target);
    if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) throw new Error(`新安装配置路径不是普通目录，未迁移：${target}`);
  }
  await mkdir(target, { recursive: true });
  for (const entry of entries) {
    const source = join(legacy, entry.name), destination = join(target, entry.name);
    if (!pathExists(destination)) { await movePath(source, destination); continue; }
    if (entry.isFile() && (await lstat(destination)).isFile() && (await readFile(source)).equals(await readFile(destination))) {
      await rm(source, { force: true });
      continue;
    }
    const backupRoot = join(target, "migration-conflicts", "legacy-mab");
    await mkdir(backupRoot, { recursive: true });
    const backup = join(backupRoot, entry.name);
    await movePath(source, pathExists(backup) ? `${backup}.${randomUUID()}` : backup);
  }
  // 旧目录删除失败时不能报告迁移成功，否则后续启动仍可能读到旧配置。
  await rmdir(legacy);
}

async function moveDirectory(source: string, target: string): Promise<boolean> {
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) throw new Error(`旧后台状态路径不是普通目录，未迁移：${source}`);
  await mkdir(dirname(target), { recursive: true });
  try { await rename(source, target); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EBUSY") return false;
    if (code !== "EXDEV") throw error;
  }
  const temporary = `${target}.migration-${randomUUID()}`;
  try {
    await cp(source, temporary, { recursive: true, errorOnExist: true, force: false });
    await rename(temporary, target);
  } catch (error) {
    try { await rm(temporary, { recursive: true, force: true }); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `状态目录迁移临时副本清理失败：${temporary}`); }
    throw error;
  }
  await rm(source, { recursive: true });
  return true;
}

async function movePath(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  try { await rename(source, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const info = await lstat(source);
    if (info.isDirectory() && !info.isSymbolicLink()) await cp(source, target, { recursive: true, errorOnExist: true, force: false });
    else if (info.isSymbolicLink()) throw new Error(`旧安装配置位于不同磁盘且为链接，未自动迁移：${source}`);
    else await cp(source, target, { errorOnExist: true, force: false });
    await rm(source, { recursive: info.isDirectory(), force: false });
  }
}

function pathExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

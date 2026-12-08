import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, rename, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function isForeignIdentityPath(value: string): boolean {
  const contains = (path: string) => path.split(/[\\/]+/).some(part => part.toLowerCase() === ".evolcore");
  let path = resolve(value);
  if (contains(path)) return true;
  // 尚未创建的子目录也必须核对已有父目录的真实位置，覆盖 Windows 目录联接。
  while (true) {
    try { return contains(realpathSync(path)); }
    catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const parent = dirname(path);
      if (parent === path) return false;
      path = parent;
    }
  }
}

export function assertIndependentAunPath(path: string): void {
  if (isForeignIdentityPath(path)) throw new Error("AUN 必须使用独立身份目录");
}

export function resolveAunHome(configured?: string, home = homedir()): string {
  const fallback = join(home, ".agent-bridge", "aun");
  const candidate = configured?.trim() || process.env.AUN_HOME?.trim() || fallback;
  const legacyDefault = join(home, "agent-bridge", "aun");
  const selected = resolve(candidate) === resolve(legacyDefault) ? fallback : candidate;
  const root = resolve(isForeignIdentityPath(selected) ? fallback : selected);
  assertIndependentAunPath(root);
  return root;
}

export async function migrateLegacyAunHome(target: string, home = homedir()): Promise<boolean> {
  const legacy = join(home, "agent-bridge", "aun");
  if (resolve(target) !== resolve(home, ".agent-bridge", "aun") || !existsSync(legacy)) return false;
  const sourceInfo = await lstat(legacy);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) throw new Error(`旧 AUN 身份目录不是普通目录，未迁移：${legacy}`);
  if (existsSync(target)) throw new Error(`新旧 AUN 身份目录同时存在，已保留全部身份数据，请先整理后重试：${legacy}；${target}`);
  await mkdir(dirname(target), { recursive: true });
  await rename(legacy, target);
  try { await rmdir(dirname(legacy)); } catch { /* 旧父目录含有其它数据时保留。 */ }
  return true;
}

export async function migrateAunHome(config: Record<string, unknown>, createdAids: Iterable<string>, home = homedir()): Promise<{ path: string; changed: boolean }> {
  const candidate = (config.aun_path as string | undefined)?.trim() || process.env.AUN_HOME?.trim();
  const path = resolveAunHome(candidate, home);
  const legacy = join(home, "agent-bridge", "aun");
  const configuredLegacy = !!candidate && resolve(candidate) === resolve(legacy);
  // 显式选择其它身份库时，不顺带迁移无人使用的旧默认库。
  const movedDefault = (!candidate || configuredLegacy) && await migrateLegacyAunHome(path, home);
  const foreign = !!candidate && isForeignIdentityPath(candidate);
  if (foreign) {
    const migrated = await migrateOwnedAunIdentities(candidate!, path, createdAids);
    config.owner_watch_aids = (config.owner_watch_aids as string[] | undefined)?.filter(aid => migrated.includes(aid)) ?? [];
  }
  if (movedDefault || configuredLegacy || foreign) config.aun_path = path;
  if (typeof config.root_ca_path === "string" && config.root_ca_path) {
    if (isForeignIdentityPath(config.root_ca_path)) delete config.root_ca_path;
    else if (movedDefault || configuredLegacy) {
      const suffix = relative(resolve(legacy), resolve(config.root_ca_path));
      if (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)) config.root_ca_path = join(path, suffix);
    }
  }
  return { path, changed: Boolean(movedDefault || configuredLegacy || foreign) };
}

export async function migrateOwnedAunIdentities(sourceValue: string, targetValue: string, createdAids: Iterable<string>): Promise<string[]> {
  if (!isForeignIdentityPath(sourceValue)) return [];
  const target = resolve(targetValue), targetAids = join(target, "AIDs");
  assertIndependentAunStore(target);
  const aids = [...new Set(createdAids)].filter(aid => /^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$/.test(aid));
  let source: string;
  try { source = realpathSync(sourceValue); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return aids.filter(aid => {
      try { return lstatSync(join(targetAids, aid)).isDirectory(); }
      catch { return false; }
    });
  }
  const sourceAids = join(source, "AIDs");
  let sourceRootExists = false;
  try {
    const info = await lstat(sourceAids);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`旧 AUN 身份列表不是普通目录，未迁移：${sourceAids}`);
    sourceRootExists = true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }

  const moves: { from: string; to: string }[] = [];
  for (const aid of aids) {
    const from = join(sourceAids, aid), to = join(targetAids, aid);
    let sourceInfo;
    try { sourceInfo = await lstat(from); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) throw new Error(`AID 身份目录不是普通目录，未迁移：${from}`);
    assertNoIdentityLinks(from);
    if (existsSync(to)) throw new Error(`新旧 AID 身份目录冲突，已保留两份数据：${from}；${to}`);
    moves.push({ from, to });
  }

  if (moves.length) {
    await mkdir(targetAids, { recursive: true });
    if (statSync(sourceAids).dev !== statSync(targetAids).dev) {
      throw new Error(`AID 身份目录与新目录不在同一磁盘，原身份已保留：${sourceAids}`);
    }
    for (const { from, to } of moves) {
      try { await rename(from, to); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EXDEV") throw new Error(`AID 身份目录与新目录不在同一磁盘，原身份已保留：${from}`);
        throw error;
      }
    }
  }

  if (sourceRootExists) try { await rmdir(sourceAids); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return aids.filter(aid => {
    try { return lstatSync(join(targetAids, aid)).isDirectory(); }
    catch { return false; }
  });
}

function assertNoIdentityLinks(root: string): void {
  const info = lstatSync(root);
  if (info.isSymbolicLink()) throw new Error(`AID 身份内容包含链接，未迁移：${root}`);
  if (!info.isDirectory()) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const child = join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`AID 身份内容包含链接，未迁移：${child}`);
    if (entry.isDirectory()) assertNoIdentityLinks(child);
  }
}

export function assertIndependentAunStore(root: string): void {
  const visited = new Set<string>();
  const inspect = (path: string): void => {
    assertIndependentAunPath(path);
    let actual: string;
    try { actual = realpathSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (visited.has(actual)) return;
    visited.add(actual);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isSymbolicLink()) {
        assertIndependentAunPath(child);
        if (statSync(child).isDirectory()) inspect(child);
      } else if (entry.isDirectory()) inspect(child);
    }
  };
  inspect(root);
}

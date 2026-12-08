import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
  const fallback = join(home, "agent-bridge", "aun");
  const candidate = configured?.trim() || process.env.AUN_HOME?.trim() || fallback;
  const root = resolve(isForeignIdentityPath(candidate) ? fallback : candidate);
  assertIndependentAunPath(root);
  return root;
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

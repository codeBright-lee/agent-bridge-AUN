import { readdir, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export async function listExistingAids(aunRoot?: string): Promise<string[]> {
  const root = resolve(aunRoot ?? process.env.EVOLCORE_HOME ?? join(homedir(), ".evolcore"), "AIDs");
  let names: string[];
  try { names = await readdir(root); } catch { return []; }
  const available = await Promise.all(names.filter((name) => /^[a-zA-Z0-9.-]+$/.test(name)).map(async (name) => {
    try { await access(join(root, name, "private", "key.json")); return name; } catch { return undefined; }
  }));
  return available.filter((name): name is string => Boolean(name)).sort();
}

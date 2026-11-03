import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { parseDocument } from "yaml";

export const MAX_BODY = 16 * 1024;
export const MAX_REFERENCE = 32 * 1024;
export const MAX_SKILL = 256 * 1024;
export const MAX_REFERENCES = 8;

export function skillName(name: unknown): asserts name is string {
  if (typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error("技能名称须为最多 64 个小写英文、数字及连字符");
}

export function metadata(content: string): { name: string; description: string } {
  if (typeof content !== "string" || Buffer.byteLength(content) > MAX_BODY) throw new Error("技能正文大小超过上限");
  const front = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!front) throw new Error("技能缺少 YAML 元数据");
  let data: unknown;
  try {
    const document = parseDocument(front[1], { uniqueKeys: true });
    if (document.errors.length) throw new Error();
    data = document.toJS({ maxAliasCount: 32 });
  } catch { throw new Error("技能 YAML 元数据无效"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("技能元数据无效");
  const value = data as Record<string, unknown>;
  skillName(value.name);
  if (typeof value.description !== "string" || !value.description.trim() || value.description.length > 4096) throw new Error("技能描述无效");
  return { name: value.name, description: value.description.trim() };
}

export function referencePath(path: string): void {
  // 完整存储路径还需预留 skills/<name>/previous 三段。
  if (typeof path !== "string" || path.length > 512 || path.includes("\\") || /[\x00-\x1f:]/.test(path) || !/^references\/(?:[^/]+\/)*[^/]+\.[mM][dD]$/.test(path) || path.split("/").some(part => part === "." || part === "..") || path.split("/").length > 5) throw new Error("只允许 references 目录内的 Markdown 引用路径");
}

export function validateFiles(content: string, references: Record<string, string>): void {
  metadata(content);
  if (!references || typeof references !== "object" || Array.isArray(references) || Object.keys(references).length > MAX_REFERENCES) throw new Error("技能引用数量超过上限");
  let total = Buffer.byteLength(content);
  for (const [path, text] of Object.entries(references)) {
    referencePath(path);
    if (typeof text !== "string" || Buffer.byteLength(text) > MAX_REFERENCE) throw new Error("技能引用大小超过上限");
    total += Buffer.byteLength(text);
  }
  if (total > MAX_SKILL) throw new Error("技能总容量超过上限");
}

export async function boundedEntries(path: string, maximum = 1024): Promise<Array<{ name: string; directory: boolean; file: boolean }>> {
  const entries: Array<{ name: string; directory: boolean; file: boolean }> = [];
  const directory = await opendir(path);
  for await (const entry of directory) {
    if (entries.length >= maximum) throw new Error("共享目录扫描条目超过上限");
    entries.push({ name: entry.name, directory: entry.isDirectory(), file: entry.isFile() });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

export async function regularFile(root: string, path: string): Promise<number> {
  const suffix = relative(root, path);
  if (!suffix || suffix.startsWith(`..${sep}`) || suffix === ".." || isAbsolute(suffix)) throw new Error("技能引用路径越界");
  let current = root;
  for (const part of suffix.split(sep)) {
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new Error("技能路径不允许符号链接");
  }
  const actual = await realpath(path);
  const realSuffix = relative(root, actual);
  if (realSuffix.startsWith(`..${sep}`) || realSuffix === ".." || isAbsolute(realSuffix)) throw new Error("技能引用路径越界");
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error("技能路径不是普通文件");
  return stat.size;
}

export async function readSharedFile(root: string, path: string, maximum: number): Promise<string> {
  if (await regularFile(root, path) > maximum) throw new Error("技能文件大小超过上限");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maximum) throw new Error("技能文件大小超过上限");
    await regularFile(root, path);
    const current = await lstat(path);
    if (current.dev !== opened.dev || current.ino !== opened.ino) throw new Error("技能文件在读取时发生变化");
    const bytes = Buffer.alloc(maximum + 1);
    const result = await handle.read(bytes, 0, maximum + 1, 0);
    if (result.bytesRead > maximum) throw new Error("技能文件大小超过上限");
    return bytes.subarray(0, result.bytesRead).toString("utf8");
  } finally { await handle.close(); }
}

export async function readSharedSkill(roots: string[], name: string): Promise<{ name: string; content: string; references: Record<string, string> }> {
  skillName(name);
  const matches: Array<{ root: string; path: string; content: string }> = [];
  const seenRoots = new Set<string>();
  for (const configured of roots) {
    let root: string;
    try { root = await realpath(configured); } catch { continue; }
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    let scanned = 0;
    const scan = async (path: string, classified: boolean): Promise<void> => {
      if (++scanned > 4096) throw new Error("技能目录扫描超过上限");
      let children: Awaited<ReturnType<typeof boundedEntries>>;
      try { children = await boundedEntries(path); }
      catch { throw new Error("共享技能目录不可读取或超过扫描上限"); }
      const document = children.find(child => child.name === "SKILL.md");
      if (document) {
        try {
          if (!document.file) throw new Error();
          const content = await readSharedFile(root, join(path, "SKILL.md"), MAX_BODY);
          const info = metadata(content);
          if (info.name === name && basename(path) === name) matches.push({ root, path, content });
          else if (basename(path) === name) throw new Error();
        } catch { if (basename(path) === name) throw new Error("共享技能内容损坏或格式无效"); }
      } else if (!classified) {
        for (const child of children.filter(item => item.directory)) await scan(join(path, child.name), true);
      }
    };
    let children: Awaited<ReturnType<typeof boundedEntries>>;
    try { children = await boundedEntries(root); }
    catch { throw new Error("共享技能目录不可读取或超过扫描上限"); }
    for (const child of children.filter(item => item.directory)) await scan(join(root, child.name), false);
  }
  if (!matches.length) throw new Error("共享技能不存在或内容无效");
  if (matches.length > 1) throw new Error("共享技能名称存在歧义，请管理员处理重名技能");
  const skill = matches[0];
  const references: Record<string, string> = {};
  let total = Buffer.byteLength(skill.content);
  let scanned = 0;
  const scanReferences = async (relativePath: string): Promise<void> => {
    let children: Awaited<ReturnType<typeof boundedEntries>>;
    try { children = await boundedEntries(join(skill.path, relativePath), 64); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("技能引用目录不可读取或超过扫描上限");
    }
    for (const child of children) {
      if (++scanned > 64) throw new Error("技能引用目录扫描超过上限");
      const path = `${relativePath}/${child.name}`;
      if (child.directory) { if (path.split("/").length < 8) await scanReferences(path); continue; }
      try { referencePath(path); } catch { continue; }
      if (!child.file) continue;
      const size = await regularFile(skill.root, join(skill.path, path));
      if (size > MAX_REFERENCE || Object.keys(references).length >= MAX_REFERENCES || total + size > MAX_SKILL) throw new Error("技能引用容量超过上限");
      references[path] = await readSharedFile(skill.root, join(skill.path, path), MAX_REFERENCE);
      total += size;
    }
  };
  await scanReferences("references");
  validateFiles(skill.content, references);
  return { name, content: skill.content, references };
}

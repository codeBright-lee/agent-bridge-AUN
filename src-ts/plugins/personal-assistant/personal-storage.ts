import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface PersonalCaller { channel: "aun"; peerId: string }

const MAX_BYTES = 256 * 1024 * 1024;
const queues = new Map<string, Promise<unknown>>();

export class PersonalStorage {
  private readonly userId: string;

  constructor(private readonly dataDir: string, caller: PersonalCaller, private readonly authorize: () => Promise<unknown>) {
    if (caller.channel !== "aun" || typeof caller.peerId !== "string" || !caller.peerId) throw new Error("个人资料调用者无效");
    this.userId = createHash("sha256").update(caller.channel + "\0" + caller.peerId).digest("hex");
  }

  read(path: string, maxBytes = MAX_BYTES): Promise<string | undefined> {
    return this.access(async root => {
      const target = await this.target(root, path);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_BYTES) throw new Error("个人资料大小限制无效");
      return readText(target, maxBytes);
    });
  }

  list(path: string): Promise<Array<{ name: string; directory: boolean }>> {
    return this.access(async root => {
      const target = await this.target(root, path, true);
      const info = await metadata(target);
      if (!info) return [];
      if (!info.isDirectory()) throw new Error("个人资料路径不是目录");
      const entries = await readdir(target, { withFileTypes: true });
      if (entries.length > 4096) throw new Error("个人资料目录条目过多");
      for (const entry of entries) if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new Error("个人资料不允许符号链接或特殊文件");
      return entries.map(entry => ({ name: entry.name, directory: entry.isDirectory() })).sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  update<T>(path: string, build: (current: string | undefined) => { content: string; result: T }): Promise<T> {
    return this.access(async (root, base) => {
      const target = await this.target(root, path);
      const current = await readText(target, MAX_BYTES);
      const next = build(current);
      if (typeof next.content !== "string") throw new Error("个人资料内容无效");
      const size = Buffer.byteLength(next.content);
      await this.capacity(base, root, size - Buffer.byteLength(current ?? ""));
      await this.ensureDirectories(base, dirname(target));
      const temporary = join(dirname(target), ".personal-" + randomUUID() + ".tmp");
      try {
        await writeText(temporary, next.content);
        await this.authorize();
        await this.target(root, path);
        await rename(temporary, target);
        return next.result;
      } finally { await rm(temporary, { force: true }); }
    });
  }

  replaceDirectory<T>(path: string, build: (current: Readonly<Record<string, string>>) => { files: Record<string, string>; result: T }): Promise<T> {
    return this.access(async (root, base) => {
      const target = await this.target(root, path);
      const info = await metadata(target);
      if (info && !info.isDirectory()) throw new Error("个人资料路径不是目录");
      const current: Record<string, string> = Object.create(null);
      let currentBytes = 0;
      await walk(target, async (file, name, size) => {
        if ((currentBytes += size) > MAX_BYTES) throw new Error("个人资料目录大小超过限制");
        current[name] = (await readText(file, MAX_BYTES))!;
      });
      const next = build(Object.freeze(current));
      if (!next.files || typeof next.files !== "object" || Array.isArray(next.files)) throw new Error("个人资料目录内容无效");
      const names = Object.keys(next.files).sort();
      if (names.length > 4096) throw new Error("个人资料目录条目过多");
      let size = 0;
      for (const name of names) {
        validatePath(name);
        if (typeof next.files[name] !== "string" || names.some(other => name.startsWith(other + "/"))) throw new Error("个人资料目录路径冲突");
        size += Buffer.byteLength(next.files[name]);
      }
      const oldSize = Object.values(current).reduce((total, content) => total + Buffer.byteLength(content), 0);
      await this.capacity(base, root, size - oldSize);
      await this.ensureDirectories(base, dirname(target));
      const staging = join(dirname(target), ".personal-" + randomUUID() + ".tmp");
      const backup = staging + ".old";
      let moved = false;
      try {
        await mkdir(staging, { mode: 0o700 });
        for (const name of names) {
          const file = join(staging, name);
          await this.ensureDirectories(base, dirname(file));
          await writeText(file, next.files[name]);
        }
        await this.authorize();
        await this.target(root, path);
        // shortcut: 双重命名仅处理进程内失败，多进程写入或强杀恢复需升级为带日志的发布协议。
        if (await metadata(target)) { await rename(target, backup); moved = true; }
        try {
          await this.authorize();
          await rename(staging, target);
        }
        catch (error) { if (moved) { await rename(backup, target); moved = false; } throw error; }
        if (moved) { await rm(backup, { recursive: true }).catch(() => undefined); moved = false; }
        return next.result;
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        // 回滚失败时保留备份，不删除唯一旧资料。
      }
    });
  }

  private async access<T>(operation: (root: string, base: string) => Promise<T>): Promise<T> {
    await this.authorize();
    await mkdir(resolve(this.dataDir), { recursive: true, mode: 0o700 });
    const base = await realpath(resolve(this.dataDir));
    const previous = queues.get(base) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      await this.authorize();
      return operation(join(base, "users", this.userId), base);
    });
    queues.set(base, task);
    try { return await task; }
    finally { if (queues.get(base) === task) queues.delete(base); }
  }

  private async target(root: string, path: string, allowRoot = false): Promise<string> {
    validatePath(path, allowRoot);
    const target = path ? join(root, path) : root;
    const base = dirname(dirname(root));
    const parts = relative(base, target).split(sep);
    let cursor = base;
    for (const part of parts) {
      cursor = join(cursor, part);
      const info = await metadata(cursor);
      if (!info) continue;
      if (info.isSymbolicLink()) throw new Error("个人资料路径不允许符号链接");
      if (!info.isDirectory() && (cursor !== target || cursor === root)) throw new Error("个人资料路径不是目录");
      const actual = await realpath(cursor);
      if (actual !== base && !actual.startsWith(base + sep)) throw new Error("个人资料路径越界");
    }
    return target;
  }

  private async ensureDirectories(base: string, path: string): Promise<void> {
    let cursor = base;
    for (const part of relative(base, path).split(sep)) {
      if (!part) continue;
      cursor = join(cursor, part);
      try { await mkdir(cursor, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const info = await lstat(cursor);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("个人资料目录不允许符号链接");
      await chmod(cursor, 0o700);
    }
  }

  private async capacity(base: string, root: string, increase: number): Promise<void> {
    const users = join(base, "users");
    const info = await metadata(users);
    if (info?.isSymbolicLink() || (info && !info.isDirectory())) throw new Error("个人资料用户目录无效");
    const entries = info ? await readdir(users, { withFileTypes: true }) : [];
    if (entries.length > 512 || (!await metadata(root) && entries.length >= 512)) throw new Error("个人资料用户数量超过512限制");
    let total = 0;
    // 每用户独立计数；50技能×2版本×10文件及其父目录远低于10万节点。
    for (const entry of entries) {
      if (!entry.isDirectory()) throw new Error("个人资料用户目录无效");
      await walk(join(users, entry.name), async (_file, _name, size) => { total += size; });
    }
    if (total + increase > MAX_BYTES) throw new Error("个人资料容量超过256MiB限制");
  }
}

function validatePath(path: string, allowRoot = false): void {
  if (typeof path !== "string" || ((!path && !allowRoot) || path.length > 2048 || /[\\:\x00-\x1f]/.test(path))) throw new Error("个人资料路径无效");
  if (!path && allowRoot) return;
  const parts = path.split("/");
  if (parts.length > 8 || parts.some(part => !part || part === "." || part === ".." || part.length > 128 || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error("个人资料路径无效");
}

async function metadata(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

async function readText(path: string, maxBytes: number): Promise<string | undefined> {
  const info = await metadata(path);
  if (!info) return undefined;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("个人资料路径不允许符号链接或目录");
  if (info.size > maxBytes) throw new Error("个人资料文件大小超过限制");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if ((await handle.stat()).size > maxBytes) throw new Error("个人资料文件大小超过限制");
    const content = await handle.readFile();
    if (content.length > maxBytes) throw new Error("个人资料文件大小超过限制");
    return content.toString("utf8");
  } finally { await handle.close(); }
}

async function writeText(path: string, content: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try { await handle.writeFile(content, "utf8"); await handle.sync(); }
  finally { await handle.close(); }
}

async function walk(root: string, visit: (file: string, name: string, size: number) => Promise<void>): Promise<void> {
  let count = 0;
  async function scan(path: string, name: string, depth: number): Promise<void> {
    if (++count > 100_000 || depth > 16) throw new Error("个人资料目录超过扫描限制");
    const info = await metadata(path);
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error("个人资料目录不允许符号链接");
    if (info.isFile()) { await visit(path, name, info.size); return; }
    if (!info.isDirectory()) throw new Error("个人资料不允许特殊文件");
    for (const entry of await readdir(path)) await scan(join(path, entry), name ? name + "/" + entry : entry, depth + 1);
  }
  await scan(root, "", 0);
}

import { createHash } from "node:crypto";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { PersonalStorage } from "./personal-storage";
import { boundedEntries, MAX_BODY, MAX_REFERENCE, MAX_REFERENCES, MAX_SKILL, metadata, readSharedFile, referencePath, regularFile, skillName, validateFiles } from "./skill-files";

export interface SkillSummary {
  id: string; name: string; description: string; source: "personal" | "shared";
  state: "draft" | "active" | "disabled"; revision: number; verified: boolean;
}
export interface SkillSaveInput { name: string; content: string; references?: Record<string, string>; revision?: number }
export interface SkillEvidence { sessionId: string; source: "user" | "agent"; activate: boolean; verified: boolean }
export interface SkillDocument extends SkillSummary { content: string; references: string[] }
interface SkillMeta { state: SkillSummary["state"]; revision: number; verified: boolean; source: SkillEvidence["source"]; sessionId: string; createdAt: string; updatedAt: string }
interface IndexedSkill { summary: SkillSummary; path: string; root?: string }
type Options = { readDirs: string[]; shareDir?: string; enabled: boolean; learnMode: "draft" | "auto" | "off" };

function parseMeta(text: string | undefined): SkillMeta {
  try {
    const data = JSON.parse(text ?? "");
    if (!data || !["draft", "active", "disabled"].includes(data.state) || !Number.isSafeInteger(data.revision) || data.revision < 1 || typeof data.verified !== "boolean" || !["user", "agent"].includes(data.source) || typeof data.sessionId !== "string" || !data.sessionId || typeof data.createdAt !== "string" || !Number.isFinite(Date.parse(data.createdAt)) || typeof data.updatedAt !== "string" || !Number.isFinite(Date.parse(data.updatedAt))) throw new Error();
    return { state: data.state, revision: data.revision, verified: data.verified, source: data.source, sessionId: data.sessionId, createdAt: data.createdAt, updatedAt: data.updatedAt };
  } catch { throw new Error("个人技能元数据损坏"); }
}

function summarize(name: string, content: string, meta: SkillMeta): SkillSummary {
  const info = metadata(content);
  if (info.name !== name) throw new Error("技能名称与目录不一致");
  return { id: `personal/${name}`, ...info, source: "personal", state: meta.state, revision: meta.revision, verified: meta.verified };
}

function parseDisabled(text: string | undefined): string[] {
  if (text === undefined) return [];
  try {
    const value = JSON.parse(text);
    if (value.version !== 1 || !Array.isArray(value.disabled) || value.disabled.length > 4096 || !value.disabled.every((id: unknown) => typeof id === "string" && /^shared\/[a-f0-9]{16}\/[a-z0-9-]{1,64}$/.test(id))) throw new Error();
    return value.disabled;
  } catch { throw new Error("共享技能停用记录损坏"); }
}

export class SkillStore {
  private readonly options: Options;
  private warnings: string[] = [];

  constructor(private readonly storage: PersonalStorage, options: Options) {
    if (!Array.isArray(options.readDirs) || options.readDirs.length > 8 || options.readDirs.some(dir => typeof dir !== "string" || !dir.trim() || dir.includes("\0") || !isAbsolute(dir) || normalize(dir) !== dir)) throw new Error("技能共享目录须为规范绝对路径且最多 8 个");
    if (options.shareDir !== undefined && (typeof options.shareDir !== "string" || !options.shareDir.trim() || options.shareDir.includes("\0") || !isAbsolute(options.shareDir) || normalize(options.shareDir) !== options.shareDir)) throw new Error("技能分享目录须为规范绝对路径");
    if (typeof options.enabled !== "boolean" || !["draft", "auto", "off"].includes(options.learnMode)) throw new Error("技能配置无效");
    this.options = { ...options, readDirs: [...options.readDirs] };
  }

  async list(query?: string): Promise<SkillSummary[]> {
    const entries = await this.index();
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.summary.id, (counts.get(entry.summary.id) ?? 0) + 1);
    const search = query?.toLocaleLowerCase();
    return entries.filter(entry => counts.get(entry.summary.id) === 1 && (!search || `${entry.summary.name} ${entry.summary.description} ${entry.summary.id}`.toLocaleLowerCase().includes(search))).map(entry => ({ ...entry.summary })).sort((a, b) => a.id.localeCompare(b.id));
  }

  async read(id: string, file = "SKILL.md"): Promise<SkillDocument> {
    if (file !== "SKILL.md") referencePath(file);
    const entry = await this.resolve(id);
    const references = await this.references(entry);
    if (file !== "SKILL.md" && !references.includes(file)) throw new Error("技能引用不存在或路径不允许");
    const content = entry.root
      ? await readSharedFile(entry.root, join(entry.path, file), file === "SKILL.md" ? MAX_BODY : MAX_REFERENCE)
      : await this.storage.read(`${entry.path}/${file}`, file === "SKILL.md" ? MAX_BODY : MAX_REFERENCE);
    if (content === undefined) throw new Error("技能文件不存在");
    return { ...entry.summary, content, references };
  }

  async save(input: SkillSaveInput, evidence: SkillEvidence): Promise<SkillSummary> {
    this.enabled();
    skillName(input.name);
    const info = metadata(input.content);
    if (info.name !== input.name) throw new Error("技能名称与元数据不一致");
    const references = input.references ?? {};
    validateFiles(input.content, references);
    if (!evidence || !["user", "agent"].includes(evidence.source) || typeof evidence.sessionId !== "string" || !evidence.sessionId || evidence.sessionId.length > 256 || typeof evidence.activate !== "boolean" || typeof evidence.verified !== "boolean") throw new Error("技能保存依据无效");
    if (evidence.source === "agent" && this.options.learnMode === "off") throw new Error("自动学习已关闭");
    const state: SkillSummary["state"] = evidence.source === "user" ? (evidence.activate ? "active" : "draft") : (this.options.learnMode === "auto" && evidence.verified ? "active" : "draft");
    return this.storage.replaceDirectory("skills", current => {
      const prefix = `${input.name}/`;
      const old = current[`${prefix}SKILL.md`];
      const previous = old === undefined ? undefined : parseMeta(current[`${prefix}meta.json`]);
      if (previous ? input.revision !== previous.revision : input.revision !== undefined) throw new Error("技能修订号冲突，请重新读取");
      const names = new Set(Object.keys(current).map(path => path.split("/")[0]));
      if (!names.has(input.name) && names.size >= 50) throw new Error("个人技能数量超过 50 个上限");
      const now = new Date().toISOString();
      const meta: SkillMeta = { state, revision: (previous?.revision ?? 0) + 1, verified: evidence.verified, source: evidence.source, sessionId: evidence.sessionId, createdAt: previous?.createdAt ?? now, updatedAt: now };
      const files = this.replaceSkill(current, input.name, { "SKILL.md": input.content, "meta.json": JSON.stringify(meta), ...references });
      return { files, result: summarize(input.name, input.content, meta) };
    });
  }

  async share(id: string, authorize: () => Promise<unknown> = async () => undefined): Promise<{ shared: string }> {
    this.enabled();
    await authorize();
    if (!this.options.shareDir) throw new Error("尚未配置技能分享目录");
    const entry = await this.resolve(id);
    if (entry.summary.source !== "personal") throw new Error("只有个人技能可以分享");
    const skill = await this.read(entry.summary.id);
    const root = await realpath(this.options.shareDir).catch(() => { throw new Error("技能分享目录不可访问"); });
    const target = join(root, skill.name);
    let created = false;
    try {
      const references: Record<string, string> = {};
      for (const path of skill.references) {
        const content = await this.storage.read(`${entry.path}/${path}`, MAX_REFERENCE);
        if (content === undefined) throw new Error("技能引用不存在");
        references[path] = content;
      }
      const current = parseMeta(await this.storage.read(`${entry.path}/meta.json`, 4096));
      if (current.revision !== skill.revision) throw new Error("技能已更新，请重新读取后分享");
      validateFiles(skill.content, references);
      await authorize();
      await mkdir(target, { mode: 0o700 });
      created = true;
      for (const [path, content] of Object.entries(references)) {
        await authorize();
        const destination = join(target, path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, content, { flag: "wx", mode: 0o600 });
      }
      await authorize();
      const temporary = join(target, ".SKILL.md.tmp");
      await writeFile(temporary, skill.content, { flag: "wx", mode: 0o600 });
      await authorize();
      // 正文最后发布，让读取者只发现引用已经就绪的完整技能。
      await rename(temporary, join(target, "SKILL.md"));
      await authorize();
      return { shared: skill.name };
    } catch (error) {
      if (created) await rm(target, { recursive: true, force: true }).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("技能分享目录中已存在同名技能，请管理员先处理后重试");
      throw error;
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<SkillSummary> {
    const entry = await this.resolve(id);
    if (typeof enabled !== "boolean") throw new Error("技能启用状态无效");
    if (entry.summary.source === "shared") {
      await this.storage.update("skills-state.json", current => {
        const disabled = new Set(parseDisabled(current));
        if (enabled) disabled.delete(entry.summary.id); else disabled.add(entry.summary.id);
        return { content: JSON.stringify({ version: 1, disabled: [...disabled].sort() }), result: undefined };
      });
      return { ...entry.summary, state: enabled ? "active" : "disabled" };
    }
    return this.storage.replaceDirectory("skills", current => {
      const prefix = `${entry.summary.name}/`;
      const meta = parseMeta(current[`${prefix}meta.json`]);
      const state = enabled ? "active" : "disabled";
      if (meta.state !== state) { meta.state = state; meta.revision++; meta.updatedAt = new Date().toISOString(); }
      const content = current[`${prefix}SKILL.md`];
      return { files: { ...current, [`${prefix}meta.json`]: JSON.stringify(meta) }, result: summarize(entry.summary.name, content, meta) };
    });
  }

  async restore(id: string): Promise<SkillSummary> {
    const entry = await this.resolve(id);
    if (entry.summary.source !== "personal") throw new Error("共享技能只读，不能恢复");
    return this.storage.replaceDirectory("skills", current => {
      const prefix = `${entry.summary.name}/`;
      const oldPrefix = `${prefix}previous/`;
      const meta = parseMeta(current[`${prefix}meta.json`]);
      const restoredMeta = parseMeta(current[`${oldPrefix}meta.json`]);
      const restored: Record<string, string> = {};
      for (const [path, text] of Object.entries(current)) if (path.startsWith(oldPrefix)) restored[path.slice(oldPrefix.length)] = text;
      const content = restored["SKILL.md"];
      const references = Object.fromEntries(Object.entries(restored).filter(([path]) => path.startsWith("references/")));
      validateFiles(content, references);
      restoredMeta.revision = meta.revision + 1;
      restoredMeta.updatedAt = new Date().toISOString();
      restored["meta.json"] = JSON.stringify(restoredMeta);
      return { files: this.replaceSkill(current, entry.summary.name, restored), result: summarize(entry.summary.name, content, restoredMeta) };
    });
  }

  async reload(): Promise<void> { await this.index(); }

  diagnostics(): readonly string[] { return [...this.warnings]; }

  private enabled(): void { if (!this.options.enabled) throw new Error("技能功能已关闭"); }

  private replaceSkill(current: Readonly<Record<string, string>>, name: string, next: Record<string, string>): Record<string, string> {
    const prefix = `${name}/`;
    const files: Record<string, string> = {};
    for (const [path, text] of Object.entries(current)) {
      if (!path.startsWith(prefix)) files[path] = text;
      else if (!path.startsWith(`${prefix}previous/`)) files[`${prefix}previous/${path.slice(prefix.length)}`] = text;
    }
    for (const [path, text] of Object.entries(next)) files[`${prefix}${path}`] = text;
    return files;
  }

  private async resolve(id: string): Promise<IndexedSkill> {
    if (typeof id !== "string" || (!/^(?:personal\/[a-z0-9-]{1,64}|shared\/[a-f0-9]{16}\/[a-z0-9-]{1,64})$/.test(id) && !/^[a-z0-9-]{1,64}$/.test(id))) throw new Error("技能标识路径无效");
    const matches = (await this.index()).filter(entry => entry.summary.id === id || entry.summary.name === id);
    if (matches.length > 1) throw new Error("技能名称存在歧义或重名，请指定完整标识；同一共享目录内重名时需管理员删除或重命名其中一个");
    if (!matches.length) throw new Error("技能不存在、内容损坏或同名冲突被隐藏；请查看 warnings 或用完整标识读取");
    return matches[0];
  }

  private async index(): Promise<IndexedSkill[]> {
    this.warnings = [];
    this.enabled();
    const directories = await this.storage.list("skills");
    const disabled = new Set(parseDisabled(await this.storage.read("skills-state.json", 512 * 1024)));
    const entries: IndexedSkill[] = [];
    for (const directory of directories.filter(entry => entry.directory).slice(0, 50)) {
      let content: string | undefined;
      let meta: string | undefined;
      try { skillName(directory.name); } catch { this.warnings.push("个人技能名称无效，已跳过"); continue; }
      try {
        content = await this.storage.read(`skills/${directory.name}/SKILL.md`, MAX_BODY);
        meta = await this.storage.read(`skills/${directory.name}/meta.json`, 4096);
      } catch (error) {
        if (/个人资料文件大小超过限制|个人资料路径不允许符号链接|个人资料路径不是目录/.test(error instanceof Error ? error.message : "") || /^(?:ENOTDIR|EACCES|EPERM)$/.test((error as NodeJS.ErrnoException).code ?? "")) { this.warnings.push("个人技能文件不可用，已跳过"); continue; }
        throw error;
      }
      try { entries.push({ summary: summarize(directory.name, content ?? "", parseMeta(meta)), path: `skills/${directory.name}` }); } catch { this.warnings.push("个人技能内容或元数据无效，已跳过"); continue; }
    }
    const seen = new Set<string>();
    for (const configured of this.options.readDirs) {
      let root: string;
      try { root = await realpath(configured); } catch { this.warnings.push("共享目录不可访问，已跳过"); continue; }
      if (seen.has(root)) continue;
      seen.add(root);
      const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
      let count = 0;
      let bytes = 0;
      let scanned = 0;
      const scan = async (path: string, classified: boolean): Promise<void> => {
        if (++scanned > 4096) throw new Error("共享目录扫描数量超过上限");
        let children: Awaited<ReturnType<typeof boundedEntries>>;
        try { children = await boundedEntries(path); }
        catch (error) { if (/(?:ENOENT|ENOTDIR|EACCES|EPERM)/.test((error as NodeJS.ErrnoException).code ?? "")) { this.warnings.push("共享技能目录不可访问，已跳过"); return; } throw error; }
        const document = children.find(child => child.name === "SKILL.md");
        if (document) {
          if (!document.file) { this.warnings.push("共享技能文件不可用，已跳过"); return; }
          if (++count > 512) throw new Error("共享目录技能数量超过 512 个扫描上限");
          let size: number;
          try { size = await regularFile(root, join(path, "SKILL.md")); } catch { this.warnings.push("共享技能文件不可用，已跳过"); return; }
          bytes += size;
          if (bytes > 8 * 1024 * 1024) throw new Error("共享目录元数据容量超过 8 MiB 上限");
          try {
            const info = metadata(await readSharedFile(root, join(path, "SKILL.md"), MAX_BODY));
            const id = `shared/${hash}/${info.name}`;
            entries.push({ summary: { id, ...info, source: "shared", state: disabled.has(id) ? "disabled" : "active", revision: 0, verified: false }, path, root });
          } catch { this.warnings.push("共享技能内容或元数据无效，已跳过"); }
        } else if (!classified) for (const child of children.filter(child => child.directory)) await scan(join(path, child.name), true);
      };
      let children: Awaited<ReturnType<typeof boundedEntries>>;
      try { children = await boundedEntries(root); }
      catch (error) { if (/(?:ENOENT|ENOTDIR|EACCES|EPERM)/.test((error as NodeJS.ErrnoException).code ?? "")) { this.warnings.push("共享目录不可访问，已跳过"); continue; } throw error; }
      for (const child of children.filter(child => child.directory)) await scan(join(root, child.name), false);
    }
    // 同一共享根目录内出现同名技能时 ID 相同，无法用完整标识区分：从列表隐藏并给出诊断，由管理员删除或重命名重复项。
    const sharedNames = new Map<string, number>();
    for (const entry of entries) if (entry.summary.source === "shared") sharedNames.set(entry.summary.id, (sharedNames.get(entry.summary.id) ?? 0) + 1);
    for (const [id, count] of sharedNames) {
      if (count > 1) {
        this.warnings.push(`共享目录内存在 ${count} 个同名技能 ${id}，已从列表隐藏；请管理员删除或重命名其中一个`);
        entries.splice(0, entries.length, ...entries.filter(entry => entry.summary.id !== id));
      }
    }
    return entries;
  }

  private async references(entry: IndexedSkill): Promise<string[]> {
    const references: string[] = [];
    let scanned = 0;
    let total = entry.root ? await regularFile(entry.root, join(entry.path, "SKILL.md")) : Buffer.byteLength((await this.storage.read(`${entry.path}/SKILL.md`, MAX_BODY)) ?? "");
    const scan = async (relative: string): Promise<void> => {
      const children = entry.root
        ? await boundedEntries(join(entry.path, relative), 64).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; })
        : await this.storage.list(`${entry.path}/${relative}`);
      for (const child of children) {
        if (++scanned > 64) throw new Error("技能引用目录扫描超过上限");
        const path = `${relative}/${child.name}`;
        if (child.directory) { if (path.split("/").length < 8) await scan(path); continue; }
        try { referencePath(path); } catch { continue; }
        if (entry.root && !(child as { file?: boolean }).file) continue;
        const size = entry.root ? await regularFile(entry.root, join(entry.path, path)) : Buffer.byteLength((await this.storage.read(`${entry.path}/${path}`, MAX_REFERENCE)) ?? "");
        if (size > MAX_REFERENCE || references.length >= MAX_REFERENCES || total + size > MAX_SKILL) throw new Error("技能引用容量超过上限");
        total += size;
        references.push(path);
      }
    };
    await scan("references");
    return references.sort();
  }
}

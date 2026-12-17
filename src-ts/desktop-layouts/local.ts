import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import semver from "semver";
import { MAX_LAYOUT_PROFILE_BYTES, parseLayoutProfile, sha256, type LayoutIdentity, type LayoutProfile } from "./profile";
import type { CachedLayoutCandidate } from "./sync";

// 仅作本机来源标记，不代表远端身份、连接或发布授权。
export const LOCAL_LAYOUT_AID = "local.agentid.cn";

export class LocalDesktopLayouts {
  readonly path: string;
  constructor(dataDir: string) { this.path = join(dataDir, "desktop-layouts", "local.json"); }

  async exists(): Promise<boolean> {
    try { await stat(this.path); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }

  private async bytes(): Promise<Buffer | undefined> {
    try {
      const metadata = await stat(this.path);
      if (!metadata.isFile() || metadata.size > MAX_LAYOUT_PROFILE_BYTES) throw new Error("本机布局文件类型或大小无效");
      const bytes = await readFile(this.path);
      if (bytes.length > MAX_LAYOUT_PROFILE_BYTES) throw new Error("本机布局文件超过大小限制");
      return bytes;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  }

  async read(identity: LayoutIdentity, pluginVersion?: string): Promise<CachedLayoutCandidate | undefined> {
    const bytes = await this.bytes();
    if (!bytes) return;
    let profile: LayoutProfile;
    try { profile = parseLayoutProfile(bytes, LOCAL_LAYOUT_AID); }
    catch { return; } // 损坏候选不参与执行；重新采集时保留原始内容作为备份。
    if (profile.identity.pluginId !== identity.pluginId) throw new Error("本机布局属于其他插件");
    if (profile.identity.desktopVersion !== identity.desktopVersion || profile.identity.platform !== identity.platform
      || profile.identity.channel !== identity.channel || profile.identity.language !== identity.language) return;
    if (pluginVersion && !semver.gte(pluginVersion, profile.min_plugin_version)) throw new Error("本机布局要求更高的插件版本");
    return this.candidate(bytes, profile);
  }

  async save(profile: LayoutProfile, signal?: AbortSignal): Promise<CachedLayoutCandidate> {
    const bytes = Buffer.from(JSON.stringify(profile));
    profile = parseLayoutProfile(bytes, LOCAL_LAYOUT_AID);
    const previous = await this.bytes();
    const directory = dirname(this.path), temporary = `${this.path}.${randomUUID()}.tmp`;
    const backup = `${temporary}.previous`;
    await mkdir(directory, { recursive: true });
    try {
      signal?.throwIfAborted();
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      if (previous) {
        await writeFile(backup, previous, { flag: "wx", mode: 0o600 });
        signal?.throwIfAborted();
        await rename(backup, this.path + ".previous");
      }
      signal?.throwIfAborted();
      await rename(temporary, this.path);
    } finally { await rm(temporary, { force: true }); await rm(backup, { force: true }); }
    return this.candidate(bytes, profile);
  }

  private candidate(bytes: Uint8Array, profile: LayoutProfile): CachedLayoutCandidate {
    const hash = sha256(bytes);
    return { profile, sha256: hash, source: "local", entry: {
      identity: profile.identity, path: `/${profile.identity.pluginId}/${profile.identity.desktopVersion}/r${profile.revision}/layout.json`,
      revision: profile.revision, sha256: hash, size_bytes: bytes.byteLength, min_plugin_version: profile.min_plugin_version,
      status: "published", compatible_versions: [],
    } };
  }
}

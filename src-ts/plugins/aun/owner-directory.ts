import { createHash } from "node:crypto";
import type { AunStorage } from "./attachments";
import { AunFsError, readAuthoritativeAunFsBytes, type AunFsStorage } from "./fs";

export const OWNER_CONTACTS_PATH = "/data/directories/v2/contacts.json";

type Directory = Record<string, any>;
type DirectoryStorage = Pick<AunStorage, "stat" | "readBytes" | "writeBytes"> & {
  mkdir?: (path: string, options?: Record<string, unknown>) => Promise<unknown>;
};

export interface OwnerDirectorySyncResult {
  status: "synced" | "not_synced";
  error?: string;
}

export interface OwnerContactProfile {
  name?: string;
  type: string;
  signedAt: number;
  etag: string;
  description?: string;
  exttype?: string;
  tags?: string[];
}

export function normalizeBridgeHostAlias(value: unknown): string {
  if (typeof value !== "string" || [...value].length > 256 || /[\p{Cc}]/u.test(value.replace(/\s/g, ""))) throw new AunFsError("INVALID_REQUEST", "Bridge 主机别名必须是长度有界的文本");
  const normalized = value.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase();
  if (!normalized || [...normalized].length > 128) throw new AunFsError("INVALID_REQUEST", "Bridge 主机别名不能为空且最多 128 个字符");
  return normalized;
}

export function normalizeBridgeHostAliases(values: readonly string[]): string[] {
  if (!Array.isArray(values) || !values.length || values.length > 8) throw new AunFsError("INVALID_REQUEST", "Bridge 主机别名需要 1 至 8 项");
  return [...new Set(values.map(normalizeBridgeHostAlias))];
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Owner 名录包含无效数字");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (record(value)) return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  throw new Error("Owner 名录包含不支持的字段类型");
}

function digest(directory: Directory): string {
  const payload: Record<string, unknown> = {
    entries: directory.entries,
    groups: directory.groups,
    blocked_aids: directory.blocked_aids,
  };
  if (directory.owner !== undefined) payload.owner = directory.owner;
  if (directory.personal_assistant !== undefined) payload.personal_assistant = directory.personal_assistant;
  return createHash("sha256").update(canonical(payload)).digest("hex");
}

function validAid(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value);
}

function validateContact(entry: unknown): void {
  if (!record(entry) || !validAid(entry.aid)) throw new Error("Owner 名录中存在无效身份 AID");
  for (const key of ["name", "remark"]) {
    if (entry[key] !== undefined && typeof entry[key] !== "string") throw new Error(`Owner 名录的 ${key} 必须为文本`);
  }
  if (entry.allow_pa_use !== undefined && typeof entry.allow_pa_use !== "boolean") throw new Error("Owner 名录的 allow_pa_use 必须为布尔值");
  if (entry.owner_aid !== undefined && entry.owner_aid !== null && entry.owner_aid !== "" && !validAid(entry.owner_aid)) throw new Error("Owner 名录的联系人 owner_aid 无效");
  if (entry.agent_md_signed_at !== undefined && entry.agent_md_signed_at !== null && (!Number.isSafeInteger(entry.agent_md_signed_at) || Number(entry.agent_md_signed_at) < 0)) throw new Error("Owner 名录的签名时间无效");
  for (const key of ["description", "exttype"]) {
    if (entry[key] !== undefined && typeof entry[key] !== "string") throw new Error(`Owner 名录的 ${key} 必须为文本`);
  }
  if (entry.tags !== undefined && (!Array.isArray(entry.tags) || entry.tags.some((tag: unknown) => typeof tag !== "string"))) throw new Error("Owner 名录的 tags 必须为文本数组");
  if (entry.bridge_route !== undefined) {
    const route = entry.bridge_route;
    if (!record(route) || !Array.isArray(route.host_aliases)) throw new Error("Owner 名录的 bridge_route 无效");
    normalizeBridgeHostAliases(route.host_aliases as string[]);
  }
}

function validate(directory: unknown, ownerAid: string): asserts directory is Directory {
  if (!record(directory) || (directory.schema_version !== 2 && directory.schema_version !== 3) || directory.scope !== "contacts") throw new Error("Owner 名录格式不受支持");
  if (!record(directory.owner) || directory.owner.aid !== ownerAid) throw new Error("Owner 名录归属与指定 Owner AID 不一致");
  validateContact(directory.owner);
  if (directory.personal_assistant !== undefined) validateContact(directory.personal_assistant);
  if (!Array.isArray(directory.entries) || !Array.isArray(directory.groups) || !Array.isArray(directory.blocked_aids)) throw new Error("Owner 名录缺少联系人、群组或屏蔽列表");
  if (directory.total !== directory.entries.length || directory.group_total !== directory.groups.length) throw new Error("Owner 名录数量与内容不一致");
  // Owner Storage 的文件是服务端权威快照。与 EvolCore 的读取规则一致：
  // 只拒绝格式非法的摘要；服务端声明值与本地重算值不一致时仍可读取，
  // 避免不同版本的摘要参与字段变化把整份名录永久挡住。下一次成功写回
  // 时再按当前协议重算摘要。
  if (typeof directory.content_digest !== "string" || !/^[a-f0-9]{64}$/i.test(directory.content_digest)) throw new Error("Owner 名录摘要格式无效");

  const ids = new Set<string>();
  for (const entry of directory.entries) {
    validateContact(entry);
    if (!record(entry) || !validAid(entry.aid) || ids.has(entry.aid)) throw new Error("Owner 名录中存在无效或重复联系人 AID");
    ids.add(entry.aid);
  }
  for (const group of directory.groups) {
    if (!record(group) || !validAid(group.group_aid) || ids.has(group.group_aid)) throw new Error("Owner 名录中存在无效或重复群组 AID");
    ids.add(group.group_aid);
  }
  for (const blocked of directory.blocked_aids) {
    if (!record(blocked) || typeof blocked.target_type !== "string" || !["aid", "group"].includes(blocked.target_type) || !validAid(blocked.target_id) || ids.has(blocked.target_id)) throw new Error("Owner 名录的屏蔽列表无效或与现有条目冲突");
  }
}

export function validateOwnerDirectory(directory: unknown, ownerAid: string): asserts directory is Directory {
  validate(directory, ownerAid);
}

function missing(error: unknown): boolean {
  return record(error) && (error.code === "ENOENT" || error.code === 404 || error.code === 4040);
}

function conflict(error: unknown): boolean {
  return record(error) && (error.code === "ECONFLICT" || error.code === -32009 || error.code === 409);
}

function newDirectory(ownerAid: string, now: number): Directory {
  return {
    schema_version: 2,
    scope: "contacts",
    source_revision: "0".repeat(64),
    source_observed_at_ms: now,
    updated_at_ms: now,
    owner: { aid: ownerAid, name: ownerAid, agent_md_signed_at: null },
    entries: [],
    total: 0,
    groups: [],
    group_total: 0,
    blocked_aids: [],
  };
}

export async function readOwnerDirectory(storage: AunFsStorage, ownerAid: string): Promise<Directory> {
  let bytes: Uint8Array;
  try { bytes = await readAuthoritativeAunFsBytes(storage, OWNER_CONTACTS_PATH, { owner: ownerAid, maxBytes: 128 * 1024 }); }
  catch (error) {
    if (error instanceof AunFsError) throw error;
    const sdkCode = record(error) ? error.stringCode || error.code : undefined;
    throw new AunFsError(missing(error) ? "DIRECTORY_MISSING" : "DIRECTORY_READ_FAILED", `读取 Owner 名录失败：${error instanceof Error ? error.message : String(error)}`, typeof sdkCode === "string" || typeof sdkCode === "number" ? sdkCode : undefined);
  }
  try {
    const directory: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    validate(directory, ownerAid);
    return directory;
  } catch (error) { throw new AunFsError("DIRECTORY_INVALID", `Owner 名录校验失败：${error instanceof Error ? error.message : String(error)}`); }
}

export async function addOwnerContact(storage: DirectoryStorage, aid: string, ownerAid: string, now = Date.now(), profile?: OwnerContactProfile): Promise<OwnerDirectorySyncResult> {
  if (profile && (!Number.isSafeInteger(profile.signedAt) || profile.signedAt < 0 || !profile.etag || typeof profile.etag !== "string" || !profile.type || typeof profile.type !== "string"
    || profile.name !== undefined && typeof profile.name !== "string" || profile.description !== undefined && typeof profile.description !== "string"
    || profile.exttype !== undefined && typeof profile.exttype !== "string" || profile.tags !== undefined && (!Array.isArray(profile.tags) || profile.tags.some(tag => typeof tag !== "string")))) throw new Error("名片资料格式无效，未更新 Owner 名录");
  for (let attempt = 0; attempt < 3; attempt++) {
    let version = 0;
    let directory: Directory = newDirectory(ownerAid, now);
    let metadata: Record<string, unknown> | undefined;
    try {
      metadata = await storage.stat(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" });
    } catch (error) {
      if (!missing(error)) throw error;
      if (!storage.mkdir) throw new Error("AUN SDK 不支持创建 Owner 名录目录");
      await storage.mkdir("/data/directories/v2", { owner: ownerAid, bucket: "default", parents: true });
    }
    if (metadata) {
      if (!Number.isSafeInteger(metadata.version) || Number(metadata.version) < 1) throw new Error("Owner 名录 Storage 未返回有效版本，未覆盖远端数据");
      version = Number(metadata.version);
      const bytes = await storage.readBytes(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" });
      try { directory = JSON.parse(Buffer.from(bytes).toString("utf8")) as Directory; }
      catch { throw new Error("Owner 名录不是有效 JSON，未覆盖远端数据"); }
      validate(directory, ownerAid);
    }

    const existing = directory.entries.find((entry: Record<string, unknown>) => entry.aid === aid);
    if (existing && !profile) return { status: "synced" };
    if (directory.groups.some((group: Record<string, unknown>) => group.group_aid === aid)
      || directory.blocked_aids.some((item: Record<string, unknown>) => item.target_id === aid)) {
      if (profile) return { status: "synced" };
      throw new Error("新 AID 已被 Owner 名录中的群组或屏蔽项占用");
    }

    const entry = existing ?? { aid, name: aid, remark: "", agent_md_signed_at: null, owner_aid: ownerAid, type: "agent", allow_pa_use: true };
    if (profile) {
      const updated = { ...entry, owner_aid: ownerAid, type: profile.type, agent_md_signed_at: profile.signedAt, agent_md_etag: profile.etag };
      if ((!entry.name || entry.name === aid || entry.name === entry.agent_md_name) && profile.name) updated.name = profile.name;
      if (profile.name) updated.agent_md_name = profile.name;
      for (const [key, value] of [["description", profile.description], ["exttype", profile.exttype], ["tags", profile.tags]] as const) {
        if (value === undefined) delete updated[key];
        else updated[key] = Array.isArray(value) ? [...value] : value;
      }
      if (existing && canonical(updated) === canonical(existing)) return { status: "synced" };
      if (existing) {
        for (const key of ["description", "exttype", "tags"]) if (updated[key] === undefined) delete existing[key];
        Object.assign(existing, updated);
      }
      else directory.entries.push(updated);
    } else directory.entries.push(entry);
    directory.total = directory.entries.length;
    directory.group_total = directory.groups.length;
    directory.updated_at_ms = now;
    directory.source_observed_at_ms = now;
    directory.content_digest = digest(directory);
    directory.source_revision = directory.content_digest;
    try {
      await storage.writeBytes(OWNER_CONTACTS_PATH, Buffer.from(`${JSON.stringify(directory, null, 2)}\n`), {
        owner: ownerAid,
        bucket: "default",
        contentType: "application/json",
        overwrite: version > 0,
        expectedVersion: version,
      });
      return { status: "synced" };
    } catch (error) {
      if (conflict(error) && attempt < 2) continue;
      try {
        await storage.stat(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" });
        const latest = JSON.parse(Buffer.from(await storage.readBytes(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" })).toString("utf8")) as Directory;
        validate(latest, ownerAid);
        if (latest.entries.some((entry: Record<string, unknown>) => entry.aid === aid && (!profile || entry.agent_md_etag === profile.etag && entry.agent_md_signed_at === profile.signedAt
          && entry.type === profile.type && canonical(entry.description ?? null) === canonical(profile.description ?? null)
          && canonical(entry.exttype ?? null) === canonical(profile.exttype ?? null) && canonical(entry.tags ?? null) === canonical(profile.tags ?? null)))) return { status: "synced" };
      } catch { /* 写入结果仍未知，向调用方报告原始错误。 */ }
      throw new Error(`Owner 名录写入失败或结果未知：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error("Owner 名录连续发生版本冲突，未能同步新 AID");
}

export class BridgeDirectoryError extends AunFsError {
  constructor(code: string, message: string, readonly details: Record<string, unknown> = {}) { super(code, message); }
}

type VerifiedBridgePurpose = "desktop-bridge";

function routeEntry(directory: Directory, aid: string, ownerAid: string, registering: boolean, verifiedPurpose?: VerifiedBridgePurpose | void): Record<string, any> {
  if (directory.blocked_aids.some((item: Record<string, unknown>) => item.target_id === aid)) throw new BridgeDirectoryError("BRIDGE_BLOCKED", "该 Bridge 已被 Owner 屏蔽，未修改名录");
  const entry = directory.entries.find((item: Record<string, unknown>) => item.aid === aid);
  if (!entry) throw new BridgeDirectoryError("BRIDGE_NOT_REGISTERED", "Owner 名录中没有该 Bridge，请先同步已验签名片资料");
  if (entry.owner_aid !== ownerAid || registering && entry.allow_pa_use !== true) throw new BridgeDirectoryError("BRIDGE_OUT_OF_SCOPE", "Bridge 不在当前 Owner 的可用联系人范围内，未修改现有权限");
  if (registering && (verifiedPurpose ?? entry.exttype) !== "desktop-bridge") throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Bridge 名录尚未同步 desktop-bridge 用途，请先发布并同步名片");
  return entry;
}

export async function updateOwnerBridgeRoute(storage: DirectoryStorage, aid: string, ownerAid: string, aliases: readonly string[] | undefined, guard: () => VerifiedBridgePurpose | void | Promise<VerifiedBridgePurpose | void> = () => {}, now = Date.now()): Promise<Record<string, unknown>> {
  if (!validAid(aid) || !validAid(ownerAid) || aid === ownerAid) throw new BridgeDirectoryError("INVALID_REQUEST", "需要不同且合法的 Bridge 与 Owner AID");
  const hostAliases = aliases === undefined ? undefined : normalizeBridgeHostAliases(aliases);
  for (let attempt = 0; attempt < 3; attempt++) {
    const verifiedPurpose = await guard();
    let metadata: Record<string, unknown>;
    try { metadata = await storage.stat(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" }); }
    catch (error) { throw new BridgeDirectoryError(missing(error) ? "DIRECTORY_MISSING" : "DIRECTORY_READ_FAILED", `读取 Owner 名录版本失败：${error instanceof Error ? error.message : String(error)}`); }
    const version = Number(metadata.version);
    if (!Number.isSafeInteger(metadata.version) || version < 1) throw new BridgeDirectoryError("DIRECTORY_INVALID", "Owner 名录缺少有效 Storage 版本，未覆盖远端数据");
    let bytes: Uint8Array;
    try { bytes = await storage.readBytes(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" }); }
    catch (error) { throw new BridgeDirectoryError("DIRECTORY_READ_FAILED", `读取 Owner 名录失败：${error instanceof Error ? error.message : String(error)}`); }
    let directory: Directory;
    try {
      if (bytes.length > 128 * 1024) throw new Error("名录超过 128 KiB");
      directory = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      validate(directory, ownerAid);
    } catch (error) { throw new BridgeDirectoryError("DIRECTORY_INVALID", `Owner 名录读取或校验失败：${error instanceof Error ? error.message : String(error)}`); }
    const entry = routeEntry(directory, aid, ownerAid, hostAliases !== undefined, verifiedPurpose);
    if (hostAliases) {
      const blocked = new Set(directory.blocked_aids.map((item: Record<string, unknown>) => item.target_id));
      const candidates = directory.entries.filter((item: Record<string, any>) => item.aid !== aid && !blocked.has(item.aid)
        && item.bridge_route?.host_aliases.some((alias: string) => hostAliases.includes(normalizeBridgeHostAlias(alias))));
      if (candidates.length) throw new BridgeDirectoryError("BRIDGE_ALIAS_CONFLICT", "主机别名已登记到其他 Bridge，未覆盖原路由", { candidates: candidates.map((item: Record<string, unknown>) => ({ aid: item.aid, bridge_route: item.bridge_route })) });
    }
    const previous = entry.bridge_route;
    const next = hostAliases ? { ...(record(previous) ? previous : {}), host_aliases: hostAliases } : undefined;
    const data = (changed: boolean) => ({ aid, ownerAid, hostAliases: hostAliases ?? [], changed, path: OWNER_CONTACTS_PATH, sourceRevision: directory.source_revision, contentDigest: directory.content_digest });
    const purposeChanged = hostAliases && verifiedPurpose === "desktop-bridge" && entry.exttype !== verifiedPurpose;
    if (!purposeChanged && canonical(previous ?? null) === canonical(next ?? null)) { await guard(); return data(false); }
    // 只同步路由所需的验签用途，其余名片资料仍由资料变更事件同步。
    if (purposeChanged) entry.exttype = verifiedPurpose;
    if (next) entry.bridge_route = next;
    else delete entry.bridge_route;
    directory.updated_at_ms = now;
    directory.source_observed_at_ms = now;
    directory.content_digest = digest(directory);
    directory.source_revision = directory.content_digest;
    await guard();
    const output = Buffer.from(`${JSON.stringify(directory, null, 2)}\n`);
    if (output.length > 128 * 1024) throw new BridgeDirectoryError("DIRECTORY_LIMIT", "更新后的 Owner 名录超过 128 KiB，未写入路由");
    try {
      await storage.writeBytes(OWNER_CONTACTS_PATH, output, { owner: ownerAid, bucket: "default", contentType: "application/json", overwrite: true, expectedVersion: version });
      await guard();
      return data(true);
    } catch (error) {
      if (conflict(error)) {
        if (attempt < 2) continue;
        throw new BridgeDirectoryError("DIRECTORY_CONFLICT", "Owner 名录连续发生版本冲突，请重新读取后再登记");
      }
      try {
        const latest = await readOwnerDirectory(storage, ownerAid);
        const actual = routeEntry(latest, aid, ownerAid, hostAliases !== undefined).bridge_route;
        if (canonical(actual ?? null) === canonical(next ?? null)) { await guard(); return { ...data(true), sourceRevision: latest.source_revision, contentDigest: latest.content_digest, confirmedByReadback: true }; }
      } catch { /* 保留原始写入错误，不能把未知结果报告为成功。 */ }
      throw new BridgeDirectoryError("DIRECTORY_WRITE_UNKNOWN", `Bridge 路由写入失败或结果未知，请先回读：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new BridgeDirectoryError("DIRECTORY_CONFLICT", "Owner 名录连续发生版本冲突，请重新读取后再登记");
}

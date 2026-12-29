import { createHash } from "node:crypto";
import type { AunStorage } from "./attachments";
import { AunFsError, readAuthoritativeAunFsObject, type AunFsStorage } from "./fs";

export const OWNER_CONTACTS_PATH = "/data/directories/v2/contacts.json";

type Directory = Record<string, any>;
type DirectoryStorage = Pick<AunStorage, "stat" | "readBytes" | "writeBytes"> & Pick<AunFsStorage, "lowlevel"> & {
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
}

function validate(directory: unknown, ownerAid: string): asserts directory is Directory {
  if (!record(directory) || (directory.schema_version !== 2 && directory.schema_version !== 3) || directory.scope !== "contacts") throw new Error("Owner 名录格式不受支持");
  if (!record(directory.owner) || directory.owner.aid !== ownerAid) throw new Error("Owner 名录归属与指定 Owner AID 不一致");
  validateContact(directory.owner);
  if (directory.personal_assistant !== undefined) validateContact(directory.personal_assistant);
  if (!Array.isArray(directory.entries) || !Array.isArray(directory.groups) || !Array.isArray(directory.blocked_aids)) throw new Error("Owner 名录缺少联系人、群组或屏蔽列表");
  if (directory.total !== directory.entries.length || directory.group_total !== directory.groups.length) throw new Error("Owner 名录数量与内容不一致");
  // Owner Storage 的文件是服务端权威快照。遵循名录读取规则：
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
  return (await readOwnerDirectorySnapshot(storage, ownerAid)).directory;
}

export async function readOwnerDirectorySnapshot(storage: AunFsStorage, ownerAid: string) {
  let snapshot;
  try { snapshot = await readAuthoritativeAunFsObject(storage, OWNER_CONTACTS_PATH, { owner: ownerAid, maxBytes: 128 * 1024 }); }
  catch (error) {
    if (error instanceof AunFsError) throw error;
    const sdkCode = record(error) ? error.stringCode || error.code : undefined;
    throw new AunFsError(missing(error) ? "DIRECTORY_MISSING" : "DIRECTORY_READ_FAILED", `读取 Owner 名录失败：${error instanceof Error ? error.message : String(error)}`, typeof sdkCode === "string" || typeof sdkCode === "number" ? sdkCode : undefined);
  }
  try {
    const directory: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(snapshot.bytes));
    validate(directory, ownerAid);
    return { directory, version: snapshot.version };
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

    const entry = existing ?? { aid, name: aid, remark: "", agent_md_signed_at: null, owner_aid: ownerAid, ownership_status: "owned", type: "agent", allow_pa_use: true };
    if (profile) {
      const updated = { ...entry, owner_aid: ownerAid, ownership_status: "owned", type: profile.type, agent_md_signed_at: profile.signedAt, agent_md_etag: profile.etag };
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

export async function removeOwnerBridges(storage: DirectoryStorage, ownerAid: string, snapshot: { directory: Directory; version: number }, aids: string[]) {
  const { directory, version } = snapshot;
  const targets = new Set(aids);
  directory.entries = directory.entries.filter((entry: { aid: string }) => !targets.has(entry.aid));
  directory.total = directory.entries.length;
  directory.updated_at_ms = directory.source_observed_at_ms = Date.now();
  directory.content_digest = directory.source_revision = digest(directory);
  const bytes = Buffer.from(JSON.stringify(directory));
  if (bytes.length > 128 * 1024) throw new BridgeDirectoryError("DIRECTORY_LIMIT", "更新后的 Owner 名录超过 128 KiB");
  try {
    await storage.writeBytes(OWNER_CONTACTS_PATH, bytes, {
      owner: ownerAid, bucket: "default", contentType: "application/json", overwrite: true, expectedVersion: version,
    });
  } catch (error) {
    if (conflict(error)) throw new BridgeDirectoryError("DIRECTORY_CONFLICT", "Owner 名录版本已变化，请重新核对");
    throw new BridgeDirectoryError("DIRECTORY_WRITE_UNKNOWN", "Owner 名录写入结果未知，请先重新查询");
  }
  const latest = await readOwnerDirectorySnapshot(storage, ownerAid);
  if (latest.version <= version || latest.directory.entries.some((entry: { aid: string }) => targets.has(entry.aid))) {
    throw new BridgeDirectoryError("DIRECTORY_WRITE_UNKNOWN", "回读未能确认指定 Bridge 已从 Owner 名录移除");
  }
  return latest.version;
}

function contactRemarkTokens(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value.split(/[,，、;；\s]+/u).map(item => item.trim()).filter(Boolean);
}

function containsContactRemark(value: unknown, alias: string): boolean {
  return contactRemarkTokens(value).some(item => item.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase() === alias);
}

export async function addOwnerBridgeRemark(
  storage: DirectoryStorage,
  aid: string,
  ownerAid: string,
  rawAlias: string,
  verify: (contact: Record<string, any>) => string | Promise<string>,
  now = Date.now(),
): Promise<Record<string, unknown>> {
  if (!validAid(aid) || !validAid(ownerAid) || aid === ownerAid) throw new BridgeDirectoryError("INVALID_REQUEST", "需要不同且合法的 Bridge 与 Owner AID");
  const alias = normalizeBridgeHostAlias(rawAlias);
  if (/[,，、;；]/u.test(alias)) throw new BridgeDirectoryError("INVALID_REQUEST", "Bridge 联系人备注别名不能包含分隔符");

  for (let attempt = 0; attempt < 3; attempt++) {
    let metadata: Record<string, unknown>;
    try { metadata = await storage.stat(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" }); }
    catch (error) { throw new BridgeDirectoryError(missing(error) ? "DIRECTORY_MISSING" : "DIRECTORY_READ_FAILED", `读取 Owner 名录版本失败：${error instanceof Error ? error.message : String(error)}`); }
    const version = Number(metadata.version);
    if (!Number.isSafeInteger(metadata.version) || version < 1) throw new BridgeDirectoryError("DIRECTORY_INVALID", "Owner 名录缺少有效 Storage 版本，未覆盖远端数据");

    let directory: Directory;
    try {
      const bytes = await storage.readBytes(OWNER_CONTACTS_PATH, { owner: ownerAid, bucket: "default" });
      if (bytes.length > 128 * 1024) throw new Error("名录超过 128 KiB");
      directory = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      validate(directory, ownerAid);
    } catch (error) { throw new BridgeDirectoryError("DIRECTORY_INVALID", `Owner 名录读取或校验失败：${error instanceof Error ? error.message : String(error)}`); }

    const entry = directory.entries.find((item: Record<string, unknown>) => item.aid === aid) as Record<string, any> | undefined;
    if (directory.blocked_aids.some((item: Record<string, unknown>) => item.target_id === aid)) throw new BridgeDirectoryError("BRIDGE_BLOCKED", "该 Bridge 已被 Owner 屏蔽，未修改名录");
    if (!entry || entry.owner_aid !== ownerAid || String(entry.type).trim().toLowerCase() !== "agent" || entry.ownership_status !== "owned") throw new BridgeDirectoryError("BRIDGE_OUT_OF_SCOPE", "Bridge 不在当前 Owner 的已核验内部联系人中，未修改名录");
    const signedDescription = await verify(entry);
    if (containsContactRemark(entry.remark, alias) && entry.description === signedDescription) return { aid, ownerAid, alias, changed: false, path: OWNER_CONTACTS_PATH, sourceRevision: directory.source_revision, contentDigest: directory.content_digest };

    const previousRemark = typeof entry.remark === "string" ? entry.remark.trim() : "";
    if (!containsContactRemark(entry.remark, alias)) entry.remark = previousRemark ? `${previousRemark}, ${alias}` : alias;
    entry.description = signedDescription;
    directory.updated_at_ms = now;
    directory.source_observed_at_ms = now;
    directory.content_digest = digest(directory);
    directory.source_revision = directory.content_digest;
    const output = Buffer.from(`${JSON.stringify(directory, null, 2)}\n`);
    if (output.length > 128 * 1024) throw new BridgeDirectoryError("DIRECTORY_LIMIT", "更新后的 Owner 名录超过 128 KiB，未写入联系人备注");
    try {
      await storage.writeBytes(OWNER_CONTACTS_PATH, output, { owner: ownerAid, bucket: "default", contentType: "application/json", overwrite: true, expectedVersion: version });
      const latest = await readOwnerDirectory(storage, ownerAid);
      const latestEntry = latest.entries.find((item: Record<string, unknown>) => item.aid === aid) as Record<string, any> | undefined;
      if (!latestEntry || latestEntry.owner_aid !== ownerAid || latestEntry.ownership_status !== "owned"
        || latest.blocked_aids.some((item: Record<string, unknown>) => item.target_id === aid)
        || !containsContactRemark(latestEntry.remark, alias) || latestEntry.description !== signedDescription) throw new BridgeDirectoryError("DIRECTORY_WRITE_UNKNOWN", "联系人用途和备注写入后未能从 Owner 名录回读确认");
      const latestDescription = await verify(latestEntry);
      if (latestDescription !== signedDescription) throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Bridge 签名描述在 Owner 名录写入期间发生变化");
      return { aid, ownerAid, alias, changed: true, path: OWNER_CONTACTS_PATH, sourceRevision: latest.source_revision, contentDigest: latest.content_digest, confirmedByReadback: true };
    } catch (error) {
      if (conflict(error)) {
        if (attempt < 2) continue;
        throw new BridgeDirectoryError("DIRECTORY_CONFLICT", "Owner 名录连续发生版本冲突，请重新读取后再登记");
      }
      if (error instanceof BridgeDirectoryError) throw error;
      try {
        const latest = await readOwnerDirectory(storage, ownerAid);
        const latestEntry = latest.entries.find((item: Record<string, unknown>) => item.aid === aid) as Record<string, any> | undefined;
        if (latestEntry && latestEntry.owner_aid === ownerAid && latestEntry.ownership_status === "owned"
          && !latest.blocked_aids.some((item: Record<string, unknown>) => item.target_id === aid)
          && containsContactRemark(latestEntry.remark, alias) && latestEntry.description === signedDescription) {
          const latestDescription = await verify(latestEntry);
          if (latestDescription !== signedDescription) throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Bridge 签名描述在 Owner 名录写入期间发生变化");
          return { aid, ownerAid, alias, changed: true, path: OWNER_CONTACTS_PATH, sourceRevision: latest.source_revision, contentDigest: latest.content_digest, confirmedByReadback: true };
        }
      } catch { /* 写入结果未知时保留原始错误，不报告成功。 */ }
      throw new BridgeDirectoryError("DIRECTORY_WRITE_UNKNOWN", `Owner 联系人备注写入失败或结果未知：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new BridgeDirectoryError("DIRECTORY_CONFLICT", "Owner 名录连续发生版本冲突，请重新读取后再登记");
}

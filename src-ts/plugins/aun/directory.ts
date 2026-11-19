import { AID_PATTERN } from "../../aid-pattern";
import { AunFsError } from "./fs";
import { validateOwnerDirectory } from "./owner-directory";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

/** 名录命令的公共用法。`show` 是历史兼容别名，`find` 是 list 的检索别名。 */
export const AUN_DIRECTORY_USAGE = "mab directory <list|find|info|show|refresh|blocked> [参数] [--self <已连接 AID>] [--format json]";

export type DirectoryAction = "list" | "info" | "refresh" | "blocked";
export type DirectoryScope = "internal" | "external" | "pa-team" | "my-agent-team" | "all";

export interface DirectoryLocalRemark {
  remark?: string;
  aliases?: string[];
  body?: string;
}
/** 本工程自己的名录补充资料，不读取 EvolCore 的 config、缓存或联系人文件。 */
export interface DirectoryLocalState {
  remarks?: Map<string, DirectoryLocalRemark> | Record<string, DirectoryLocalRemark>;
  teamAids?: readonly string[];
  blockedAids?: readonly string[];
}
export interface DirectoryQuery {
  action: DirectoryAction;
  selfAid?: string;
  target?: string;
  filters: string[][];
  type?: string;
  scope?: DirectoryScope;
  ownerAid?: string;
  page: number;
  limit: number;
  formatJson?: boolean;
  /** 旧 show 的缺失错误码继续兼容已有调用方。 */
  legacyShow?: boolean;
}

const MAX_LIMIT = 100;
const MAX_INFO_MATCHES = 20;
const AID = AID_PATTERN;
const LOCAL_STATE_VERSION = 1;
const MAX_LOCAL_STATE_BYTES = 128 * 1024;

interface DirectoryLocalEnvelope {
  schemaVersion: number;
  selfAid: string;
  updatedAt: number;
  state: DirectoryLocalState;
}

/** 查询错误的结构化补充字段由 index.ts 映射到 `{ok:false,data}`。 */
export class DirectoryQueryError extends AunFsError {
  constructor(code: string, message: string, readonly details: Record<string, unknown> = {}) { super(code, message); }
}

function localDirectoryRoot(dataDir: string, selfAid: string): string {
  if (!AID.test(selfAid)) throw new AunFsError("INVALID_REQUEST", "本地名录需要有效的本端 AID");
  // AID 已经按协议校验；编码仍用于避免目录名被外部输入解释。
  return join(dataDir, "directory", encodeURIComponent(selfAid));
}

function validateLocalState(value: unknown): DirectoryLocalState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AunFsError("DIRECTORY_INVALID", "本地名录资料格式无效");
  const raw = value as Record<string, unknown>;
  const teamAids = raw.teamAids;
  const blockedAids = raw.blockedAids;
  if (teamAids !== undefined && (!Array.isArray(teamAids) || teamAids.some(aid => typeof aid !== "string" || !AID.test(aid)))) {
    throw new AunFsError("DIRECTORY_INVALID", "本地名录团队名单格式无效");
  }
  if (blockedAids !== undefined && (!Array.isArray(blockedAids) || blockedAids.some(aid => typeof aid !== "string" || !AID.test(aid)))) {
    throw new AunFsError("DIRECTORY_INVALID", "本地名录屏蔽名单格式无效");
  }
  const remarks: Record<string, DirectoryLocalRemark> = {};
  if (raw.remarks !== undefined) {
    if (!raw.remarks || typeof raw.remarks !== "object" || Array.isArray(raw.remarks)) throw new AunFsError("DIRECTORY_INVALID", "本地名录备注格式无效");
    for (const [aid, item] of Object.entries(raw.remarks as Record<string, unknown>)) {
      if (!AID.test(aid) || !item || typeof item !== "object" || Array.isArray(item)) throw new AunFsError("DIRECTORY_INVALID", "本地名录备注格式无效");
      const remark = item as Record<string, unknown>;
      if (["remark", "body"].some(key => remark[key] !== undefined && typeof remark[key] !== "string")
        || remark.aliases !== undefined && (!Array.isArray(remark.aliases) || remark.aliases.some(alias => typeof alias !== "string"))) {
        throw new AunFsError("DIRECTORY_INVALID", "本地名录备注字段格式无效");
      }
      remarks[aid] = { ...(typeof remark.remark === "string" ? { remark: remark.remark } : {}), ...(typeof remark.body === "string" ? { body: remark.body } : {}), ...(Array.isArray(remark.aliases) ? { aliases: remark.aliases as string[] } : {}) };
    }
  }
  return { ...(Object.keys(remarks).length ? { remarks } : {}), ...(Array.isArray(teamAids) ? { teamAids: [...teamAids] as string[] } : {}), ...(Array.isArray(blockedAids) ? { blockedAids: [...blockedAids] as string[] } : {}) };
}

/** 读取本工程自己的备注、团队和本地屏蔽资料；缺失文件表示尚未配置。 */
export async function readDirectoryLocalState(dataDir: string, selfAid: string): Promise<DirectoryLocalState> {
  const file = join(localDirectoryRoot(dataDir, selfAid), "state.json");
  try {
    const bytes = await readFile(file);
    if (bytes.byteLength > MAX_LOCAL_STATE_BYTES) throw new AunFsError("OUTPUT_LIMIT", "本地名录资料超过大小上限");
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    const envelope = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    if (!envelope || envelope.schemaVersion !== LOCAL_STATE_VERSION || envelope.selfAid !== selfAid) throw new AunFsError("DIRECTORY_INVALID", "本地名录资料信封无效");
    return validateLocalState(envelope.state);
  } catch (error) {
    if (error instanceof AunFsError) throw error;
    if ((error as { code?: string }).code === "ENOENT") return {};
    throw new AunFsError("DIRECTORY_READ_FAILED", `读取本地名录资料失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 原子保存本工程自己的名录资料，不覆盖远端 Owner Storage。 */
export async function writeDirectoryLocalState(dataDir: string, selfAid: string, state: DirectoryLocalState): Promise<void> {
  const valid = validateLocalState({ ...state, ...(state.remarks instanceof Map ? { remarks: Object.fromEntries(state.remarks) } : {}) });
  const envelope: DirectoryLocalEnvelope = { schemaVersion: LOCAL_STATE_VERSION, selfAid, updatedAt: Date.now(), state: valid };
  const bytes = Buffer.from(`${JSON.stringify(envelope)}\n`);
  if (bytes.byteLength > MAX_LOCAL_STATE_BYTES) throw new AunFsError("OUTPUT_LIMIT", "本地名录资料超过大小上限");
  const root = localDirectoryRoot(dataDir, selfAid);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = join(root, "state.json");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, bytes, { mode: 0o600 }); await rename(temporary, file); }
  catch (error) { await unlink(temporary).catch(() => undefined); throw new AunFsError("DIRECTORY_WRITE_FAILED", `写入本地名录资料失败：${error instanceof Error ? error.message : String(error)}`); }
}

/** 读取上次真实拉取并保存的本地远端快照；只读，不把它当作刷新成功。 */
export async function readDirectoryLocalSnapshot(dataDir: string, selfAid: string): Promise<Record<string, any> | undefined> {
  const file = join(localDirectoryRoot(dataDir, selfAid), "contacts.json");
  try {
    const bytes = await readFile(file);
    if (bytes.byteLength > MAX_LOCAL_STATE_BYTES) throw new AunFsError("OUTPUT_LIMIT", "本地名录快照超过大小上限");
    const value = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new AunFsError("DIRECTORY_INVALID", "本地名录快照格式无效");
    const directory = value as Record<string, any>;
    try { validateOwnerDirectory(directory, String(directory.owner?.aid ?? "")); }
    catch (error) { throw new AunFsError("DIRECTORY_INVALID", `本地名录快照校验失败：${error instanceof Error ? error.message : String(error)}`); }
    return directory;
  } catch (error) {
    if (error instanceof AunFsError) throw error;
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw new AunFsError("DIRECTORY_READ_FAILED", `读取本地名录快照失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 由调用方提供真实的 authoritative 拉取函数。回调成功后才原子保存快照，
 * 并返回 pulled/regenerated/synced 状态；回调失败时不改旧快照。
 */
export async function refreshDirectorySnapshot(
  dataDir: string,
  selfAid: string,
  pull: () => Promise<Record<string, any>>,
): Promise<{ pulled: boolean; regenerated: boolean; synced: boolean; total: number; sha256: string }> {
  const directory = await pull();
  if (!directory || typeof directory !== "object" || Array.isArray(directory)) throw new AunFsError("DIRECTORY_INVALID", "远端名录刷新结果格式无效");
  if (!directory.owner || typeof directory.owner !== "object" || typeof directory.owner.aid !== "string"
    || !Array.isArray(directory.entries) || !Array.isArray(directory.groups) || !Array.isArray(directory.blocked_aids)) {
    throw new AunFsError("DIRECTORY_INVALID", "远端名录刷新缺少身份或条目列表");
  }
  try { validateOwnerDirectory(directory, directory.owner.aid); }
  catch (error) { throw new AunFsError("DIRECTORY_INVALID", `远端名录刷新校验失败：${error instanceof Error ? error.message : String(error)}`); }
  const bytes = Buffer.from(`${JSON.stringify(directory)}\n`);
  if (bytes.byteLength > MAX_LOCAL_STATE_BYTES) throw new AunFsError("OUTPUT_LIMIT", "远端名录快照超过大小上限");
  const root = localDirectoryRoot(dataDir, selfAid);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = join(root, "contacts.json");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, bytes, { mode: 0o600 }); await rename(temporary, file); }
  catch (error) { await unlink(temporary).catch(() => undefined); throw new AunFsError("DIRECTORY_WRITE_FAILED", `保存名录快照失败：${error instanceof Error ? error.message : String(error)}`); }
  const state = await readDirectoryLocalState(dataDir, selfAid);
  const result = queryOwnerDirectory(directory, parseDirectoryCommand(["list", "--limit", "100"]), selfAid, directory.owner.aid, state);
  const lines = (result.data.entries as Array<Record<string, unknown>>).map(entry => `- ${String(entry.name)} | ${String(entry.aid)} | ${String(entry.type ?? "")}`);
  const summary = Buffer.from(`# Owner 名录\n\n本端：${selfAid}\n\nOwner：${directory.owner.aid}\n\n${lines.join("\n")}\n`);
  const summaryFile = join(root, "directory.md");
  const summaryTemporary = `${summaryFile}.${process.pid}.${randomUUID()}.tmp`;
  try { await writeFile(summaryTemporary, summary, { mode: 0o600 }); await rename(summaryTemporary, summaryFile); }
  catch (error) { await unlink(summaryTemporary).catch(() => undefined); throw new AunFsError("DIRECTORY_WRITE_FAILED", `重算名录摘要失败：${error instanceof Error ? error.message : String(error)}`); }
  return { pulled: true, regenerated: true, synced: true, total: directory.entries.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function valueAfter(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new AunFsError("INVALID_REQUEST", `${flag} 需要一个值`);
  return value;
}

function parsePositive(value: string, label: string, max?: number): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || max !== undefined && Number(value) > max) {
    throw new AunFsError("INVALID_REQUEST", `${label} 必须是正整数${max === undefined ? "" : `且不超过 ${max}`}`);
  }
  return Number(value);
}

/**
 * 解析 mab directory 参数。
 *
 * `--filter` 可重复，逗号分隔的值为同组 OR；不同标志和位置关键词为 AND。
 * 解析阶段不访问网络、不读文件，方便宿主在连接选择完成前先校验输入。
 */
export function parseDirectoryCommand(args: string[]): DirectoryQuery {
  const rawAction = args[0] || "list";
  const actionName = rawAction === "show" ? "info" : rawAction === "find" ? "list" : rawAction;
  if (!["list", "info", "refresh", "blocked"].includes(actionName)) {
    throw new AunFsError("INVALID_REQUEST", AUN_DIRECTORY_USAGE);
  }
  const action = actionName as DirectoryAction;
  const positional: string[] = [];
  const filters: string[][] = [];
  let selfAid: string | undefined;
  let type: string | undefined;
  let scope: DirectoryScope | undefined;
  let ownerAid: string | undefined;
  let page = 1;
  let limit = 20;
  let formatJson = false;
  const seen = new Set<string>();
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (arg === "--json") {
      formatJson = true;
      continue;
    }
    if (arg === "--filter") {
      const raw = valueAfter(args, index, arg);
      index++;
      const group = raw.split(",").map(item => item.trim()).filter(Boolean);
      if (!group.length) throw new AunFsError("INVALID_REQUEST", "--filter 不能为空");
      filters.push(group);
      continue;
    }
    if (!["--self", "--type", "--scope", "--owner", "--page", "--limit", "--format"].includes(arg) || seen.has(arg)) {
      throw new AunFsError("INVALID_REQUEST", `名录参数无效：${arg}`);
    }
    seen.add(arg);
    const value = valueAfter(args, index, arg);
    index++;
    if (arg === "--self") selfAid = value;
    else if (arg === "--type") type = value.trim() || undefined;
    else if (arg === "--scope") {
      if (!["internal", "external", "pa-team", "my-agent-team", "all"].includes(value)) {
        throw new AunFsError("INVALID_REQUEST", "--scope 必须是 internal、external、pa-team、my-agent-team 或 all");
      }
      scope = value as DirectoryScope;
    } else if (arg === "--owner") {
      if (value !== "unbound" && !AID.test(value)) throw new AunFsError("INVALID_REQUEST", `--owner AID 无效：${value}`);
      ownerAid = value;
    } else if (arg === "--page") page = parsePositive(value, "--page");
    else if (arg === "--limit") limit = parsePositive(value, "--limit", MAX_LIMIT);
    else if (arg === "--format") {
      if (value !== "json") throw new AunFsError("INVALID_REQUEST", "--format 只支持 json");
      formatJson = true;
    }
  }

  if (action === "info") {
    if (!positional.length || filters.length || type || scope || ownerAid || seen.has("--page")) {
      throw new AunFsError("INVALID_REQUEST", "info/show 需要 AID 或名称，不能带 list 过滤参数");
    }
    return { action, selfAid, target: positional.join(" "), filters: [], page: 1, limit, formatJson, ...(rawAction === "show" ? { legacyShow: true } : {}) };
  }
  if (action === "refresh" || action === "blocked") {
    if (positional.length || filters.length || type || scope || ownerAid || seen.has("--page") || seen.has("--limit")) {
      throw new AunFsError("INVALID_REQUEST", `${rawAction} 不接受位置参数或过滤参数`);
    }
    return { action, selfAid, filters: [], page: 1, limit, formatJson };
  }
  for (const keyword of positional) {
    if (keyword.trim()) filters.push([keyword]);
  }
  return { action, selfAid, filters, type, scope, ownerAid, page, limit, formatJson };
}

/** 和 EvolCore 名录查询相同的输入归一规则。 */
export function normalizeDirectoryText(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function stripTrailingParenthetical(value: string): string {
  return value.replace(/\s*[（(][^（）()]*[）)]\s*$/, "").trim();
}

function sameName(left: unknown, right: string): boolean {
  const a = normalizeDirectoryText(left);
  const b = normalizeDirectoryText(right);
  if (!a || !b) return false;
  const aa = normalizeDirectoryText(stripTrailingParenthetical(a));
  const bb = normalizeDirectoryText(stripTrailingParenthetical(b));
  return a === b || aa === bb || aa.replace(/ /g, "") === bb.replace(/ /g, "");
}

function localRemark(local: DirectoryLocalState | undefined, aid: string): DirectoryLocalRemark | undefined {
  if (!local?.remarks) return undefined;
  return local.remarks instanceof Map ? local.remarks.get(aid) : local.remarks[aid];
}

function namesOf(entry: Record<string, any>, local?: DirectoryLocalState): string[] {
  const remark = localRemark(local, entry.aid);
  return [entry.name, entry.remark, ...(remark?.aliases ?? (remark?.remark ? [remark.remark] : []))]
    .filter((value): value is string => typeof value === "string" && Boolean(value));
}

function entryOwner(entry: Record<string, any>): string | undefined {
  const value = entry.owner_aid ?? entry.ownerAid;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function ownershipVerified(entry: Record<string, any>): boolean {
  return normalizeDirectoryText(entry.ownership_status ?? entry.ownershipStatus) === "owned";
}

function isInternal(entry: Record<string, any>, ownerAid: string): boolean {
  if (entryOwner(entry) !== ownerAid) return false;
  const type = normalizeDirectoryText(entry.type);
  return type !== "agent" || ownershipVerified(entry);
}

function blockedSet(directory: Record<string, any>, local?: DirectoryLocalState): Set<string> {
  const result = new Set<string>();
  for (const item of Array.isArray(directory.blocked_aids) ? directory.blocked_aids : []) {
    const aid = typeof item === "string" ? item : item && typeof item.target_id === "string" ? item.target_id : undefined;
    if (aid) result.add(aid);
  }
  for (const aid of local?.blockedAids ?? []) if (typeof aid === "string" && aid) result.add(aid);
  return result;
}

function entriesFromDirectory(directory: Record<string, any>, ownerAid: string, local?: DirectoryLocalState, includeBlocked = false): Array<Record<string, any>> {
  const entries: Array<Record<string, any>> = [];
  const blocked = includeBlocked ? new Set<string>() : blockedSet(directory, local);
  for (const raw of [directory.owner, directory.personal_assistant, ...(Array.isArray(directory.entries) ? directory.entries : [])]) {
    if (!raw || typeof raw !== "object" || typeof raw.aid !== "string" || blocked.has(raw.aid)) continue;
    const existing = entries.findIndex(entry => entry.aid === raw.aid);
    // 身份块没有 owner_aid/type；补充的内部归属只用于筛选，不覆盖 Owner 手工资料。
    const normalized = existing < 0 && (raw === directory.owner || raw === directory.personal_assistant)
      ? { ...raw, owner_aid: raw.owner_aid ?? ownerAid, ownership_status: "owned" }
      : { ...raw };
    if (existing < 0) entries.push(normalized);
    else entries[existing] = { ...entries[existing], ...normalized };
  }
  return entries;
}

function searchableValues(entry: Record<string, any>, local: DirectoryLocalState | undefined): string[] {
  const remark = localRemark(local, entry.aid);
  return [entry.aid, entry.name, entry.description,
    entry.remark, remark?.remark, remark?.body, ...(remark?.aliases ?? [])]
    .filter(value => typeof value === "string") as string[];
}

function matchesKeyword(entry: Record<string, any>, keyword: string, local: DirectoryLocalState | undefined): boolean {
  const wanted = normalizeDirectoryText(keyword);
  if (!wanted) return true;
  // 用途、基座、类型按完整值比较；AID、名称、描述和备注支持包含。
  return searchableValues(entry, local).some(value => normalizeDirectoryText(value).includes(wanted))
    || [entry.exttype, entry.baseagent, entry.type].some(value => normalizeDirectoryText(value) === wanted);
}

function matchesScope(entry: Record<string, any>, query: DirectoryQuery, ownerAid: string, local: DirectoryLocalState | undefined, paContext: ReadonlySet<string>): boolean {
  const scope = query.scope ?? "all";
  const internal = isInternal(entry, ownerAid);
  if (scope === "internal" && !internal) return false;
  if (scope === "external" && internal) return false;
  const teamAids = new Set(local?.teamAids ?? []);
  if (scope === "pa-team" && (!paContext.has(entry.aid) || !ownershipVerified(entry))) return false;
  if (scope === "my-agent-team" && !teamAids.has(entry.aid)) return false;
  if (query.type && normalizeDirectoryText(entry.type) !== normalizeDirectoryText(query.type)) return false;
  if (query.ownerAid) {
    const owner = normalizeDirectoryText(entryOwner(entry) ?? "");
    if (query.ownerAid === "unbound" ? owner !== "" : owner !== normalizeDirectoryText(query.ownerAid)) return false;
  }
  return query.filters.every(group => group.some(keyword => matchesKeyword(entry, keyword, local)));
}

function outputEntry(entry: Record<string, any>, ownerAid: string, local?: DirectoryLocalState, includeLocalRemark = false): Record<string, unknown> {
  const remark = localRemark(local, entry.aid);
  const internal = isInternal(entry, ownerAid);
  return {
    ...entry,
    aid: entry.aid,
    name: entry.name ?? entry.aid,
    type: entry.type ?? null,
    exttype: entry.exttype ?? null,
    baseagent: entry.baseagent ?? null,
    ownerAid: entryOwner(entry) ?? null,
    ownershipStatus: entry.ownership_status ?? entry.ownershipStatus ?? null,
    ownershipVerified: ownershipVerified(entry),
    ownershipCheckedAt: entry.ownership_checked_at_ms ?? null,
    internal,
    remark: remark?.remark ?? entry.remark ?? null,
    ownerRemark: entry.remark ?? null,
    aliases: remark?.aliases ?? null,
    description: entry.description ?? null,
    agentMdSignedAt: entry.agent_md_signed_at ?? null,
    remarkSource: remark ? "local" : "remote",
    ...(includeLocalRemark ? { localRemark: remark?.body ?? null } : {}),
    // 普通出站不等于桌面调用授权；字段仅对齐名录的可联系性口径。
    contactable: true,
  };
}

function nearestSuggestions(entries: Array<Record<string, any>>, target: string, local?: DirectoryLocalState): Array<{ aid: string; name: string }> {
  const wanted = normalizeDirectoryText(target);
  if (wanted.length < 2) return [];
  const distance = (left: string, right: string): number => {
    const previous = Array.from({ length: right.length + 1 }, (_, i) => i);
    for (let i = 1; i <= left.length; i++) {
      let diagonal = previous[0];
      previous[0] = i;
      for (let j = 1; j <= right.length; j++) {
        const old = previous[j];
        previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
        diagonal = old;
      }
    }
    return previous[right.length];
  };
  const threshold = wanted.length >= 5 ? 2 : 1;
  return entries.map(entry => {
    const names = namesOf(entry, local).map(name => ({ name, distance: distance(normalizeDirectoryText(stripTrailingParenthetical(normalizeDirectoryText(name))), wanted) }))
      .sort((left, right) => left.distance - right.distance);
    return { aid: entry.aid, name: names[0]?.name ?? entry.aid, distance: names[0]?.distance ?? Number.POSITIVE_INFINITY };
  })
    .filter(item => item.distance <= threshold)
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map(({ aid, name }) => ({ aid, name }));
}

/**
 * 在已验证的 Owner 名录快照上执行查询。刷新需要上层真实拉取并回读，不能在此处把快照当作成功。
 */
export function queryOwnerDirectory(
  directory: Record<string, any>,
  query: DirectoryQuery,
  selfAid: string,
  ownerAid: string,
  local?: DirectoryLocalState,
): { message: string; data: Record<string, unknown> } {
  const base = { selfAid, ownerAid, path: "/data/directories/v2/contacts.json" };
  if (query.action === "refresh") {
    throw new AunFsError("UNSUPPORTED", "名录刷新必须由上层执行真实拉取并回读，不能使用当前快照冒充成功");
  }
  const entries = entriesFromDirectory(directory, ownerAid, local);
  if (query.action === "blocked") {
    const allEntries = entriesFromDirectory(directory, ownerAid, local, true);
    const ownerBlocked = new Set<string>();
    for (const item of Array.isArray(directory.blocked_aids) ? directory.blocked_aids : []) {
      const aid = typeof item === "string" ? item : item?.target_id;
      if (typeof aid === "string") ownerBlocked.add(aid);
    }
    const localBlocked = new Set(local?.blockedAids ?? []);
    const blocked = [...new Set([...ownerBlocked, ...localBlocked])].sort().map(aid => {
      const entry = allEntries.find(item => item.aid === aid);
      return { aid, name: entry?.name ?? null, ...(entry?.type ? { type: entry.type } : {}), inDirectory: !!entry,
        source: ownerBlocked.has(aid) && localBlocked.has(aid) ? "local,owner" : ownerBlocked.has(aid) ? "owner" : "local",
        contactable: false };
    });
    return { message: `已屏蔽主体（${blocked.length} 项）：\n${blocked.map(item => `${item.aid} ${item.name ?? ""}`).join("\n")}`, data: { ...base, action: "blocked", entries: blocked } };
  }
  if (query.action === "info") {
    const rawTarget = query.target!.trim();
    const target = rawTarget.replace(/^@/, "");
    let matches: Array<Record<string, any>>;
    let matchedBy: "aid" | "name";
    let matchKind: "exact" | "fuzzy" | undefined;
    if (AID.test(normalizeDirectoryText(target))) {
      matchedBy = "aid";
      matches = entries.filter(entry => normalizeDirectoryText(entry.aid) === normalizeDirectoryText(target));
    } else {
      matchedBy = "name";
      matches = entries.filter(entry => namesOf(entry, local).some(value => sameName(value, target)));
      if (matches.length) matchKind = "exact";
      else if (normalizeDirectoryText(target).length >= 2) {
        matches = entries.filter(entry => namesOf(entry, local)
          .some(value => normalizeDirectoryText(value).includes(normalizeDirectoryText(target))));
        if (matches.length) matchKind = "fuzzy";
      }
    }
    const truncated = Math.max(0, matches.length - (query.limit || MAX_INFO_MATCHES));
    const output = matches.slice(0, query.limit || MAX_INFO_MATCHES).map(entry => outputEntry(entry, ownerAid, local, true));
    if (!output.length) {
      const suggestions = matchedBy === "name" ? nearestSuggestions(entries, target, local) : [];
      throw new DirectoryQueryError(query.legacyShow ? "DIRECTORY_NOT_FOUND" : "NOT_FOUND", `Owner 名录中未找到联系人：${rawTarget}${suggestions.length ? `；可能是：${suggestions.map(item => `${item.name}（${item.aid}）`).join("、")}` : ""}`, { matchedBy, suggestions, synced: false });
    }
    const data: Record<string, unknown> = { ...base, action: "info", entries: output, matchedBy, ...(matchKind ? { matchKind } : {}), ...(truncated ? { truncated } : {}), ...(output.length === 1 ? { entry: output[0] } : {}), synced: false };
    return { message: `名录详情：\n${JSON.stringify(output, null, 2)}`, data };
  }
  const paContext = new Set<string>([
    ...(Array.isArray(directory.open_pa_context) ? directory.open_pa_context : []),
    ...(Array.isArray(directory.openPaContext) ? directory.openPaContext : []),
  ].filter((aid): aid is string => typeof aid === "string"));
  const reserved = new Set([selfAid, ownerAid, directory.owner?.aid, directory.personal_assistant?.aid]);
  const blocked = blockedSet(directory, local);
  const totalTeam = [...new Set((local?.teamAids ?? []).map(aid => aid.trim()))].filter(aid => aid && !reserved.has(aid) && !blocked.has(aid));
  const visibleTeam = totalTeam.slice(0, 50);
  const teamEntries = query.scope === "my-agent-team"
    ? visibleTeam.map(aid => entries.find(entry => entry.aid === aid) ?? { aid, name: aid })
    : entries;
  const filtered = teamEntries.filter(entry => matchesScope(entry, query, ownerAid, local, paContext));
  if (query.scope !== "my-agent-team") filtered.sort((left, right) => Number(isInternal(right, ownerAid)) - Number(isInternal(left, ownerAid))
    || normalizeDirectoryText(left.name ?? left.aid).localeCompare(normalizeDirectoryText(right.name ?? right.aid))
    || String(left.aid).localeCompare(String(right.aid)));
  const offset = (query.page - 1) * query.limit;
  if (!Number.isSafeInteger(offset)) throw new AunFsError("INVALID_REQUEST", "名录页码超出范围");
  const page = filtered.slice(offset, offset + query.limit).map(entry => outputEntry(entry, ownerAid, local));
  const data: Record<string, unknown> = { ...base, action: "list", entries: page, total: filtered.length, page: query.page, limit: query.limit, hasMore: offset + page.length < filtered.length,
    ...(query.scope === "my-agent-team" && totalTeam.length > 50 ? { myAgentTeamTotal: totalTeam.length, myAgentTeamDropped: totalTeam.length - 50 } : {}) };
  return { message: `Owner 名录（第 ${query.page} 页，共 ${filtered.length} 项）：\n${page.map(entry => `${entry.aid} ${entry.name ?? ""}`).join("\n")}`, data };
}
// 查询模块保持纯函数边界，远端拉取由插件上层提供。

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Ajv from "ajv";
import type { AunFsReader } from "../../plugin";
import { collaborationDeadlineSignal, deriveCollaborationChain, type CollaborationParent } from "./collaboration-context";
import { AID_PATTERN } from "../../aid-pattern";
import { isAunCollectionRequest, type AunPeerMessageRecord, type AunPeerMessagingPort } from "./peer-messaging";

type JsonObject = Record<string, unknown>;
type RemoteAction = "list" | "info" | "discover" | "devices" | "call" | "result";
export interface RemoteAbilityCommand {
  action: RemoteAction;
  providerAid?: string;
  abilityPath?: string;
  requestId?: string;
  selfAid?: string;
  options: Record<string, string | boolean>;
}
export interface RemoteAbilityResponse { ok: boolean; message: string; data: JsonObject }
export class AunRemoteAbilityError extends Error {
  constructor(readonly code: string, message: string, readonly data: JsonObject = {}) { super(message); }
}
export const AUN_REMOTE_ABILITY_USAGE = [
  "mab aun ability remote list <ProviderAID> [path] [--search <关键词>] [--page N --limit N] [--usage] [--full]",
  "mab aun ability remote info <ProviderAID> <path> [--definition-id <id>] [--usage] [--full]",
  "mab aun ability remote discover <ProviderAID> [path] [--window 5s]",
  "mab aun ability remote devices <ProviderAID> <path> --discovery <id>",
  "mab aun ability remote call <ProviderAID> <path> [--params '<JSON对象>' | --params-file <文件>] [--device-id <id>] [--discovery <id>] [--timeout 60s] [--dry-run]",
  "mab aun ability remote call --plan <plan-id>",
  "mab aun ability remote result <原request-id> [--wait 30s]",
  "所有命令可选 --self <本工程已连接AID> --json；发现和调用的许可由 Provider 判断。",
].join("\n");
const optionNames: Record<RemoteAction, string[]> = {
  list: ["path", "search", "page", "limit", "full", "refresh", "usage", "discovery"],
  info: ["discovery", "definition-id", "usage", "refresh", "full"],
  discover: ["path", "window", "full"], devices: ["path", "discovery"],
  call: ["discovery", "definition-id", "device-id", "params", "params-file", "timeout", "ttl", "operation-id", "dry-run", "plan"],
  result: ["wait"],
};
const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const aidPattern = AID_PATTERN;
const pathPattern = /^[a-z][a-z0-9._-]*(?:\/[a-z][a-z0-9._-]*)+$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
function ensure(condition: unknown, code: string, message: string, data: JsonObject = {}): asserts condition {
  if (!condition) throw new AunRemoteAbilityError(code, message, data);
}
function seconds(value: string, maximum = 3600): number {
  const match = /^(\d+)(s|m)?$/.exec(value);
  const count = match ? Number(match[1]) * (match[2] === "m" ? 60 : 1) : NaN;
  ensure(Number.isSafeInteger(count) && count >= 1 && count <= maximum, "ARGUMENT_INVALID", `时限必须为 1–${maximum} 整数秒`);
  return count;
}
function validDevice(value: unknown): value is string { return typeof value === "string" && idPattern.test(value); }
function checkPath(value: unknown): asserts value is string {
  ensure(typeof value === "string" && value.length <= 256 && pathPattern.test(value), "CONTRACT_INVALID", "必须提供精确的 Ability 路径");
}

/** 接受 ability remote、remote 或子命令参数；身份选择交给 AUN 的认证管理入口。 */
export function parseRemoteAbilityCommand(input: readonly string[]): RemoteAbilityCommand {
  let argv = [...input];
  if (argv[0] === "aun") argv = argv.slice(1);
  if (argv[0] === "ability") argv = argv.slice(1);
  if (argv[0] === "remote") argv = argv.slice(1);
  const action = argv.shift() as RemoteAction;
  ensure(Object.hasOwn(optionNames, action), "ARGUMENT_INVALID", AUN_REMOTE_ABILITY_USAGE);
  const options: Record<string, string | boolean> = Object.create(null);
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    ensure(typeof arg === "string" && !arg.includes("\0"), "ARGUMENT_INVALID", "命令参数无效");
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    const name = arg.slice(2);
    ensure(arg.startsWith("--") && [...optionNames[action], "self", "format", "json"].includes(name) && !Object.hasOwn(options, name), "ARGUMENT_INVALID", `未知或重复参数：${arg}`);
    if (["refresh", "usage", "full", "dry-run", "json"].includes(name)) options[name] = true;
    else {
      ensure(argv[i + 1] && !argv[i + 1].startsWith("--"), "ARGUMENT_INVALID", `${arg} 缺少值`);
      options[name] = argv[++i];
    }
  }
  const selfAid = options.self as string | undefined;
  ensure(!selfAid || selfAid.length <= 256 && aidPattern.test(selfAid), "ARGUMENT_INVALID", "--self 必须是本工程已连接的合法 AID");
  ensure(!options.format || options.format === "json", "ARGUMENT_INVALID", "仅支持 --format json");
  if (action === "call" && options.plan) {
    ensure(positional.length === 0 && Object.keys(options).every(key => ["plan", "format", "json", "self"].includes(key)) && idPattern.test(String(options.plan)), "ARGUMENT_INVALID", "--plan 不能与调用参数混用");
    return { action, selfAid, options };
  }
  const optionalPath = ["list", "discover", "devices"].includes(action);
  ensure(positional.length === (["info", "call"].includes(action) ? 2 : 1) || optionalPath && positional.length === 2, "ARGUMENT_INVALID", AUN_REMOTE_ABILITY_USAGE);
  ensure(!(positional[1] && options.path), "ARGUMENT_INVALID", "路径不可在位置参数和 --path 中重复指定");
  if (action === "result") {
    ensure(idPattern.test(positional[0]), "ARGUMENT_INVALID", "原请求标识无效");
    if (options.wait) seconds(String(options.wait), 60);
    return { action, requestId: positional[0], selfAid, options };
  }
  const providerAid = positional[0], abilityPath = positional[1] ?? options.path as string | undefined;
  ensure(providerAid.length <= 256 && aidPattern.test(providerAid), "ARGUMENT_INVALID", "必须提供精确的 Provider AID");
  if (abilityPath) checkPath(abilityPath);
  for (const name of ["definition-id", "operation-id", "discovery"]) if (options[name]) ensure(idPattern.test(String(options[name])), "ARGUMENT_INVALID", `${name} 标识无效`);
  if (options["device-id"]) ensure(validDevice(options["device-id"]), "ARGUMENT_INVALID", "设备标识无效");
  for (const name of ["timeout", "ttl"]) if (options[name]) seconds(String(options[name]));
  if (options.window) seconds(String(options.window), 30);
  for (const [name, maximum] of [["page", 1_000_000], ["limit", 100]] as const) if (options[name]) {
    ensure(/^[1-9]\d*$/.test(String(options[name])) && Number(options[name]) <= maximum, "ARGUMENT_INVALID", `${name} 必须为 1–${maximum} 的整数`);
  }
  ensure(!options.search || String(options.search).length <= 256, "ARGUMENT_INVALID", "搜索关键词最多 256 字符");
  ensure(!(options.refresh && options.discovery), "ARGUMENT_INVALID", "固定发现快照不能与 --refresh 混用");
  ensure(!(options.params && options["params-file"]), "ARGUMENT_INVALID", "--params 与 --params-file 互斥");
  if (action === "devices") ensure(abilityPath && options.discovery, "ARGUMENT_INVALID", "devices 需要路径和 --discovery");
  if (action === "call") ensure(abilityPath !== "protocol/discover", "ARGUMENT_INVALID", "protocol/discover 请使用 remote discover");
  return { action, providerAid, abilityPath, selfAid, options };
}

interface Capability extends JsonObject { path: string; definition_id: string; detail_ref: string; devices?: string[] }
interface Directory extends JsonObject { schema?: string; publisher: string; capabilities: Capability[]; skill_ref?: string }
interface Definition extends Capability { params_schema: JsonObject; result_schema: JsonObject }
interface Contract { definition: Definition; release?: JsonObject; usage?: JsonObject }
interface Snapshot { id: string; selfAid: string; provider: string; source: "published" | "online"; fetchedAt: number; expiresAt: number; directory: Directory; capabilities: Capability[]; collaborationDevices?: string[] }
interface Plan { id: string; selfAid: string; provider: string; path: string; contract: Contract; deviceId?: string; collection?: boolean; params: JsonObject; timeout: number; ttl: number; operationId: string; fingerprint: string; expiresAt: number; collaboration?: { parent?: CollaborationParent } }
interface Call { requestId: string; selfAid: string; provider: string; path: string; operationId: string; payload: JsonObject; deviceId?: string; collection?: boolean; contract?: Contract; discoveryIndex?: Directory; fingerprint?: string; sent: boolean | null; createdAt: number; error?: JsonObject }
interface State { version: 1; snapshots: Snapshot[]; plans: Plan[]; calls: Call[] }
const serials = new Map<string, Promise<unknown>>();
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : isObject(value) ? `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value);
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function bounded(value: unknown, maximum = 128 * 1024): void {
  ensure(Buffer.byteLength(JSON.stringify(value) ?? "") <= maximum, "INPUT_TOO_LARGE", "远端资料超过读取预算");
  const visit = (item: unknown, depth: number): void => {
    ensure(depth <= 32, "INPUT_TOO_DEEP", "远端资料超过嵌套上限");
    if (Array.isArray(item)) item.forEach(child => visit(child, depth + 1));
    else if (isObject(item)) Object.values(item).forEach(child => visit(child, depth + 1));
  };
  visit(value, 0);
}
function sameProviderPath(reference: unknown, provider: string): string {
  ensure(typeof reference === "string" && reference.startsWith(`${provider}:/`), "CONTRACT_INVALID", "能力资料引用必须属于同一 Provider");
  const path = reference.slice(provider.length + 1);
  ensure(path.length <= 2048 && !/[\\\x00-\x20\x7f%?#]/.test(path) && path.slice(1).split("/").every(part => part && part !== "." && part !== ".."), "CONTRACT_INVALID", "能力资料引用不是规范文件路径");
  return path;
}
function parseCapability(value: unknown, provider: string, devices?: string[]): Capability {
  ensure(isObject(value), "CONTRACT_INVALID", "能力目录条目无效");
  checkPath(value.path);
  ensure(typeof value.definition_id === "string" && idPattern.test(value.definition_id), "CONTRACT_INVALID", "definition_id 无效");
  sameProviderPath(value.detail_ref, provider);
  for (const key of ["usage_ref", "skill_ref"]) if (value[key] !== undefined) sameProviderPath(value[key], provider);
  if (value.release_id !== undefined) ensure(typeof value.release_id === "string" && /^[a-f0-9]{64}$/.test(value.release_id), "CONTRACT_INVALID", "release_id 必须是 SHA-256");
  const candidates = devices ?? value.devices;
  ensure(candidates === undefined || Array.isArray(candidates) && candidates.length <= 128 && candidates.every(validDevice), "CONTRACT_INVALID", "能力设备列表无效");
  return { ...value, path: value.path, definition_id: value.definition_id, detail_ref: String(value.detail_ref), ...(candidates ? { devices: [...new Set(candidates)].sort() } : {}) };
}
function parseDirectory(value: unknown, provider: string): Directory {
  bounded(value);
  ensure(isObject(value) && typeof value.schema === "string" && /^aun\.ability\.index\.v[1-9][0-9]{0,8}$/.test(value.schema), "PROFILE_UNSUPPORTED", "不支持的 Ability 目录格式");
  ensure(value.publisher === provider && Array.isArray(value.capabilities), "CONTRACT_INVALID", "能力目录的 publisher 或 capabilities 无效");
  if (value.catalog_revision !== undefined) ensure(Number.isSafeInteger(value.catalog_revision) && Number(value.catalog_revision) >= 0, "CONTRACT_INVALID", "目录修订号无效");
  if (value.skill_ref !== undefined) sameProviderPath(value.skill_ref, provider);
  return { ...value, schema: value.schema, publisher: provider, capabilities: value.capabilities.map(row => parseCapability(row, provider)), ...(value.skill_ref ? { skill_ref: String(value.skill_ref) } : {}) };
}
function failure(error: unknown, base: JsonObject = {}): RemoteAbilityResponse {
  const known = error instanceof AunRemoteAbilityError;
  return { ok: false, message: error instanceof Error ? error.message : "远端能力处理失败", data: {
    stage: "validation", sent: false, ...base, code: known ? error.code : "REMOTE_ABILITY_FAILED", ...(known ? error.data : {}),
  } };
}
const response = (data: JsonObject, ok = true, message = "远端能力查询完成"): RemoteAbilityResponse => ({ ok, message, data });
const isNotFound = (error: unknown): boolean => isObject(error) && (["ENOENT", "NOT_FOUND", "OBJECT_NOT_FOUND", "STORAGE_NOT_FOUND", "FS_NOT_FOUND"].includes(String(error.code)) || error.status === 404);

/** 完全使用本工程的文件读取端口和加密请求账本，不加载 EvolCore 或其他插件。 */
export class AunRemoteAbilityService {
  private readonly file: string;
  private readonly now: () => number;
  private readonly ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
  constructor(private readonly options: { selfAid: string; dataDir: string; readAunFile: AunFsReader; peerMessaging: AunPeerMessagingPort; now?: () => number; collaboration?: { parent?: CollaborationParent } }) {
    ensure(aidPattern.test(options.selfAid) && options.selfAid.length <= 256, "IDENTITY_INVALID", "当前调用身份无效");
    this.file = join(options.dataDir, "remote-ability", `${options.selfAid}.json`);
    this.now = options.now ?? Date.now;
  }
  private async state(): Promise<State> {
    let raw: string;
    try {
      ensure((await stat(this.file)).size <= 32 * 1024 * 1024, "STATE_INVALID", "能力调用账本超过 32 MiB");
      raw = await readFile(this.file, "utf8");
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, snapshots: [], plans: [], calls: [] }; throw error; }
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new AunRemoteAbilityError("STATE_INVALID", "能力调用账本损坏"); }
    ensure(isObject(value) && value.version === 1 && ["snapshots", "plans", "calls"].every(key => Array.isArray(value[key])), "STATE_INVALID", "能力调用账本格式无效");
    const state = value as unknown as State;
    ensure(state.snapshots.length <= 256 && state.plans.length <= 256 && state.calls.length <= 2048
      && [...state.snapshots, ...state.plans, ...state.calls].every(row => isObject(row) && row.selfAid === this.options.selfAid), "STATE_INVALID", "能力调用账本超限或身份不符");
    return state;
  }
  private async update<T>(mutate: (state: State) => T): Promise<T> {
    const next = (serials.get(this.file) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const state = await this.state(), result = mutate(state);
      state.snapshots = state.snapshots.filter(item => item.expiresAt > this.now()).slice(-256);
      state.plans = state.plans.filter(item => item.expiresAt > this.now()).slice(-256);
      ensure(state.calls.length <= 2048, "STATE_FULL", "能力调用账本已满，请归档后继续");
      const text = `${JSON.stringify(state)}\n`;
      ensure(Buffer.byteLength(text) <= 32 * 1024 * 1024, "STATE_FULL", "能力调用账本超过字节预算");
      const directory = join(this.options.dataDir, "remote-ability");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, this.file);
      } finally { await rm(temporary, { force: true }); }
      return result;
    });
    serials.set(this.file, next);
    try { return await next; } finally { if (serials.get(this.file) === next) serials.delete(this.file); }
  }
  private async read(provider: string, path: string): Promise<string> {
    const text = await this.options.readAunFile(provider, path, { sourceAid: this.options.selfAid, maxBytes: 128 * 1024, timeoutMs: 30_000 });
    ensure(Buffer.byteLength(text) <= 128 * 1024, "INPUT_TOO_LARGE", "能力资料超过 128 KiB");
    return text;
  }
  private async json(provider: string, path: string): Promise<unknown> {
    const text = await this.read(provider, path);
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new AunRemoteAbilityError("CONTRACT_INVALID", "能力资料不是完整 JSON"); }
    bounded(value); return value;
  }
  private async snapshot(command: RemoteAbilityCommand): Promise<Snapshot> {
    const provider = command.providerAid!, state = await this.state();
    if (command.options.discovery) {
      const snapshot = state.snapshots.find(item => item.id === command.options.discovery && item.provider === provider);
      ensure(snapshot, "DISCOVERY_NOT_FOUND", "指定发现快照不存在或不属于当前 Provider");
      ensure(snapshot.expiresAt > this.now(), "DISCOVERY_EXPIRED", "发现证据已过期，请显式重新发现");
      return snapshot;
    }
    const cached = state.snapshots.filter(item => item.provider === provider && item.expiresAt > this.now()).reverse()
      .sort((a, b) => Number(b.source === "online") - Number(a.source === "online") || b.fetchedAt - a.fetchedAt)[0];
    if (cached && !command.options.refresh) return cached;
    let directory: Directory;
    try { directory = parseDirectory(await this.json(provider, "/.well-known/ability/index.json"), provider); }
    catch (error) { if (!isNotFound(error)) throw error; directory = parseDirectory(await this.json(provider, "/ability/index.json"), provider); }
    const snapshot: Snapshot = { id: `discovery-${randomUUID()}`, selfAid: this.options.selfAid, provider, source: "published", fetchedAt: this.now(), expiresAt: this.now() + 300_000, directory, capabilities: directory.capabilities };
    await this.update(state => { state.snapshots.push(snapshot); });
    return snapshot;
  }
  private merge(snapshot: Snapshot): Capability[] {
    const rows = new Map<string, Capability>();
    for (const row of snapshot.capabilities) {
      const key = `${row.path}\n${row.definition_id}\n${String(row.release_id ?? "")}`, previous = rows.get(key);
      if (previous) {
        const { devices: _a, ...a } = previous, { devices: _b, ...b } = row;
        ensure(isDeepStrictEqual(a, b), "CONTRACT_CHANGED", "同一能力声明在不同设备间不一致");
        previous.devices = [...new Set([...(previous.devices ?? []), ...(row.devices ?? [])])].sort();
      } else rows.set(key, structuredClone(row));
    }
    return [...rows.values()];
  }
  private select(snapshot: Snapshot, command: RemoteAbilityCommand): Capability {
    const rows = this.merge(snapshot).filter(row => row.path === command.abilityPath && (!command.options["definition-id"] || row.definition_id === command.options["definition-id"]));
    ensure(rows.length > 0, "ABILITY_NOT_FOUND", "目录中没有所选路径和契约");
    ensure(rows.length === 1, "CONTRACT_SELECTION_REQUIRED", "同一路径存在多个契约，请指定 --definition-id", { definitions: rows.map(row => row.definition_id) });
    return rows[0];
  }
  private validate(schema: JsonObject, value: unknown, code: string): void {
    bounded(value, 1024 * 1024);
    let validate;
    try { validate = this.ajv.compile(schema); }
    catch { throw new AunRemoteAbilityError("CONTRACT_INVALID", "契约的 JSON Schema 无效或引用不可解析"); }
    ensure(validate(value), code, "内容不符合当前能力的 JSON Schema", { schema_errors: validate.errors?.map(error => ({ instancePath: error.instancePath, keyword: error.keyword, params: error.params })) });
  }
  private async contract(snapshot: Snapshot, row: Capability): Promise<Contract> {
    const raw = await this.json(snapshot.provider, sameProviderPath(row.detail_ref, snapshot.provider));
    ensure(isObject(raw), "CONTRACT_INVALID", "L3 能力契约必须是对象");
    const released = Object.hasOwn(raw, "definition") || typeof raw.schema === "string" && raw.schema.startsWith("aun.ability.release.");
    const value = released ? raw.definition : raw;
    ensure(isObject(value) && value.path === row.path && value.definition_id === row.definition_id, "CONTRACT_CHANGED", "L3 的路径或 definition_id 与目录不一致");
    ensure(isObject(value.params_schema) && isObject(value.result_schema) && Array.isArray(value.effects) && value.effects.every(item => typeof item === "string")
      && typeof value.auth_required === "boolean" && typeof value.require_confirm === "boolean" && Array.isArray(value.allowed_modes) && value.allowed_modes.includes("explicit"), "CONTRACT_INVALID", "能力契约缺少 schema、授权、确认或显式模式字段");
    const published = snapshot.directory.capabilities.filter(candidate => candidate.path === row.path && candidate.definition_id === row.definition_id);
    const publishedPath = snapshot.directory.capabilities.some(candidate => candidate.path === row.path);
    ensure(snapshot.source !== "online" || !publishedPath || published.length > 0, "CONTRACT_CHANGED", "在线能力与当前发布目录的契约不一致");
    for (const candidate of [row, ...published]) {
      ensure(candidate.definition_id === row.definition_id, "CONTRACT_CHANGED", "在线能力与当前目录的契约不一致");
      if (candidate.release_id !== undefined && row.release_id !== undefined) ensure(candidate.release_id === row.release_id, "CONTRACT_CHANGED", "在线能力与目录的 release_id 不一致");
      for (const name of ["params_schema", "result_schema", "effects", "auth_required", "require_confirm", "allowed_modes", "idempotency", "aggregation", "dedupe_retention_seconds"]) {
        if (Object.hasOwn(candidate, name)) ensure(isDeepStrictEqual(candidate[name], value[name]), "CONTRACT_CHANGED", `目录和 L3 的 ${name} 不一致`);
      }
    }
    try { this.ajv.compile(value.params_schema); this.ajv.compile(value.result_schema); }
    catch { throw new AunRemoteAbilityError("CONTRACT_INVALID", "能力契约的 JSON Schema 无效"); }
    const definition = value as unknown as Definition;
    if (!released) return { definition };
    ensure(raw.schema === "aun.ability.release.v1" && typeof raw.plugin_version === "string" && /^\d+\.\d+\.\d+$/.test(raw.plugin_version) && isObject(raw.usage), "PROFILE_UNSUPPORTED", "不支持的能力 release 格式");
    ensure(raw.release_id === digest({ plugin_version: raw.plugin_version, definition, usage: raw.usage }) && raw.release_id === row.release_id
      && (row.plugin_version === undefined || row.plugin_version === raw.plugin_version), "CONTRACT_CHANGED", "能力 release 摘要或发布版本与目录不一致");
    this.validateUsage(raw.usage, definition);
    return { definition, usage: raw.usage, release: { schema: raw.schema, release_id: raw.release_id, plugin_version: raw.plugin_version } };
  }
  private validateUsage(usage: JsonObject, definition: Definition): void {
    ensure(usage.schema === "aun.ability.usage.v1" && usage.path === definition.path && usage.definition_id === definition.definition_id
      && Array.isArray(usage.examples) && usage.examples.length > 0 && usage.examples.every(example => isObject(example) && isObject(example.params))
      && Array.isArray(usage.result_processing) && usage.result_processing.length > 0 && usage.result_processing.every(item => typeof item === "string"), "CONTRACT_INVALID", "能力使用说明与所选契约不一致");
    for (const example of usage.examples) this.validate(definition.params_schema, (example as JsonObject).params, "CONTRACT_INVALID");
  }
  private devices(snapshot: Snapshot, abilityPath: string): JsonObject[] {
    return this.merge(snapshot).filter(row => row.path === abilityPath).flatMap(row => (row.devices ?? []).map(device_id => ({ device_id, ability_path: row.path, definition_id: row.definition_id, release_id: row.release_id, source: snapshot.source, ...(snapshot.source === "online" && snapshot.collaborationDevices?.includes(device_id) ? { agent_bridge_collaboration: { versions: [1] } } : {}) })));
  }
  private view(snapshot: Snapshot, command: RemoteAbilityCommand): JsonObject {
    let rows = this.merge(snapshot).filter(row => !command.abilityPath || row.path === command.abilityPath);
    const search = String(command.options.search ?? "").normalize("NFKC").toLocaleLowerCase();
    if (search) rows = rows.filter(row => [row.path, row.name, row.summary, row.description].some(value => typeof value === "string" && value.normalize("NFKC").toLocaleLowerCase().includes(search)));
    const page = Number(command.options.page ?? 1), limit = Number(command.options.limit ?? 20), offset = (page - 1) * limit;
    const selected = rows.slice(offset, offset + limit);
    const nextPage = offset + selected.length < rows.length ? page + 1 : null;
    const searchOption = command.options.search ? ` --search '${String(command.options.search).replaceAll("'", "'\\''")}'` : "";
    const directory = Object.fromEntries(Object.entries(snapshot.directory).filter(([key]) => key !== "capabilities"));
    return { subject_aid: snapshot.provider, provider_aid: snapshot.provider, discovery_id: snapshot.id, source: snapshot.source, directory_schema: snapshot.directory.schema, directory, fetched_at: snapshot.fetchedAt, expires_at: snapshot.expiresAt,
      stale: snapshot.expiresAt <= this.now(), view: command.options.full ? "full" : "compact",
      capabilities: command.options.full ? selected : selected.map(row => ({ path: row.path, name: row.name, summary: row.summary ?? row.description, definition_id: row.definition_id, release_id: row.release_id, device_count: row.devices?.length ?? 0, effects: row.effects, auth_required: row.auth_required, require_confirm: row.require_confirm })),
      total: rows.length, page, limit, has_more: nextPage !== null, pagination: { page, limit, total: rows.length, returned: selected.length, next_page: nextPage,
        next_command: nextPage ? `mab aun ability remote list ${snapshot.provider}${command.abilityPath ? ` ${command.abilityPath}` : ""} --discovery ${snapshot.id} --page ${nextPage} --limit ${limit}${command.options.full ? " --full" : ""}${searchOption} --json` : null } };
  }
  private async usage(provider: string, reference: unknown): Promise<JsonObject | undefined> {
    if (!reference) return undefined;
    const path = sameProviderPath(reference, provider), text = await this.read(provider, path);
    try { const value: unknown = JSON.parse(text); bounded(value); return isObject(value) ? value : { reference, text }; }
    catch (error) { if (error instanceof AunRemoteAbilityError) throw error; return { reference, text }; }
  }

  async execute(input: RemoteAbilityCommand | readonly string[], signal?: AbortSignal): Promise<RemoteAbilityResponse> {
    try {
      const command = Array.isArray(input) ? parseRemoteAbilityCommand(input) : input as RemoteAbilityCommand;
      ensure(!command.selfAid || command.selfAid === this.options.selfAid, "IDENTITY_MISMATCH", "命令身份与已认证连接不一致");
      if (command.action === "result") return await this.result(command, signal);
      signal?.throwIfAborted();
      if (command.action === "call" && command.options.plan) {
        const plan = (await this.state()).plans.find(row => row.id === command.options.plan);
        ensure(plan && plan.expiresAt > this.now(), "PLAN_EXPIRED", "调用计划不存在或已过期");
        return await this.dispatch(plan, signal);
      }
      if (command.action === "discover") {
        let directory: Directory;
        try { directory = (await this.snapshot({ ...command, options: { ...command.options, refresh: true } })).directory; }
        catch (error) { if (!isNotFound(error)) throw error; directory = { publisher: command.providerAid!, capabilities: [], unpublished: true }; }
        return await this.discover(command, directory, signal);
      }
      const snapshot = await this.snapshot(command);
      if (command.action === "devices") return response({ provider_aid: snapshot.provider, discovery_id: snapshot.id, ability_path: command.abilityPath, devices: this.devices(snapshot, command.abilityPath!) });
      if (command.action === "list") {
        const data = this.view(snapshot, command);
        if (command.options.usage && snapshot.directory.skill_ref) data.usage = { untrusted: true, reference: snapshot.directory.skill_ref, content: await this.usage(snapshot.provider, snapshot.directory.skill_ref) };
        return response(data);
      }
      const row = this.select(snapshot, command), contract = await this.contract(snapshot, row);
      if (command.action === "info") {
        const data: JsonObject = { provider_aid: snapshot.provider, discovery_id: snapshot.id, source: snapshot.source, fetched_at: snapshot.fetchedAt, expires_at: snapshot.expiresAt,
          definition: contract.definition, definition_id: contract.definition.definition_id, detail_ref: row.detail_ref, release: contract.release,
          devices: this.devices(snapshot, command.abilityPath!), call_permission: { allowed: true, scope: "caller_validation_only", provider_authorized: false } };
        if (command.options.usage) {
          const usage = contract.usage ?? await this.usage(snapshot.provider, row.usage_ref ?? snapshot.directory.skill_ref);
          if (isObject(usage) && usage.schema === "aun.ability.usage.v1") this.validateUsage(usage, contract.definition);
          if (usage) data.usage = { untrusted: true, reference: contract.usage ? row.detail_ref : row.usage_ref ?? snapshot.directory.skill_ref, content: usage };
        }
        if (command.options.full) data.capability = row;
        return response(data);
      }
      return await this.call(command, snapshot, row, contract, signal);
    } catch (error) { return failure(error); }
  }
  private async call(command: RemoteAbilityCommand, snapshot: Snapshot, row: Capability, contract: Contract, signal?: AbortSignal): Promise<RemoteAbilityResponse> {
    let raw = command.options.params ?? "{}";
    if (command.options["params-file"]) {
      const file = String(command.options["params-file"]);
      ensure((await stat(file)).size <= 128 * 1024, "PARAMS_INVALID", "参数文件超过 128 KiB");
      raw = await readFile(file, "utf8");
    }
    let params: unknown;
    try { params = JSON.parse(String(raw)); } catch { throw new AunRemoteAbilityError("PARAMS_INVALID", "--params 必须是完整 JSON 对象"); }
    ensure(isObject(params), "PARAMS_INVALID", "能力参数必须是 JSON 对象");
    this.validate(contract.definition.params_schema, params, "PARAMS_INVALID");
    const collection = isAunCollectionRequest({ type: "ability", ability_path: row.path, params });
    const candidates = row.devices ?? [], selected = command.options["device-id"] as string | undefined;
    if (collection) ensure(!selected && params.device_id === undefined && params.deviceId === undefined, "ABILITY_DEVICE_NOT_ALLOWED", "device/status 的 read 按 AID 收集设备，不指定目标设备");
    else {
      ensure(candidates.length > 0, "DEVICE_EVIDENCE_REQUIRED", "缺少设备证据，请先显式 remote discover", { devices: [] });
      ensure(selected || candidates.length === 1, "DEVICE_SELECTION_REQUIRED", "多个设备匹配，请明确 --device-id", { devices: this.devices(snapshot, row.path) });
      ensure(candidates.includes(selected ?? candidates[0]), "DEVICE_EVIDENCE_REQUIRED", "指定设备不在匹配能力的有效发现证据中");
    }
    const deviceId = collection ? undefined : selected ?? candidates[0];
    const operationId = String(command.options["operation-id"] ?? `op-${randomUUID()}`), timeout = seconds(String(command.options.timeout ?? "60s")), ttl = seconds(String(command.options.ttl ?? `${timeout}s`));
    if (this.options.collaboration) ensure(snapshot.source === "online" && deviceId && snapshot.collaborationDevices?.includes(deviceId), "COLLABORATION_UNSUPPORTED", "所选设备未在本次有效在线发现中声明协作 v1 支持，请重新发现或选择支持的设备");
    const fingerprint = digest({ provider: snapshot.provider, path: row.path, definition: contract.definition, deviceId, params, operationId,
      ...(this.options.collaboration ? { agent_bridge_collaboration: this.options.collaboration } : {}) });
    const existing = (await this.state()).calls.find(call => call.operationId === operationId && call.provider === snapshot.provider);
    if (existing) {
      ensure(existing.fingerprint === fingerprint, "OPERATION_ID_CONFLICT", "operation_id 已绑定不同的能力、设备、契约或参数");
      return this.query(existing, 0, signal);
    }
    const plan: Plan = { id: `plan-${randomUUID()}`, selfAid: this.options.selfAid, provider: snapshot.provider, path: row.path, contract, deviceId, collection, params, operationId, fingerprint, timeout, ttl, expiresAt: Math.min(snapshot.expiresAt, this.now() + 60_000), ...(this.options.collaboration ? { collaboration: this.options.collaboration } : {}) };
    if (command.options["dry-run"]) {
      await this.update(state => { state.plans.push(plan); });
      return response({ plan_id: plan.id, provider_aid: plan.provider, ability_path: plan.path, definition_id: row.definition_id, device_id: plan.deviceId, operation_id: plan.operationId, params, sent: false, expires_at: plan.expiresAt, require_confirm: contract.definition.require_confirm, provider_authorized: false }, true, "调用计划已保存，尚未发送");
    }
    return this.dispatch(plan, signal);
  }
  private async dispatch(plan: Plan, signal?: AbortSignal): Promise<RemoteAbilityResponse> {
    signal?.throwIfAborted();
    ensure(canonical(plan.collaboration) === canonical(this.options.collaboration), "COLLABORATION_CONTEXT_MISMATCH", "调用计划与当前可信协作上下文不一致，请重新发现");
    ensure(plan.expiresAt > this.now(), "PLAN_EXPIRED", "调用计划或设备证据已过期");
    const requestId = `call-${randomUUID()}`;
    const chain = this.options.collaboration ? deriveCollaborationChain({ selfAid: this.options.selfAid, targetAid: plan.provider, requestId,
      parent: this.options.collaboration.parent, now: this.now() }) : undefined;
    const deadline = chain ? collaborationDeadlineSignal(chain, signal, this.now()) : undefined;
    if (deadline) signal = deadline.signal;
    try {
      const ttl = chain ? Math.min(plan.ttl, Math.ceil((chain.deadlineAt - this.now()) / 1000)) : plan.ttl;
      const timeoutMs = chain ? Math.min(plan.timeout * 1000, chain.deadlineAt - this.now()) : plan.timeout * 1000;
      const call: Call = { requestId, selfAid: this.options.selfAid, provider: plan.provider, path: plan.path, operationId: plan.operationId, contract: plan.contract, deviceId: plan.deviceId, collection: plan.collection,
        fingerprint: plan.fingerprint, sent: null, createdAt: this.now(), payload: { type: "ability", role: "call", call_id: requestId, operation_id: plan.operationId, ability_path: plan.path, definition_id: plan.contract.definition.definition_id, params: plan.params, sent_at: this.now(), ttl, async: false, ...(chain ? { agent_bridge_collaboration: chain } : {}) } };
      // 在首次发送前绑定原请求；中断或发送异常后只能查询原请求，不自动重新派发。
      const claimed = await this.update(state => {
        const existing = state.calls.find(row => row.provider === call.provider && row.operationId === call.operationId);
        if (existing) { ensure(existing.fingerprint === call.fingerprint, "OPERATION_ID_CONFLICT", "operation_id 已绑定其他调用内容"); return existing; }
        state.calls.push(call); return call;
      });
      if (claimed.requestId !== requestId) return await this.query(claimed, 0, signal);
      if (signal?.aborted) {
        call.sent = false; await this.saveCall(call);
        return response({ ...this.base(call), code: "ABORTED", stage: "send", next_action: { action: "stop", resend_allowed: false } }, false, "调用已取消，未发送请求");
      }
      const started = Date.now();
      try {
        const record = await this.options.peerMessaging.send({ selfAid: call.selfAid, peerAid: call.provider, requestId, payload: call.payload, targetDeviceId: call.deviceId, ttlSeconds: ttl, waitMs: Math.min(timeoutMs, this.options.collaboration ? 5_000 : 30_000) });
        call.sent = true;
        await this.saveCall(call);
        if (!this.options.collaboration && record.status === "pending" && (call.collection || !record.response)) return await this.query(call, Math.max(0, timeoutMs - (Date.now() - started)), signal);
        return this.interpret(call, record);
      } catch (error) {
        call.error = { code: "EXECUTION_UNKNOWN", message: error instanceof Error ? error.message : "消息发送状态未知" };
        await this.saveCall(call);
        return this.pending(call, undefined, "EXECUTION_UNKNOWN", "发送状态未知，请查询原请求");
      }
    } finally { deadline?.dispose(); }
  }
  private async saveCall(call: Call): Promise<void> {
    await this.update(state => { const index = state.calls.findIndex(row => row.requestId === call.requestId); ensure(index >= 0, "REQUEST_NOT_FOUND", "原请求记录不存在"); state.calls[index] = call; });
  }
  private correlated(call: Call, record: AunPeerMessageRecord): void {
    ensure(record.selfAid === call.selfAid && record.peerAid === call.provider && record.requestId === call.requestId
      && record.targetDeviceId === call.deviceId && isDeepStrictEqual(record.payload, call.payload), "RESULT_INVALID", "请求账本的身份、设备或原始内容不匹配");
  }
  private matching(call: Call, payload: JsonObject): void {
    ensure(payload.type === "ability" && ["ack", "result"].includes(String(payload.role)) && payload.call_id === call.requestId && payload.operation_id === call.operationId
      && payload.ability_path === call.path && payload.definition_id === call.payload.definition_id, "RESULT_INVALID", "响应没有关联到原调用和契约");
  }
  private base(call: Call, record?: AunPeerMessageRecord): JsonObject {
    return { provider_aid: call.provider, ability_path: call.path, definition_id: call.contract?.definition.definition_id, device_id: call.deviceId,
      request_id: call.requestId, call_id: call.requestId, operation_id: call.operationId, sent: call.sent, stage: "result", transport_state: record?.status ?? "unknown",
      execution_state: "unknown", business_ok: null, result_validated: false, result: null, may_have_executed: call.sent !== false };
  }
  private pending(call: Call, record: AunPeerMessageRecord | undefined, code = "RESULT_PENDING", message = "业务结果未定，请查询原请求", data: JsonObject = {}): RemoteAbilityResponse {
    return response({ ...this.base(call, record), ...data, code, next_action: { command: `mab aun ability remote result ${call.requestId}`, resend_allowed: false } }, false, message);
  }
  private interpret(call: Call, record: AunPeerMessageRecord): RemoteAbilityResponse {
    try {
      this.correlated(call, record);
      if (call.collection) return this.collectionResult(call, record);
      const payload = record.response;
      if (!payload) return this.pending(call, record, record.status === "unknown" ? "EXECUTION_UNKNOWN" : "RESULT_PENDING");
      this.matching(call, payload);
      const reply = record.replies?.find(item => isDeepStrictEqual(item.payload, payload) && item.senderDeviceId === call.deviceId);
      ensure(reply, "RESULT_INVALID", "结果缺少所选设备的认证来源证据");
      if (payload.role === "ack" || ["accepted", "pending", "pending_confirmation", "executing"].includes(String(payload.execution_state))) {
        ensure(["accepted", "pending", "pending_confirmation", "executing"].includes(String(payload.execution_state)) && payload.result === undefined && payload.ok !== false, "RESULT_INVALID", "中间 ACK 格式无效");
        return this.pending(call, record, "RESULT_PENDING", "Provider 已受理，业务尚未完成", { ack_received: payload.role === "ack", execution_state: payload.execution_state });
      }
      ensure(payload.role === "result" && typeof payload.ok === "boolean" && ["completed", "succeeded", "not_executed", "failed", "unknown"].includes(String(payload.execution_state)), "RESULT_INVALID", "Ability 终态结构无效");
      const data = { ...this.base(call, record), execution_state: payload.execution_state, business_ok: payload.ok, result_validated: true };
      if (payload.ok) {
        ensure(["completed", "succeeded"].includes(String(payload.execution_state)) && call.contract, "RESULT_INVALID", "业务成功响应缺少终态或原契约");
        this.validate(call.contract.definition.result_schema, payload.result, "RESULT_INVALID");
        return response({ ...data, result: payload.result }, true, "远端能力执行完成");
      }
      ensure(isObject(payload.error) && typeof payload.error.code === "string" && payload.error.code.length > 0 && typeof payload.error.message === "string", "RESULT_INVALID", "业务失败响应缺少稳定错误码");
      return response({ ...data, code: payload.error.code, provider_error: payload.error, next_action: { action: "stop", resend_allowed: false } }, false, payload.error.message);
    } catch (error) { return this.pending(call, record, "RESULT_INVALID", error instanceof Error ? error.message : "结果校验失败"); }
  }
  private collectionResult(call: Call, record: AunPeerMessageRecord): RemoteAbilityResponse {
    const results = (record.replies ?? []).map(reply => {
      try {
        ensure(validDevice(reply.senderDeviceId) && call.contract, "RESULT_INVALID", "设备收集结果缺少认证设备或原始契约");
        const payload = reply.payload; this.matching(call, payload);
        ensure(payload.role === "result" && typeof payload.ok === "boolean" && ["completed", "succeeded", "not_executed", "failed", "unknown"].includes(String(payload.execution_state)), "RESULT_INVALID", "设备结果终态结构无效");
        if (payload.ok) {
          ensure(["completed", "succeeded"].includes(String(payload.execution_state)), "RESULT_INVALID", "设备成功结果尚未完成");
          this.validate(call.contract.definition.result_schema, payload.result, "RESULT_INVALID");
        } else ensure(isObject(payload.error) && typeof payload.error.code === "string" && typeof payload.error.message === "string", "RESULT_INVALID", "设备拒绝缺少稳定错误码");
        return { device_id: reply.senderDeviceId, business_ok: payload.ok, result_validated: true, execution_state: payload.execution_state,
          ...(payload.ok ? { result: payload.result } : { provider_error: payload.error, code: (payload.error as JsonObject).code }) };
      } catch (error) { return { device_id: reply.senderDeviceId, business_ok: null, result_validated: false, code: "RESULT_INVALID", message: error instanceof Error ? error.message : "设备结果无效" }; }
    });
    const closed = record.status === "completed", valid = results.length > 0 && results.every(item => item.result_validated), ok = valid && results.every(item => item.business_ok === true);
    const data = { ...this.base(call, record), results, collection_state: closed ? "window_closed" : "collecting", coverage: "responding_devices_only" };
    if (!closed) return this.pending(call, record, record.status === "unknown" ? "EXECUTION_UNKNOWN" : "RESULT_PENDING", "设备状态收集尚未完成", data);
    return response({ ...data, execution_state: "completed", business_ok: ok, result_validated: valid, ...(ok ? {} : { code: "PARTIAL_RESULT", next_action: { action: "stop", resend_allowed: false } }) }, ok, ok ? "已收集响应设备的状态" : "设备收集包含拒绝或无效结果");
  }
  private async result(command: RemoteAbilityCommand, signal?: AbortSignal): Promise<RemoteAbilityResponse> {
    const call = (await this.state()).calls.find(row => row.requestId === command.requestId);
    ensure(call, "REQUEST_NOT_FOUND", "当前身份没有该原请求");
    return this.query(call, command.options.wait ? seconds(String(command.options.wait), 60) * 1000 : 0, signal);
  }
  private async query(call: Call, waitMs: number, signal?: AbortSignal): Promise<RemoteAbilityResponse> {
    const deadline = Date.now() + waitMs;
    let record: AunPeerMessageRecord;
    for (;;) {
      if (signal?.aborted) return this.pending(call, undefined, "WAIT_ABORTED", "等待已取消，原请求不会重发");
      try { record = await this.options.peerMessaging.query({ selfAid: call.selfAid, peerAid: call.provider, requestId: call.requestId }); }
      catch (error) { return this.pending(call, undefined, "EXECUTION_UNKNOWN", error instanceof Error ? error.message : "原请求查询失败"); }
      if (record.status !== "pending" || !call.collection && call.path !== "protocol/discover" && record.response?.role === "result" || Date.now() >= deadline) break;
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(250, deadline - Date.now())));
    }
    if (call.path === "protocol/discover") return this.discoveryResult(call, record);
    return this.interpret(call, record);
  }
  private async discover(command: RemoteAbilityCommand, directory: Directory, signal?: AbortSignal): Promise<RemoteAbilityResponse> {
    signal?.throwIfAborted();
    const window = seconds(String(command.options.window ?? "5s"), 30), requestId = `discover-${randomUUID()}`, operationId = `op-${randomUUID()}`;
    const call: Call = { requestId, operationId, selfAid: this.options.selfAid, provider: command.providerAid!, path: "protocol/discover", discoveryIndex: directory, sent: null, createdAt: this.now(),
      payload: { type: "ability", role: "call", call_id: requestId, operation_id: operationId, ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: window }, sent_at: this.now(), ttl: window, async: false } };
    await this.update(state => { state.calls.push(call); });
    try {
      const record = await this.options.peerMessaging.send({ selfAid: call.selfAid, peerAid: call.provider, requestId, payload: call.payload, ttlSeconds: window, waitMs: window * 1000 });
      call.sent = true; await this.saveCall(call);
      return this.discoveryResult(call, record, command);
    } catch (error) {
      call.error = { code: "EXECUTION_UNKNOWN", message: error instanceof Error ? error.message : "发现请求状态未知" }; await this.saveCall(call);
      return this.pending(call, undefined, "EXECUTION_UNKNOWN", "发现请求状态未知，请查询原请求");
    }
  }
  private async discoveryResult(call: Call, record: AunPeerMessageRecord, command?: RemoteAbilityCommand): Promise<RemoteAbilityResponse> {
    try { this.correlated(call, record); }
    catch (error) { return this.pending(call, record, "RESULT_INVALID", error instanceof Error ? error.message : "发现请求关联失败"); }
    const capabilities: Capability[] = [], devices = new Set<string>(), collaborationDevices = new Set<string>(), unsupportedDevices = new Set<string>();
    let invalid = 0;
    for (const reply of record.replies ?? []) {
      try {
        const payload = reply.payload; this.matching(call, payload);
        ensure(validDevice(reply.senderDeviceId) && payload.role === "result" && payload.ok === true && ["completed", "succeeded"].includes(String(payload.execution_state)) && isObject(payload.result), "RESULT_INVALID", "发现响应缺少认证设备或成功结果");
        bounded(payload.result);
        const protocol = isObject(payload.result.protocol) ? payload.result.protocol.spec_version : payload.result.spec_version;
        ensure(protocol === "aid-ability/2" && Array.isArray(payload.result.capabilities), "PROFILE_UNSUPPORTED", "发现响应不支持 aid-ability/2");
        capabilities.push(...payload.result.capabilities.map(row => parseCapability(row, call.provider, [reply.senderDeviceId!])));
        devices.add(reply.senderDeviceId);
        const extension = isObject(payload.result.protocol) ? payload.result.protocol.agent_bridge_collaboration : undefined;
        if (isObject(extension) && Array.isArray(extension.versions) && extension.versions.includes(1)) collaborationDevices.add(reply.senderDeviceId);
        else unsupportedDevices.add(reply.senderDeviceId);
      } catch { invalid++; }
    }
    const closed = record.status === "completed", observedAt = Math.min(record.expiresAt, this.now());
    const state = await this.state(), existing = state.snapshots.find(row => row.id === `snapshot-${call.requestId}`);
    const snapshot: Snapshot = existing ?? { id: `snapshot-${call.requestId}`, selfAid: call.selfAid, provider: call.provider, source: "online", fetchedAt: observedAt, expiresAt: observedAt + 60_000,
      directory: call.discoveryIndex!, capabilities, ...(collaborationDevices.size ? { collaborationDevices: [...collaborationDevices].filter(device => !unsupportedDevices.has(device)).sort() } : {}) };
    if (closed && devices.size > 0 && !existing) await this.update(state => { state.snapshots.push(snapshot); });
    const data = { ...this.view(snapshot, command ?? { action: "list", providerAid: call.provider, options: {} }), request_id: call.requestId, sent: call.sent, stage: "discovery", window_closed: closed,
      devices: [...devices].sort(), response_count: record.replies?.length ?? 0, invalid_response_count: invalid, coverage: "responding_devices_only" };
    if (closed && devices.size > 0 && invalid === 0) return response(data, true, "在线设备能力发现完成");
    const code = invalid ? "PARTIAL_RESULT" : devices.size ? "RESULT_PENDING" : "NO_DISCOVERY_RESPONSE";
    return response({ ...data, code, next_action: { command: `mab aun ability remote result ${call.requestId}`, resend_allowed: false } }, false, "设备发现结果未完整确认");
  }
}

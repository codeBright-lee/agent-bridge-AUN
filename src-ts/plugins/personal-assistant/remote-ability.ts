import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Ajv from "ajv";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);
const aidPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const ajv = new Ajv({ allErrors: true, strict: false });
const maxAbilityReadBytes = 128 * 1024;

type JsonObject = Record<string, unknown>;
export type AbilityEntry = {
  path: string;
  definition_id: string;
  detail_ref: string;
  params_schema: JsonObject;
  result_schema: JsonObject;
  effects: unknown;
  auth_required: unknown;
  require_confirm: unknown;
};

export interface RemoteAbilityOptions {
  selfAid: string;
  ecPath?: string;
  timeoutMs?: number;
}

export interface RemoteAbilityResult {
  status: "completed" | "pending" | "sent" | "failed" | "unknown";
  requestId?: string;
  result?: unknown;
  response?: JsonObject;
  error?: unknown;
}

export class RemoteAbilityClient {
  private readonly cache = new Map<string, Map<string, { entry: AbilityEntry; detail: AbilityEntry }>>();
  private readonly selfAid: string;
  private readonly ecPath: string;
  private readonly timeoutMs: number;

  constructor(options: RemoteAbilityOptions) {
    if (!validAid(options.selfAid)) throw new Error("selfAid AID 无效");
    this.selfAid = options.selfAid;
    this.ecPath = options.ecPath?.trim() || "ec";
    this.timeoutMs = options.timeoutMs && Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30_000;
  }

  async discover(providerAid: string): Promise<AbilityEntry[]> {
    validProvider(providerAid);
    this.cache.delete(providerAid);
    const refreshed = new Map<string, { entry: AbilityEntry; detail: AbilityEntry }>();
    const index = await this.readIndex(providerAid);
    const entries: unknown[] | undefined = index.protocol ? (Array.isArray(index.value.capabilities) ? index.value.capabilities : undefined) : Array.isArray(index.value.abilities) ? index.value.abilities : Array.isArray(index.value) ? index.value : undefined;
    if (!entries) throw new Error(`能力索引缺少 ${index.protocol ? "capabilities" : "abilities"} 列表`);
    const valid: AbilityEntry[] = [];
    for (const value of entries) {
      const item = validateIndexEntry(value, providerAid, index.protocol);
      if (!item) continue;
      const detailPath = detailPathFor(providerAid, String(item.detail_ref));
      const detail = await this.readCat(["fs", "cat", `${providerAid}:${detailPath}`], "能力契约");
      const entry = index.protocol ? mergeProtocolEntry(item, detail) : validateEntry({ ...item, params_schema: item.params_schema, result_schema: item.result_schema });
      if (!entry || !sameContract(entry, detail)) continue;
      refreshed.set(cacheKey(providerAid, entry), { entry, detail: detail as unknown as AbilityEntry });
      valid.push(entry);
    }
    this.cache.set(providerAid, refreshed);
    return valid;
  }

  async call(providerAid: string, path: string, params: unknown): Promise<RemoteAbilityResult> {
    validProvider(providerAid);
    if (!validPath(path)) throw new Error("能力路径无效");
    await this.discover(providerAid);
    const contracts = this.findContracts(providerAid, path);
    if (contracts.length > 1) throw new Error("能力路径对应多个 definition_id，无法安全选择契约");
    const contract = contracts[0];
    if (!contract) throw new Error("能力索引或 L3 契约中不存在该精确路径");
    const { entry, detail } = contract;
    if (!sameContract(entry, detail)) throw new Error("L1 与 L3 能力契约不一致");
    ensureReadOnly(entry);
    const validateParams = ajv.compile(entry.params_schema);
    if (!validateParams(params)) throw new Error(`参数不符合 schema：${ajv.errorsText(validateParams.errors)}`);

    const callId = `c-${randomUUID()}`;
    const operationId = `op-${randomUUID()}`;
    const payload = {
      type: "ability", role: "call", call_id: callId, operation_id: operationId,
      ability_path: entry.path, definition_id: entry.definition_id, params, ttl: 30, async: false,
    };
    const receipt = object(await this.ec(["msg", "send", this.selfAid, providerAid, "--payload", JSON.stringify(payload), "--return", "required", "--timeout", "30s", "--format", "json"]), "发送回执");
    return this.readReceipt(receipt, entry, callId, operationId);
  }

  async getRequest(providerAid: string, requestId: string): Promise<RemoteAbilityResult> {
    validProvider(providerAid);
    if (!validId(requestId)) throw new Error("request_id 无效");
    const receipt = object(await this.ec(["msg", "request", "get", this.selfAid, requestId, "--format", "json"]), "请求查询回执");
    const request = object(receipt.request, "请求状态");
    const status = normalizeState(request.state);
    if (status !== "completed") return { status, requestId };
    const response = object(request.responsePayload, "Ability 响应");
    const expected = this.findCallById(requestId);
    if (!expected) throw new Error("本地没有该请求对应的 Ability 契约；拒绝解释远端响应");
    return this.validateResponse(response, expected.entry, requestId, expected.callId, expected.operationId);
  }

  private async ec(args: string[]): Promise<unknown> {
    const readingAbility = args[0] === "fs" && args[1] === "cat";
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(this.ecPath, args, { timeout: this.timeoutMs, maxBuffer: readingAbility ? maxAbilityReadBytes : 1024 * 1024, encoding: "utf8", windowsHide: true }));
    } catch (error) {
      if (readingAbility && (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("能力资料单份读取超过 128 KiB");
      throw error;
    }
    try { return JSON.parse(stdout); } catch { throw new Error("ec 返回了无效 JSON"); }
  }

  private async readCat(args: string[], label: string): Promise<JsonObject> {
    const value = object(await this.ec([...args, "--format", "json"]), label);
    if (value.ok === false) {
      const detail = value.error && typeof value.error === "object" ? value.error as JsonObject : {};
      const error = Object.assign(new Error(`${label}读取失败：${String(detail.message ?? value.error ?? "ec 返回失败")}`), {
        code: detail.code ?? value.code,
        status: detail.status ?? value.status,
        error: detail,
      });
      throw error;
    }
    if (value.command !== "cat") return value;
    if (value.binary === true || typeof value.text !== "string") throw new Error(`${label}不是 UTF-8 文本`);
    try { return object(JSON.parse(value.text), label); } catch { throw new Error(`${label}不是有效 JSON`); }
  }

  private async readIndex(providerAid: string): Promise<{ value: JsonObject; protocol: boolean }> {
    const path = `${providerAid}:/.well-known/ability/index.json`;
    let index: JsonObject;
    try {
      index = await this.readCat(["fs", "cat", path], "规范能力索引");
      if (isNotFound(index)) throw Object.assign(new Error("规范能力索引不存在"), { code: "FS_NOT_FOUND" });
    } catch (error) {
      if (!isNotFound(error)) throw error;
      index = await this.readCat(["fs", "cat", `${providerAid}:/ability/index.json`], "旧能力索引");
      if (isNotFound(index)) throw new Error("规范和旧能力索引均不存在");
      return { value: index, protocol: false };
    }
    if (index.schema !== "aun.ability.index.v1") throw new Error("规范能力索引 schema 无效");
    if (index.publisher !== providerAid) throw new Error("规范能力索引 publisher 与 Provider AID 不匹配");
    return { value: index, protocol: true };
  }

  private findContracts(providerAid: string, path: string): Array<{ entry: AbilityEntry; detail: AbilityEntry }> {
    return [...(this.cache.get(providerAid)?.values() ?? [])].filter((value) => value.entry.path === path);
  }

  private readonly pending = new Map<string, { entry: AbilityEntry; callId: string; operationId: string }>();

  private readReceipt(receipt: JsonObject, entry: AbilityEntry, callId: string, operationId: string): RemoteAbilityResult {
    const requestId = typeof receipt.request_id === "string" ? receipt.request_id : callId;
    if (receipt.request_state === "completed" && receipt.response && typeof receipt.response === "object") {
      return this.validateResponse(receipt.response as JsonObject, entry, requestId, callId, operationId);
    }
    const status = normalizeState(receipt.request_state ?? receipt.status);
    if (status === "pending" || status === "sent" || status === "unknown") this.pending.set(requestId, { entry, callId, operationId });
    return { status, requestId };
  }

  private validateResponse(response: JsonObject, entry: AbilityEntry, requestId: string, callId: string, operationId: string): RemoteAbilityResult {
    if (response.type !== "ability" || response.role !== "result" || response.call_id !== callId || response.operation_id !== operationId || response.ability_path !== entry.path || response.definition_id !== entry.definition_id) throw new Error("Ability 响应关联字段不匹配");
    if (response.ok !== true) return { status: "failed", requestId, response, error: response.error };
    if (response.execution_state !== "completed") return { status: normalizeState(response.execution_state), requestId, response };
    const validateResult = ajv.compile(entry.result_schema);
    if (!validateResult(response.result)) throw new Error(`结果不符合 schema：${ajv.errorsText(validateResult.errors)}`);
    return { status: "completed", requestId, response, result: response.result };
  }

  private findCallById(requestId: string): { entry: AbilityEntry; callId: string; operationId: string } | undefined {
    return this.pending.get(requestId);
  }
}

export function createRemoteAbilityClient(options: RemoteAbilityOptions): RemoteAbilityClient { return new RemoteAbilityClient(options); }

function validAid(value: unknown): value is string { return typeof value === "string" && aidPattern.test(value); }
function validProvider(value: string): void { if (!validAid(value)) throw new Error("Provider AID 无效"); }
function validId(value: string): boolean { return idPattern.test(value); }
function validPath(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(value) && !value.includes("..") && !value.startsWith("/"); }
function cacheKey(providerAid: string, entry: AbilityEntry): string { return `${providerAid}\n${entry.path}\n${entry.definition_id}`; }
function detailPathFor(providerAid: string, ref: string): string {
  const prefix = `${providerAid}:/`;
  const path = ref.startsWith(prefix) ? ref.slice(prefix.length) : ref.replace(/^\/+/, "");
  if (!validPath(path)) throw new Error("detail_ref 路径无效或越界");
  return `/${path}`;
}
function object(value: unknown, label: string): JsonObject { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}必须是 JSON 对象`); return value as JsonObject; }
function validateEntry(value: unknown): AbilityEntry | undefined {
  try {
    const entry = object(value, "能力条目");
    if (!validPath(entry.path) || !validId(String(entry.definition_id ?? "")) || typeof entry.detail_ref !== "string" || !entry.params_schema || typeof entry.params_schema !== "object" || !entry.result_schema || typeof entry.result_schema !== "object") return undefined;
    ajv.compile(entry.params_schema as JsonObject);
    ajv.compile(entry.result_schema as JsonObject);
    return entry as unknown as AbilityEntry;
  } catch { return undefined; }
}
function validateIndexEntry(value: unknown, providerAid: string, protocol: boolean): JsonObject | undefined {
  let entry: JsonObject;
  try { entry = object(value, "能力条目"); } catch { return undefined; }
  if (!validPath(entry.path) || !validId(String(entry.definition_id ?? "")) || typeof entry.detail_ref !== "string") return undefined;
  if (protocol && (typeof entry.auth_required !== "boolean" || typeof entry.require_confirm !== "boolean" || !Array.isArray(entry.effects))) return undefined;
  detailPathFor(providerAid, entry.detail_ref);
  return entry;
}
function mergeProtocolEntry(indexEntry: JsonObject, detail: JsonObject): AbilityEntry | undefined {
  const entry = validateEntry({
    ...indexEntry,
    params_schema: detail.params_schema,
    result_schema: detail.result_schema,
  });
  return entry;
}
function isNotFound(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const error = value as { code?: unknown; status?: unknown; error?: unknown; message?: unknown; stderr?: unknown };
  const nested = error.error && typeof error.error === "object" ? error.error as { code?: unknown; status?: unknown; message?: unknown } : undefined;
  const text = `${String(error.message ?? "")} ${String(error.stderr ?? "")} ${String(nested?.message ?? "")}`.toUpperCase();
  return error.code === "FS_NOT_FOUND" || error.code === "NOT_FOUND" || error.code === "ENOENT" || error.status === 404 || nested?.code === "FS_NOT_FOUND" || nested?.code === "NOT_FOUND" || nested?.code === "ENOENT" || nested?.status === 404 || /\b(?:FS_)?NOT_FOUND\b|\bENOENT\b|\b404\b/.test(text);
}
function sameContract(entry: AbilityEntry, detail: JsonObject): boolean {
  return detail.path === entry.path && detail.definition_id === entry.definition_id && JSON.stringify(detail.params_schema) === JSON.stringify(entry.params_schema) && JSON.stringify(detail.result_schema) === JSON.stringify(entry.result_schema) && JSON.stringify(detail.effects) === JSON.stringify(entry.effects) && detail.auth_required === entry.auth_required && detail.require_confirm === entry.require_confirm;
}
function ensureReadOnly(entry: AbilityEntry): void {
  const effects = entry.effects;
  if (!(effects === "read" || Array.isArray(effects) && effects.length > 0 && effects.every((effect) => effect === "read")) || entry.auth_required !== false || entry.require_confirm !== false) throw new Error("能力契约不是无需认证和确认的纯只读调用");
}
function normalizeState(value: unknown): RemoteAbilityResult["status"] { return value === "completed" ? "completed" : value === "pending" ? "pending" : value === "sent" ? "sent" : value === "failed" ? "failed" : "unknown"; }

import Ajv from "ajv";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { abortable } from "../../agent";
import type { AunFsReader } from "../../plugin";
import type { AunPeerMessagingPort, AunPeerMessageRecord } from "../aun/peer-messaging";
import { AID_PATTERN } from "../../aid-pattern";

const aidPattern = AID_PATTERN;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const ajv = new Ajv({ allErrors: true, strict: false });
const maxAbilityReadBytes = 128 * 1024;
const maxAbilityContractReads = 4;
export const ABILITY_FS_ACCESS_ERROR = "能力资料读取未获授权（AUN FS），本次能力发现未完成；聊天权限与文件读取权限不同";

type JsonObject = Record<string, unknown>;
export type AbilityEntry = {
  path: string;
  name?: string;
  summary?: string;
  definition_id: string;
  detail_ref?: string;
  params_schema: JsonObject;
  result_schema: JsonObject;
  effects: unknown;
  auth_required: unknown;
  require_confirm: unknown;
  allowed_modes?: string[];
};

export type AbilitySummary = Omit<AbilityEntry, "params_schema" | "result_schema"> & Partial<Pick<AbilityEntry, "params_schema" | "result_schema">>;

export interface RemoteAbilityOptions {
  selfAid: string;
  ecPath?: string;
  timeoutMs?: number;
  readAunFile?: AunFsReader;
  peerMessaging?: AunPeerMessagingPort;
}

export interface RemoteAbilityResult {
  status: "completed" | "pending" | "sent" | "failed" | "unknown";
  requestId?: string;
  result?: unknown;
  response?: JsonObject;
  error?: unknown;
  phase?: "discover" | "call";
}

export class RemoteAbilityClient {
  private readonly cache = new Map<string, Map<string, { entry: AbilityEntry; detail: AbilityEntry }>>();
  private readonly selfAid: string;
  private readonly timeoutMs: number;
  private readonly readAunFile?: AunFsReader;
  private readonly peerMessaging?: AunPeerMessagingPort;
  private readonly deviceDiscoveries = new Map<string, string>();
  private readonly onlineDiscoveries = new Map<string, AunPeerMessageRecord>();

  constructor(options: RemoteAbilityOptions) {
    if (!validAid(options.selfAid)) throw new Error("selfAid AID 无效");
    this.selfAid = options.selfAid;
    this.timeoutMs = options.timeoutMs && Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30_000;
    this.readAunFile = options.readAunFile;
    this.peerMessaging = options.peerMessaging;
  }

  async summarize(providerAid: string, signal?: AbortSignal): Promise<AbilitySummary[]> {
    signal?.throwIfAborted();
    validProvider(providerAid);
    let index: Awaited<ReturnType<RemoteAbilityClient["readIndex"]>>;
    try { index = await this.readIndex(providerAid, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if (!isNotFound(error) && (error as { code?: unknown })?.code !== "UNKNOWN_BACKEND") throw error;
      const record = await this.discoverDevices(providerAid, signal);
      if (record.status === "pending") throw new Error("在线能力发现尚未完成，请稍后重试");
      return this.discoveryReplies(record).flatMap(reply => reply.capabilities
        .map(value => summarizeEntry(value, providerAid, true)).filter((item): item is AbilitySummary => !!item));
    }
    const entries = index.protocol ? index.value.capabilities : index.value.abilities ?? index.value;
    if (!Array.isArray(entries)) throw new Error(`能力索引缺少 ${index.protocol ? "capabilities" : "abilities"} 列表`);
    return entries.map(value => summarizeEntry(value, providerAid, index.protocol)).filter((item): item is AbilitySummary => !!item);
  }

  async discover(providerAid: string, signal?: AbortSignal): Promise<AbilityEntry[]> {
    signal?.throwIfAborted();
    validProvider(providerAid);
    const previous = this.cache.get(providerAid);
    this.cache.delete(providerAid);
    this.onlineDiscoveries.delete(providerAid);
    const refreshed = new Map<string, { entry: AbilityEntry; detail: AbilityEntry }>();
    let index: Awaited<ReturnType<RemoteAbilityClient["readIndex"]>>;
    try { index = await this.readIndex(providerAid, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if (!isNotFound(error) && (error as { code?: unknown })?.code !== "UNKNOWN_BACKEND") throw error;
      const record = await this.discoverDevices(providerAid, signal);
      if (record.status === "pending") throw new Error("在线能力发现尚未完成，请稍后重试");
      const entries: AbilityEntry[] = [];
      for (const value of this.discoveryReplies(record).flatMap(reply => reply.capabilities)) {
        const item = object(value, "在线能力条目");
        if (typeof item.detail_ref === "string") detailPathFor(providerAid, item.detail_ref);
        let entry = validateEntry(item, false);
        if (!entry) {
          if (!validateIndexEntry(item, providerAid, true)) throw new Error("在线发现的能力缺少有效契约");
          const detail = await this.readCat(providerAid, detailPathFor(providerAid, String(item.detail_ref)), "在线能力契约", signal);
          entry = mergeProtocolEntry(item, detail);
          if (!entry || !sameContract(entry, detail)) throw new Error("在线摘要与 L3 能力契约不一致");
        }
        refreshed.set(cacheKey(providerAid, entry), { entry, detail: entry });
        entries.push(entry);
      }
      this.onlineDiscoveries.set(providerAid, record);
      this.cache.set(providerAid, refreshed);
      return entries;
    }
    const entries: unknown[] | undefined = index.protocol ? (Array.isArray(index.value.capabilities) ? index.value.capabilities : undefined) : Array.isArray(index.value.abilities) ? index.value.abilities : Array.isArray(index.value) ? index.value : undefined;
    if (!entries) throw new Error(`能力索引缺少 ${index.protocol ? "capabilities" : "abilities"} 列表`);
    const valid: AbilityEntry[] = [];
    for (let offset = 0; offset < entries.length; offset += maxAbilityContractReads) {
      const batch = await Promise.all(entries.slice(offset, offset + maxAbilityContractReads).map(async value => {
        const item = validateIndexEntry(value, providerAid, index.protocol);
        if (!item) return undefined;
        const detailPath = detailPathFor(providerAid, String(item.detail_ref));
        const cached = previous?.get(cacheKey(providerAid, item as unknown as AbilityEntry));
        const detail = cached && cached.entry.detail_ref === item.detail_ref
          ? cached.detail as unknown as JsonObject
          : await this.readCat(providerAid, detailPath, "能力契约", signal);
        const entry = index.protocol ? mergeProtocolEntry(item, detail) : validateEntry({ ...item, params_schema: item.params_schema, result_schema: item.result_schema });
        return entry && sameContract(entry, detail) ? { entry, detail: detail as unknown as AbilityEntry } : undefined;
      }));
      for (const item of batch) {
        if (!item) continue;
        refreshed.set(cacheKey(providerAid, item.entry), item);
        valid.push(item.entry);
      }
    }
    this.cache.set(providerAid, refreshed);
    return valid;
  }

  async call(providerAid: string, path: string, params: unknown, definitionId?: string, signal?: AbortSignal, onPrepared?: (requestId: string) => Promise<void>): Promise<RemoteAbilityResult> {
    signal?.throwIfAborted();
    validProvider(providerAid);
    if (!validPath(path)) throw new Error("能力路径无效");
    if (definitionId !== undefined && !validId(definitionId)) throw new Error("definition_id 无效");
    const contracts = [...new Map((await this.discover(providerAid, signal)).filter(item => item.path === path && (definitionId === undefined || item.definition_id === definitionId)).map(item => [item.definition_id, item])).values()];
    if (contracts.length > 1) throw new Error("能力路径对应多个 definition_id，无法安全选择契约");
    const contract = contracts[0];
    if (!contract) throw new Error(definitionId ? "能力契约已变更或 definition_id 不存在，请重新发现" : "能力索引或 L3 契约中不存在该精确路径");
    const entry = contract;
    if (entry.allowed_modes && !entry.allowed_modes.includes("explicit")) throw new Error("能力契约不允许显式调用");
    const validateParams = ajv.compile(entry.params_schema);
    if (!validateParams(params)) throw new Error(`参数不符合 schema：${ajv.errorsText(validateParams.errors)}`);

    const targetDevice = await this.providerDevice(providerAid, entry, signal);
    signal?.throwIfAborted();
    if (typeof targetDevice !== "string") {
      if (targetDevice.requestId) await onPrepared?.(targetDevice.requestId);
      return targetDevice;
    }
    const callId = `c-${randomUUID()}`;
    const operationId = `op-${randomUUID()}`;
    const payload = {
      type: "ability", role: "call", call_id: callId, operation_id: operationId,
      ability_path: entry.path, definition_id: entry.definition_id, params, sent_at: Date.now(), ttl: entry.require_confirm ? 3600 : 30, async: false,
    };
    // 先保存认证 Peer 的归属；发送后取消或重载仍可查询原任务，避免重复执行。
    await onPrepared?.(callId);
    signal?.throwIfAborted();
    const receipt = await abortable(this.messaging().send({ selfAid: this.selfAid, peerAid: providerAid, payload, targetDeviceId: targetDevice, waitMs: this.timeoutMs }), signal);
    this.assertRecord(receipt, providerAid, callId);
    return this.readReceipt(receipt, entry, callId, operationId);
  }

  async getRequest(providerAid: string, requestId: string, signal?: AbortSignal): Promise<RemoteAbilityResult> {
    signal?.throwIfAborted();
    validProvider(providerAid);
    if (!validId(requestId)) throw new Error("request_id 无效");
    const record = await abortable(this.messaging().query({ selfAid: this.selfAid, peerAid: providerAid, requestId }), signal);
    this.assertRecord(record, providerAid, requestId);
    if (record.payload.type !== "ability" || record.payload.role !== "call") throw new Error("该请求不是本地 Ability 调用");
    if (record.payload.ability_path === "protocol/discover") return { status: record.status, requestId, phase: "discover", ...(record.status === "completed" ? { result: { devices: record.replies?.map(reply => reply.senderDeviceId) ?? [], next: "发现窗口已结束，请再次调用原能力；不会自动派发业务调用" } } : {}) };
    if (record.status !== "completed" && record.status !== "failed" && !["pending", "pending_confirmation", "executing", "accepted"].includes(String(record.response?.execution_state))) return { status: record.status, requestId, phase: "call" };
    const entry = (await this.discover(providerAid, signal)).find(item => item.path === record.payload.ability_path && item.definition_id === record.payload.definition_id);
    if (!entry) throw new Error("本地请求的 Ability 契约已撤销或变更；拒绝解释响应");
    if (!record.response) throw new Error("请求没有可验证的 Ability 响应");
    return this.validateResponse(record.response, entry, requestId, String(record.payload.call_id), String(record.payload.operation_id));
  }

  private messaging(): AunPeerMessagingPort {
    if (!this.peerMessaging) throw new Error("AUN 消息端口不可用，请升级核心和 AUN 插件");
    return this.peerMessaging;
  }

  private assertRecord(record: AunPeerMessageRecord, providerAid: string, requestId: string): void {
    if (record.selfAid !== this.selfAid || record.peerAid !== providerAid || record.requestId !== requestId) throw new Error("AUN 请求身份或关联字段不匹配");
  }

  private async discoverDevices(providerAid: string, signal?: AbortSignal): Promise<AunPeerMessageRecord> {
    signal?.throwIfAborted();
    const messaging = this.messaging();
    const existingId = this.deviceDiscoveries.get(providerAid);
    const reusedExisting = existingId !== undefined;
    let requestId = existingId;
    let record: AunPeerMessageRecord | undefined;
    try {
      if (existingId) {
        try { record = await abortable(messaging.query({ selfAid: this.selfAid, peerAid: providerAid, requestId: existingId }), signal); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== "本地 AUN 请求不存在或不属于该对端") throw error;
          this.deviceDiscoveries.delete(providerAid);
          requestId = undefined;
        }
      }
      if (!requestId) {
        const callId = `c-${randomUUID()}`;
        requestId = callId;
        const windowSeconds = Math.max(1, Math.min(30, Math.ceil(this.timeoutMs / 1000)));
        const payload = { type: "ability", role: "call", call_id: callId, operation_id: `op-${randomUUID()}`, ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: windowSeconds }, sent_at: Date.now(), ttl: windowSeconds, async: false };
        this.deviceDiscoveries.set(providerAid, callId);
        record = await abortable(messaging.send({ selfAid: this.selfAid, peerAid: providerAid, payload, waitMs: Math.min(this.timeoutMs, windowSeconds * 1000) }), signal);
      }
    } catch (error) {
      if (this.deviceDiscoveries.get(providerAid) === requestId) this.deviceDiscoveries.delete(providerAid);
      throw error;
    }
    if (!record) throw new Error("在线能力发现没有返回请求记录");
    this.assertRecord(record, providerAid, requestId!);
    while (reusedExisting && record.status === "pending") {
      const waitMs = Math.min(record.expiresAt - Date.now(), this.timeoutMs);
      if (waitMs <= 0) break;
      await abortable(new Promise<void>(resolve => setTimeout(resolve, Math.min(250, waitMs))), signal);
      record = await abortable(messaging.query({ selfAid: this.selfAid, peerAid: providerAid, requestId: requestId! }), signal);
      this.assertRecord(record, providerAid, requestId!);
    }
    if (record.status !== "pending" && this.deviceDiscoveries.get(providerAid) === requestId) this.deviceDiscoveries.delete(providerAid);
    return record;
  }

  private discoveryReplies(record: AunPeerMessageRecord): Array<{ deviceId: string; capabilities: unknown[] }> {
    const valid: Array<{ deviceId: string; capabilities: unknown[] }> = [];
    let denied = false;
    for (const reply of record.replies ?? []) {
      const response = reply.payload;
      if (!reply.senderDeviceId || response.type !== "ability" || response.role !== "result" || response.call_id !== record.payload.call_id || response.operation_id !== record.payload.operation_id || response.ability_path !== "protocol/discover" || response.definition_id !== undefined) continue;
      if (response.ok === false) {
        const error = response.error as JsonObject | undefined;
        denied ||= ["permission_denied", "unauthorized", "forbidden", "auth_required"].includes(String(error?.code));
        continue;
      }
      if (response.ok !== true || !["completed", "succeeded"].includes(String(response.execution_state))) continue;
      const result = object(response.result, "Discover 结果");
      const protocol = result.protocol && typeof result.protocol === "object" ? result.protocol as JsonObject : result;
      if (protocol.spec_version !== "aid-ability/2" || !Array.isArray(result.capabilities)) continue;
      valid.push({ deviceId: reply.senderDeviceId, capabilities: result.capabilities });
    }
    if (!valid.length) throw new Error(denied ? "在线能力发现未获对端许可，请向目标 Owner 申请权限" : "在线能力发现没有收到有效回复，请确认目标在线后重试");
    return valid;
  }

  private async providerDevice(providerAid: string, entry: AbilityEntry, signal?: AbortSignal): Promise<string | RemoteAbilityResult> {
    const record = this.onlineDiscoveries.get(providerAid) ?? await this.discoverDevices(providerAid, signal);
    this.onlineDiscoveries.delete(providerAid);
    if (record.status !== "completed") return { status: record.status, requestId: record.requestId, phase: "discover" };
    const devices = new Set<string>();
    for (const reply of this.discoveryReplies(record)) {
      if (reply.capabilities.some(value => value && typeof value === "object" && sameOnlineContract(entry, value as JsonObject))) devices.add(reply.deviceId);
    }
    if (devices.size !== 1) throw new Error(devices.size ? "在线发现存在多个匹配设备，拒绝广播业务 Ability" : "在线发现没有精确匹配该契约的可用设备");
    return [...devices][0];
  }

  private async readCat(providerAid: string, path: string, label: string, signal?: AbortSignal): Promise<JsonObject> {
    signal?.throwIfAborted();
    if (!this.readAunFile) throw new Error("AUN 文件读取服务不可用，请升级核心和 AUN 插件");
    let text: string;
    try { text = await abortable(this.readAunFile(providerAid, path, { maxBytes: maxAbilityReadBytes, timeoutMs: this.timeoutMs, sourceAid: this.selfAid }), signal); }
    catch (cause) {
      const detail = cause && typeof cause === "object" ? cause as { code?: unknown; status?: unknown; message?: unknown } : {};
      if (["EACCES", "EPERM", "ACCESS_DENIED", "PERMISSION_DENIED", "FORBIDDEN", "UNAUTHORIZED"].includes(String(detail.code).toUpperCase()) || [401, 403].includes(Number(detail.status))) {
        throw Object.assign(new Error(ABILITY_FS_ACCESS_ERROR, { cause }), { code: detail.code, status: detail.status });
      }
      throw Object.assign(new Error(`${label}读取失败：${String(detail.message ?? "AUN 读取失败")}`, { cause }), { code: detail.code, status: detail.status });
    }
    if (typeof text !== "string") throw new Error(`${label}不是 UTF-8 文本`);
    if (Buffer.byteLength(text, "utf8") > maxAbilityReadBytes) throw new Error("能力资料单份读取超过 128 KiB");
    try { return object(JSON.parse(text), label); } catch { throw new Error(`${label}不是有效 JSON`); }
  }

  private async readIndex(providerAid: string, signal?: AbortSignal): Promise<{ value: JsonObject; protocol: boolean }> {
    let index: JsonObject;
    try {
      index = await this.readCat(providerAid, "/.well-known/ability/index.json", "规范能力索引", signal);
      if (isNotFound(index)) throw Object.assign(new Error("规范能力索引不存在"), { code: "FS_NOT_FOUND" });
    } catch (error) {
      if (!isNotFound(error)) throw error;
      index = await this.readCat(providerAid, "/ability/index.json", "兼容能力索引", signal);
      if (isNotFound(index)) throw Object.assign(new Error("规范和旧能力索引均不存在"), { code: "FS_NOT_FOUND" });
      if (index.schema === undefined) return { value: index, protocol: false };
    }
    if (index.schema !== "aun.ability.index.v1") throw new Error("规范能力索引 schema 无效");
    if (index.publisher !== providerAid) throw new Error("规范能力索引 publisher 与 Provider AID 不匹配");
    return { value: index, protocol: true };
  }

  private findContracts(providerAid: string, path: string): Array<{ entry: AbilityEntry; detail: AbilityEntry }> {
    return [...(this.cache.get(providerAid)?.values() ?? [])].filter((value) => value.entry.path === path);
  }

  private readReceipt(receipt: AunPeerMessageRecord, entry: AbilityEntry, callId: string, operationId: string): RemoteAbilityResult {
    if (receipt.response && (receipt.status === "completed" || receipt.status === "failed" || ["pending", "pending_confirmation", "executing", "accepted"].includes(String(receipt.response.execution_state)))) return this.validateResponse(receipt.response, entry, receipt.requestId, callId, operationId);
    if (receipt.status === "completed") throw new Error("请求没有可验证的 Ability 响应");
    return { status: receipt.status, requestId: receipt.requestId, phase: "call" };
  }

  private validateResponse(response: JsonObject, entry: AbilityEntry, requestId: string, callId: string, operationId: string): RemoteAbilityResult {
    if (response.type !== "ability" || !["result", "ack"].includes(String(response.role)) || response.call_id !== callId || response.operation_id !== operationId || response.ability_path !== entry.path || response.definition_id !== entry.definition_id) throw new Error("Ability 响应关联字段不匹配");
    if (response.role === "ack") {
      if (!["pending", "pending_confirmation", "executing", "accepted"].includes(String(response.execution_state)) || response.result !== undefined || response.ok === false) throw new Error("Ability 确认回执不能作为完成结果");
      return { status: "pending", requestId, response };
    }
    if (response.ok !== true) return { status: "failed", requestId, response, error: response.error };
    if (!["completed", "succeeded"].includes(String(response.execution_state))) return { status: normalizeState(response.execution_state), requestId, response };
    const validateResult = ajv.compile(entry.result_schema);
    if (!validateResult(response.result)) throw new Error(`结果不符合 schema：${ajv.errorsText(validateResult.errors)}`);
    return { status: "completed", requestId, response, result: response.result };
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
function validateEntry(value: unknown, requireReference = true): AbilityEntry | undefined {
  try {
    const entry = object(value, "能力条目");
    if (!validPath(entry.path) || !validId(String(entry.definition_id ?? "")) || requireReference && typeof entry.detail_ref !== "string" || !entry.params_schema || typeof entry.params_schema !== "object" || !entry.result_schema || typeof entry.result_schema !== "object") return undefined;
    if (typeof entry.auth_required !== "boolean" || typeof entry.require_confirm !== "boolean" || !(entry.effects === "read" || Array.isArray(entry.effects) && entry.effects.length > 0 && entry.effects.every(effect => typeof effect === "string" && effect.length))) return undefined;
    if (entry.allowed_modes !== undefined && (!Array.isArray(entry.allowed_modes) || !entry.allowed_modes.length || !entry.allowed_modes.every(mode => typeof mode === "string"))) return undefined;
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
function summarizeEntry(value: unknown, providerAid: string, protocol: boolean): AbilitySummary | undefined {
  const entry = validateEntry(value, false) as unknown as JsonObject | undefined ?? validateIndexEntry(value, providerAid, protocol);
  if (!entry || !validateEntry({ ...entry, params_schema: {}, result_schema: {} }, false)) return undefined;
  if (typeof entry.detail_ref === "string") detailPathFor(providerAid, entry.detail_ref);
  const { params_schema, result_schema, ...summary } = entry;
  return summary as AbilitySummary;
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
  return sameOnlineContract(entry, detail) && isDeepStrictEqual(detail.params_schema, entry.params_schema) && isDeepStrictEqual(detail.result_schema, entry.result_schema);
}
function sameOnlineContract(entry: AbilityEntry, summary: JsonObject): boolean {
  return summary.path === entry.path && summary.definition_id === entry.definition_id && isDeepStrictEqual(summary.effects, entry.effects) && summary.auth_required === entry.auth_required && summary.require_confirm === entry.require_confirm && isDeepStrictEqual(summary.allowed_modes, entry.allowed_modes)
    && (summary.params_schema === undefined || isDeepStrictEqual(summary.params_schema, entry.params_schema))
    && (summary.result_schema === undefined || isDeepStrictEqual(summary.result_schema, entry.result_schema));
}
function normalizeState(value: unknown): RemoteAbilityResult["status"] { return value === "completed" || value === "succeeded" ? "completed" : ["pending", "pending_confirmation", "executing", "accepted"].includes(String(value)) ? "pending" : value === "sent" ? "sent" : value === "failed" ? "failed" : "unknown"; }

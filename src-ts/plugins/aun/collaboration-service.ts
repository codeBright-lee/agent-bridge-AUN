import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentAttachment } from "../../agent";
import { validateAttachments } from "../../attachments";
import { parseAunAttachment } from "./attachments";
import { AID_PATTERN } from "../../aid-pattern";
import type { AunFsReader } from "../../plugin";
import { CollaborationContextError, type CollaborationSessionSnapshot } from "./collaboration-context";
import { maskInvalidatedCollaborationResponse } from "./collaboration-mcp";
export { maskInvalidatedCollaborationResponse } from "./collaboration-mcp";
import type { AunPeerMessageRecord, AunPeerMessagingPort } from "./peer-messaging";
import { AunRemoteAbilityService, type RemoteAbilityCommand, type RemoteAbilityResponse } from "./remote-ability-cli";

type JsonObject = Record<string, unknown>;
export type FriendCollaborationInput = { action: "friends" }
  | { action: "friend_invite"; peerAid: string; introduction?: string }
  | { action: "friend_status"; inviteId: string }
  | { action: "friend_approve" | "friend_reject"; requestId: string };
export type CollaborationInput = { action: "self" | "catalog" }
  | { action: "message"; peerAid: string; text: string; threadId?: string }
  | { action: "discover"; providerAid: string; abilityPath?: string; windowSeconds?: number }
  | { action: "devices"; providerAid: string; abilityPath: string; discoveryId: string }
  | { action: "call"; providerAid: string; abilityPath: string; discoveryId: string; deviceId?: string; definitionId?: string; params: JsonObject; timeoutSeconds?: number }
  | { action: "result"; requestId: string; waitSeconds?: number }
  | FriendCollaborationInput;
export interface CollaborationResponse extends RemoteAbilityResponse { attachments?: AgentAttachment[]; }
export interface AunCollaborationServiceOptions {
  /** 只能由宿主核验原生会话后提供，模型参数不能构造此快照。 */
  readContext: () => Readonly<CollaborationSessionSnapshot>;
  dataDir: string;
  readAunFile: AunFsReader;
  peerMessaging: AunPeerMessagingPort;
  queryMessage?: (requestId: string) => Promise<AunPeerMessageRecord | undefined>;
  friends?: (selfAid: string, input: FriendCollaborationInput, guard: () => void) => Promise<unknown>;
  now?: () => number;
}
const fields: Record<string, readonly string[]> = {
  self: [], catalog: [], discover: ["providerAid", "abilityPath", "windowSeconds"], devices: ["providerAid", "abilityPath", "discoveryId"],
  call: ["providerAid", "abilityPath", "discoveryId", "deviceId", "definitionId", "params", "timeoutSeconds"], result: ["requestId", "waitSeconds"],
  friends: [], friend_invite: ["peerAid", "introduction"], friend_status: ["inviteId"], friend_approve: ["requestId"], friend_reject: ["requestId"],
  message: ["peerAid", "text", "threadId"],
};
const object = (value: unknown): value is JsonObject => !!value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
const aid = (value: unknown): value is string => typeof value === "string" && value.length <= 255 && AID_PATTERN.test(value);
const path = (value: unknown): value is string => typeof value === "string" && value.length <= 256 && /^[a-z][a-z0-9._-]*(?:\/[a-z][a-z0-9._-]*)+$/.test(value);
const pick = (value: JsonObject, keys: readonly string[]): JsonObject => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
function fail(code: string, message: string, data: JsonObject = {}): RemoteAbilityResponse { return { ok: false, message, data: { code, sent: false, ...data } }; }
function checkInput(value: unknown): asserts value is CollaborationInput {
  const invalid = () => { throw new CollaborationContextError("COLLABORATION_INPUT_INVALID", "协作工具参数无效，请使用该动作声明的字段"); };
  if (!object(value) || typeof value.action !== "string" || !Object.hasOwn(fields, value.action)
    || Object.keys(value).some(key => key !== "action" && !fields[String(value.action)].includes(key))) invalid();
  const input = value as JsonObject, action = String(input.action);
  if (["discover", "devices", "call"].includes(action) && !aid(input.providerAid)) invalid();
  if (["devices", "call"].includes(action) && (!path(input.abilityPath) || !id(input.discoveryId))) invalid();
  if (input.abilityPath !== undefined && !path(input.abilityPath) || input.deviceId !== undefined && !id(input.deviceId)
    || input.definitionId !== undefined && !id(input.definitionId) || ["result", "friend_approve", "friend_reject"].includes(action) && !id(input.requestId)
    || action === "friend_status" && !id(input.inviteId) || ["friend_invite", "message"].includes(action) && !aid(input.peerAid)
    || action === "message" && (typeof input.text !== "string" || !input.text.trim() || Buffer.byteLength(input.text) > 96 * 1024 || input.threadId !== undefined && !id(input.threadId))
    || input.introduction !== undefined && (typeof input.introduction !== "string" || !input.introduction.trim() || input.introduction.includes("\0") || Buffer.byteLength(input.introduction) > 16 * 1024)) invalid();
  for (const [name, minimum, maximum] of [["windowSeconds", 1, 30], ["timeoutSeconds", 1, 600], ["waitSeconds", 0, 30]] as const) {
    if (input[name] !== undefined && (!Number.isSafeInteger(input[name]) || Number(input[name]) < minimum || Number(input[name]) > maximum)) invalid();
  }
  if (action === "call") {
    if (!object(input.params)) invalid();
    try { if (Buffer.byteLength(JSON.stringify(input.params)) > 128 * 1024) invalid(); } catch { invalid(); }
  }
}

/** 复用远端契约和账本，仅向已核验的当前原生会话开放声明的协作与好友动作。 */
export class AunCollaborationService {
  private readonly context: Readonly<CollaborationSessionSnapshot>;
  private readonly remote: AunRemoteAbilityService;
  private readonly now: () => number;
  private readonly catalogPrefix: string;
  constructor(private readonly options: AunCollaborationServiceOptions) {
    this.context = options.readContext();
    if (!/^[a-f0-9]{64}$/.test(this.context.scopeId) || !aid(this.context.selfAid) || !aid(this.context.managerAid)) throw new CollaborationContextError("COLLABORATION_CONTEXT_EXPIRED", "协作会话快照无效");
    this.now = options.now ?? Date.now;
    this.catalogPrefix = `catalog-${this.context.scopeId}-`;
    const peerMessaging: AunPeerMessagingPort = {
      send: async input => { this.guard(); const record = await options.peerMessaging.send(input); this.guard(); return record; },
      query: async input => { this.guard(); const record = await options.peerMessaging.query(input); this.guard(); return record; },
    };
    this.remote = new AunRemoteAbilityService({ selfAid: this.context.selfAid, dataDir: join(options.dataDir, "collaboration", this.context.scopeId),
      collaboration: { parent: this.context.parent }, now: this.now, peerMessaging,
      readAunFile: async (...args) => { this.guard(); const text = await options.readAunFile(...args); this.guard(); return text; } });
  }
  private guard(): void {
    let current: Readonly<CollaborationSessionSnapshot>;
    try { current = this.options.readContext(); }
    catch { throw new CollaborationContextError("COLLABORATION_CONTEXT_EXPIRED", "协作会话上下文已失效，请重新核验原生会话"); }
    if (!isDeepStrictEqual(current, this.context)) throw new CollaborationContextError("COLLABORATION_CONTEXT_EXPIRED", "协作会话上下文已改变，请重新核验原生会话");
  }
  async execute(value: unknown, signal?: AbortSignal): Promise<CollaborationResponse> {
    let result: CollaborationResponse | undefined;
    try {
      this.guard(); checkInput(value); signal?.throwIfAborted();
      if (value.action === "message") {
        if (this.context.pluginId !== "workbuddy" || this.context.parent || this.context.requestId || value.peerAid === this.context.selfAid) return fail("COLLABORATION_INPUT_INVALID", "原生消息须由本机 WorkBuddy 发起，远程任务请使用带调用链的能力协作");
        const requestId = `task-${randomUUID()}`, threadId = value.threadId ?? `thread-${randomUUID()}`;
        result = { ok: true, message: "已记录原始 WorkBuddy 会话；回包会自动交回本会话，请勿重发任务", data: { request_id: requestId, selfAid: this.context.selfAid, peerAid: value.peerAid,
          thread_id: threadId, native_session_id: this.context.nativeSessionId, sent: null, may_have_executed: true } };
        try {
          const record = await this.options.peerMessaging.send({ selfAid: this.context.selfAid, peerAid: value.peerAid, requestId, originSessionId: this.context.nativeSessionId,
            payload: { type: "text", text: value.text, request_id: requestId, thread_id: threadId }, ttlSeconds: 600 });
          result.data.sent = true; result.data.status = record.status;
        } catch {
          result.ok = false; result.message = "消息投递状态未知，请按原请求查询，勿重新派发";
        }
        this.guard(); return result;
      }
      if (value.action === "result" && value.requestId.startsWith("task-") && this.options.queryMessage) {
        const record = await this.options.queryMessage(value.requestId); this.guard();
        if (!record) return fail("REQUEST_NOT_FOUND", "当前原生会话及身份绑定没有该普通消息原请求");
        return { ok: true, message: "已读取原普通消息及原生交付状态，未重新发送", data: { request_id: record.requestId, peer_aid: record.peerAid,
          status: record.status, sent: record.deliveryStatus ? true : null, reply_delivery: record.replyDelivery,
          replies: (record.replies ?? []).map(reply => ({ received_at: reply.receivedAt, payload: reply.payload })) } };
      }
      if (value.action === "friends" || value.action === "friend_invite" || value.action === "friend_status" || value.action === "friend_approve" || value.action === "friend_reject") {
        if (!this.options.friends) return fail("FRIEND_UNAVAILABLE", "当前 AUN 好友服务不可用");
        if (value.action !== "friends" && value.action !== "friend_status") result = { ok: false, message: "好友操作结果待确认", data: {
          sent: null, may_have_executed: true, ...("requestId" in value ? { request_id: value.requestId } : {}), next_action: { action: "friends", resend_allowed: false } } };
        const data = await this.options.friends(this.context.selfAid, value, () => { this.guard(); signal?.throwIfAborted(); }) as JsonObject;
        result = { ok: true, message: "好友操作已完成", data: { ...result?.data, ...data,
          ...(value.action === "friend_invite" ? { sent: data.state !== "queued", next_action: { action: "friend_status", inviteId: data.inviteId, resend_allowed: false } } : {}) } };
        this.guard(); return result;
      }
      if (value.action === "self") result = { ok: true, message: "已核验当前会话身份", data: { selfAid: this.context.selfAid, managerAid: this.context.managerAid, pluginId: this.context.pluginId, nativeSessionId: this.context.nativeSessionId, bindingVersion: this.context.bindingVersion } };
      else if (value.action === "catalog") result = await this.catalog(signal);
      else if (value.action === "result" && value.requestId.startsWith(this.catalogPrefix)) {
        const record = await this.options.peerMessaging.query({ selfAid: this.context.selfAid, peerAid: this.context.managerAid, requestId: value.requestId });
        result = this.catalogResult(record, value.requestId);
      } else {
        const options: Record<string, string | boolean> = {};
        if ("discoveryId" in value) options.discovery = value.discoveryId;
        if (value.action === "discover") options.window = `${value.windowSeconds ?? 5}s`;
        if (value.action === "call") {
          options.params = JSON.stringify(value.params); options.timeout = `${value.timeoutSeconds ?? 60}s`;
          if (value.deviceId) options["device-id"] = value.deviceId;
          if (value.definitionId) options["definition-id"] = value.definitionId;
        }
        if (value.action === "result" && value.waitSeconds) options.wait = `${value.waitSeconds}s`;
        const command: RemoteAbilityCommand = { action: value.action, options,
          ...("providerAid" in value ? { providerAid: value.providerAid } : {}), ...("abilityPath" in value ? { abilityPath: value.abilityPath } : {}),
          ...(value.action === "result" ? { requestId: value.requestId } : {}) };
        result = await this.remote.execute(command, signal);
        if (result.ok && value.action === "discover" && value.abilityPath) {
          const detail = await this.remote.execute({ action: "info", providerAid: value.providerAid, abilityPath: value.abilityPath, options: { discovery: String(result.data.discovery_id) } }, signal);
          result = detail.ok ? { ...result, data: { ...result.data, definition: detail.data.definition } }
            : { ...detail, data: { ...result.data, ...detail.data, request_id: result.data.request_id, sent: result.data.sent, stage: "contract" } };
        }
        result = await this.attachments(this.restrictedResult(result));
      }
      this.guard(); return result;
    } catch (error) {
      if (error instanceof CollaborationContextError) return error.code === "COLLABORATION_INPUT_INVALID" ? fail(error.code, error.message) : maskInvalidatedCollaborationResponse(result, error.code);
      if (object(value) && typeof value.action === "string" && value.action.startsWith("friend") && error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
        const failure = error as { code: string; message?: string };
        if (failure.code.startsWith("FRIEND_")) return fail(failure.code, failure.message ?? "好友操作失败", result?.data);
      }
      return fail(signal?.aborted ? "COLLABORATION_ABORTED" : "COLLABORATION_FAILED", "协作工具处理失败，请核对当前身份和目标状态");
    }
  }
  private async catalog(signal?: AbortSignal): Promise<RemoteAbilityResponse> {
    const requestId = `${this.catalogPrefix}${randomUUID()}`;
    let sent: boolean | null = false;
    try {
      this.guard(); signal?.throwIfAborted();
      sent = null;
      const record = await this.options.peerMessaging.send({ selfAid: this.context.selfAid, peerAid: this.context.managerAid, requestId,
        payload: { type: "text", text: "/ablist --json", request_id: requestId, thread_id: requestId }, ttlSeconds: 60, waitMs: 5_000 });
      sent = true; this.guard(); return this.catalogResult(record, requestId);
    } catch (error) {
      if (error instanceof CollaborationContextError) return maskInvalidatedCollaborationResponse({ ok: false, message: "", data: { request_id: requestId, sent } }, error.code);
      return fail("EXECUTION_UNKNOWN", "目录查询发送状态未知，请查询原请求", { request_id: requestId, sent: null, next_action: { action: "result", requestId, resend_allowed: false } });
    }
  }
  private catalogResult(record: AunPeerMessageRecord, requestId: string): RemoteAbilityResponse {
    const base = { request_id: requestId, sent: true, next_action: { action: "result", requestId, resend_allowed: false } };
    const invalid = () => fail("COLLABORATION_CATALOG_INVALID", "管理员目录回包无效，请核对授权、来源和本次请求关联", base);
    const payload = { type: "text", text: "/ablist --json", request_id: requestId, thread_id: requestId };
    if (!requestId.startsWith(this.catalogPrefix) || record.selfAid !== this.context.selfAid || record.peerAid !== this.context.managerAid
      || record.requestId !== requestId || !isDeepStrictEqual(record.payload, payload)) return invalid();
    const reply = record.response;
    if (!reply) return fail(record.status === "unknown" ? "EXECUTION_UNKNOWN" : "RESULT_PENDING", "管理员目录尚未返回，请查询原请求", base);
    if (reply.type !== "text" || reply.request_id !== requestId || reply.thread_id !== requestId || typeof reply.text !== "string"
      || Buffer.byteLength(reply.text) > 128 * 1024 || !record.replies?.some(item => isDeepStrictEqual(item.payload, reply))) return invalid();
    let value: unknown;
    try { value = JSON.parse(reply.text); } catch { return invalid(); }
    if (!record.replies?.length || record.replies.some(item => {
      const candidate = item.payload;
      if (candidate.type !== "text" || candidate.request_id !== requestId || candidate.thread_id !== requestId || typeof candidate.text !== "string") return true;
      try { return !isDeepStrictEqual(JSON.parse(candidate.text), value); } catch { return true; }
    })) return invalid();
    if (!object(value) || value.bridgeAid !== this.context.managerAid || !Array.isArray(value.agents) || value.agents.length > 256 || value.catalogError !== undefined || value.error !== undefined) return invalid();
    const agents: JsonObject[] = [];
    for (const agent of value.agents) {
      if (!object(agent) || typeof agent.id !== "string" || !agent.id.trim()
        || ["displayName", "status", "abilityStatus", "abilityReason", "reason"].some(key => agent[key] !== undefined && typeof agent[key] !== "string")
        || agent.callable !== undefined && typeof agent.callable !== "boolean" || agent.aids !== undefined && (!Array.isArray(agent.aids) || !agent.aids.every(aid))
        || agent.abilities !== undefined && (!Array.isArray(agent.abilities) || !agent.abilities.every(item => object(item) && path(item.path) && ["name", "summary"].every(key => item[key] === undefined || typeof item[key] === "string")))) return invalid();
      const connection = agent.connection;
      if (connection !== undefined && (!object(connection) || connection.transport !== "cdp" || connection.host !== "127.0.0.1"
        || typeof connection.port !== "number" || !Number.isInteger(connection.port) || connection.port < 1 || connection.port > 65535)) return invalid();
      agents.push({ ...pick(agent, ["id", "displayName", "status", "callable", "aids", "abilityStatus", "abilityReason", "reason"]),
        ...(object(connection) ? { connection: pick(connection, ["transport", "host", "port"]) } : {}),
        ...(Array.isArray(agent.abilities) ? { abilities: agent.abilities.map(item => pick(item as JsonObject, ["path", "name", "summary"])) } : {}) });
    }
    return { ok: true, message: "管理员目录查询完成", data: { request_id: requestId, bridgeAid: value.bridgeAid, agents, observedAt: this.now() } };
  }
  private async attachments(result: RemoteAbilityResponse): Promise<CollaborationResponse> {
    const refs = object(result.data.result) ? result.data.result.attachments : undefined;
    if (!result.ok || result.data.business_ok !== true || result.data.result_validated !== true || refs === undefined || Array.isArray(refs) && !refs.length) return result;
    try {
      if (!Array.isArray(refs) || refs.some(ref => parseAunAttachment(ref).ownerAid !== result.data.provider_aid)
        || typeof result.data.request_id !== "string" || !aid(result.data.provider_aid)) throw new Error("附件归属无效");
      this.guard();
      const record = await this.options.peerMessaging.query({ selfAid: this.context.selfAid, peerAid: result.data.provider_aid, requestId: result.data.request_id, attachmentOutput: true });
      this.guard();
      if (record.selfAid !== this.context.selfAid || record.peerAid !== result.data.provider_aid || record.requestId !== result.data.request_id || record.status !== "completed"
        || record.response?.role !== "result" || record.response.ok !== true || !isDeepStrictEqual(record.response.result, result.data.result)
        || !record.attachments || record.attachments.length !== refs.length) throw new Error("原请求附件未完成校验");
      validateAttachments(record.attachments);
      return { ...result, data: { ...result.data, attachment_state: "downloaded" }, attachments: record.attachments };
    } catch (error) {
      if (error instanceof CollaborationContextError) throw error;
      return { ...result, ok: false, message: "业务已完成，但附件取得失败，请查询原请求，勿重新生成", data: { ...result.data, code: "COLLABORATION_ATTACHMENT_FAILED", attachment_state: "failed",
        next_action: { action: "result", requestId: result.data.request_id, resend_allowed: false } } };
    }
  }
  private restrictedResult(result: RemoteAbilityResponse): RemoteAbilityResponse {
    const data = pick(result.data, ["code", "stage", "sent", "provider_aid", "ability_path", "definition_id", "device_id", "discovery_id", "source", "fetched_at", "expires_at", "stale",
      "request_id", "call_id", "operation_id", "transport_state", "execution_state", "business_ok", "result_validated", "result", "may_have_executed", "ack_received", "window_closed", "response_count",
      "invalid_response_count", "coverage", "devices", "definitions", "definition", "capabilities", "schema_errors", "provider_error", "results", "collection_state"]);
    if (!result.ok) data.next_action = typeof data.request_id === "string" ? { action: "result", requestId: data.request_id, resend_allowed: false } : { action: "stop", resend_allowed: false };
    return { ...result, message: result.ok ? result.message : "协作能力尚未完成，请核对错误码并查询原请求", data };
  }
}

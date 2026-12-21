export interface CollaborationToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, { type: string; minLength?: number; minimum?: number; maximum?: number }>; required: string[]; additionalProperties: false };
}

/** 身份失效后只保留定位原请求所需的发送状态，不再交付旧业务内容。 */
export function maskInvalidatedCollaborationResponse(result?: { ok: boolean; message: string; data: Record<string, unknown> }, code = "COLLABORATION_CONTEXT_EXPIRED"): { ok: boolean; message: string; data: Record<string, unknown> } {
  const requestId = typeof result?.data.request_id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(result.data.request_id) ? result.data.request_id : undefined;
  const next = result?.data.next_action as { action?: unknown } | undefined;
  if (next?.action === "friends" || next?.action === "friend_status") {
    const inviteId = typeof result?.data.inviteId === "string" && /^[A-Za-z0-9_.:-]{1,512}$/.test(result.data.inviteId) ? result.data.inviteId : undefined;
    return { ok: false, message: "好友操作的会话上下文已失效，请恢复原身份后查询原邀请或好友列表，勿重复提交", data: { code,
      sent: typeof result?.data.sent === "boolean" ? result.data.sent : null, may_have_executed: true,
      ...(requestId ? { request_id: requestId } : {}), ...(inviteId ? { inviteId } : {}),
      next_action: inviteId ? { action: "friend_status", inviteId, resend_allowed: false } : { action: "friends", resend_allowed: false } } };
  }
  const sent = requestId ? result?.data.sent === true ? true : result?.data.sent === false ? false : null : false;
  return { ok: false, message: "协作会话上下文已失效，请恢复同一原绑定及原会话范围后查询原请求；已解绑或改绑时由运维按原身份账本核对，勿重新派发", data: { code, sent, may_have_executed: sent !== false,
    ...(requestId ? { request_id: requestId, next_action: { action: "result", requestId, resend_allowed: false } } : {}) } };
}

const text = { type: "string", minLength: 1 };
const fields = {
  providerAid: text, abilityPath: text, discoveryId: text, deviceId: text, definitionId: text, requestId: text,
  peerAid: text, introduction: text, inviteId: text, text, threadId: text,
  params: { type: "object" }, windowSeconds: { type: "integer", minimum: 1, maximum: 30 },
  timeoutSeconds: { type: "integer", minimum: 1, maximum: 600 }, waitSeconds: { type: "integer", minimum: 0, maximum: 30 },
};
function tool(action: string, description: string, required: (keyof typeof fields)[] = [], optional: (keyof typeof fields)[] = []): CollaborationToolDefinition {
  return { name: `aun_${action}`, description, inputSchema: { type: "object", properties: Object.fromEntries([...required, ...optional].map(key => [key, fields[key]])), required, additionalProperties: false } };
}
export const COLLABORATION_TOOLS: readonly CollaborationToolDefinition[] = [
  tool("self", "读取本原生会话当前关联的自身 AID 与管理员 AID。"),
  tool("catalog", "向管理员查询其他 Agent 的 AID 与能力摘要。"),
  tool("discover", "发现目标 AID 的公开能力、准确契约及在线设备。", ["providerAid"], ["abilityPath", "windowSeconds"]),
  tool("devices", "读取当前发现快照内指定能力的设备。", ["providerAid", "abilityPath", "discoveryId"]),
  tool("call", "以本会话身份调用已发现的精确能力；多个设备时须明确选择。", ["providerAid", "abilityPath", "discoveryId", "params"], ["deviceId", "definitionId", "timeoutSeconds"]),
  tool("result", "查询本会话原请求的真实结果，不重新提交业务。", ["requestId"], ["waitSeconds"]),
  tool("friends", "查询当前会话 Agent 的好友白名单、申请和出站邀请。"),
  tool("friend_invite", "以当前会话 Agent 加密邀请一个 AUN AID；单独发出不写白名单，对方接受后，本机具备 Owner 审批能力时自动批准匹配的反向申请。", ["peerAid"], ["introduction"]),
  tool("friend_status", "查询当前会话 Agent 发出的好友邀请状态。", ["inviteId"]),
  tool("friend_approve", "由当前会话 Agent 的真实本机 Owner 批准入站好友申请。", ["requestId"]),
  tool("friend_reject", "由当前会话 Agent 的真实本机 Owner 拒绝入站好友申请。", ["requestId"]),
];

export const WORKBUDDY_MESSAGE_TOOL = tool("message", "以当前 WorkBuddy AID 向另一 AID 发消息，自动保存本原生会话 ID；完成或失败的 Reply 会送回本会话，不需自行轮询或重发。", ["peerAid", "text"], ["threadId"]);

export function collaborationToolInput(name: string, input: unknown): Record<string, unknown> {
  const definition = [...COLLABORATION_TOOLS, WORKBUDDY_MESSAGE_TOOL].find(item => item.name === name);
  if (!definition) throw Object.assign(new Error("未知协作工具"), { code: "COLLABORATION_TOOL_UNKNOWN" });
  const invalid = () => { throw Object.assign(new Error("协作工具参数不符合业务契约"), { code: "COLLABORATION_ARGUMENT_INVALID" }); };
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const value = input as Record<string, unknown>, schema = definition.inputSchema;
  if (schema.required.some(key => !Object.hasOwn(value, key))) invalid();
  for (const key of Object.keys(value)) {
    const field = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined, item = value[key];
    if (!field || field.type === "string" && (typeof item !== "string" || !item.trim())
      || field.type === "object" && (!item || typeof item !== "object" || Array.isArray(item))
      || field.type === "integer" && (!Number.isSafeInteger(item) || Number(item) < field.minimum! || Number(item) > field.maximum!)) invalid();
  }
  return { action: name.slice(4), ...value };
}

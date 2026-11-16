import { AID_PATTERN } from "../../aid-pattern";

export type AbilityControlCommand =
  | { action: "help" | "list" | "revoke" | "pending" | "grants" | "confirm-view" | "reject-view" }
  | { action: "grant-view"; grantDurationMs: number | null }
  | { action: "select-view"; indexes: number[] }
  | { action: "publish"; paths: string[] }
  | { action: "approve" | "reject"; key: string; confirmationFingerprint: string; grantDurationMs?: number | null }
  | { action: "revoke-grant"; grantId: string };

export interface AbilityControlMessage {
  command: AbilityControlCommand;
  peerId: string;
  messageId?: string;
  threadId?: string;
}

const aidPattern = AID_PATTERN;
const pathPattern = /^(?!protocol\/|definitions\/)[a-z0-9]+(?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9]+(?:[a-z0-9._-]*[a-z0-9])?)+$/;
const fingerprintPattern = /^[0-9a-f]{64}$/;
const maxControlTextLength = 4096;
const selectionPattern = /^\d+(?:[,\s]+\d+)*$/;

export function isAbilitySelectionText(text: string): boolean {
  return selectionPattern.test(text.trim());
}

export function parseAbilityControl(text: string): AbilityControlCommand | undefined {
  if (text === "确认") return { action: "confirm-view" };
  if (text === "拒绝") return { action: "reject-view" };
  if (text === "允许12小时" || text === "允许该 Peer 使用此能力12小时") return { action: "grant-view", grantDurationMs: 43_200_000 };
  if (text === "永久允许" || text === "永久允许该 Peer 使用此能力") return { action: "grant-view", grantDurationMs: null };
  const trimmed = text.replace(/^ +| +$/g, "");
  if (isAbilitySelectionText(trimmed)) {
    const indexes = trimmed.replace(/,/g, " ").split(/\s+/).map(value => Number(value));
    if (indexes.some(value => !Number.isSafeInteger(value) || value < 1)) throw new Error("Ability 清单编号格式无效：请使用从 1 开始的编号");
    if (new Set(indexes).size !== indexes.length) throw new Error("Ability 清单编号不能重复");
    return { action: "select-view", indexes };
  }
  if (!/^\/ability(?:\s|$)/.test(trimmed)) return undefined;
  if (text.length > maxControlTextLength) throw new Error("Ability 管理命令过长，最多允许 4096 个字符");
  if (!/^[a-z0-9./ _-]+$/.test(trimmed)) throw new Error("Ability 管理命令格式无效：请发送单行完整命令，仅使用空格分隔参数");
  const [, action, ...args] = trimmed.split(/ +/);
  if (["help", "list", "revoke", "pending", "grants"].includes(action) && args.length === 0) return { action: action as "help" | "list" | "revoke" | "pending" | "grants" };
  if (action === "publish") {
    if (!args.length) throw new Error("Ability 发布命令缺少路径参数");
    if (args.some(path => path.length > 512 || !pathPattern.test(path))) throw new Error("Ability 路径格式无效：必须符合插件 Ability path 规则且不能使用协议保留命名空间");
    if (new Set(args).size !== args.length) throw new Error("Ability 发布路径不能重复");
    return { action, paths: args };
  }
  if ((action === "approve" || action === "reject") && (args.length === 2 || args.length === 3)) {
    if (!args.slice(0, 2).every(value => fingerprintPattern.test(value))) throw new Error("Ability 操作键与确认指纹格式无效：必须是完整的 64 位小写十六进制摘要");
    if (args.length === 3 && (action !== "approve" || !["12h", "permanent"].includes(args[2]))) throw new Error("持续授权只支持批准命令的 12h 或 permanent 选项");
    return { action, key: args[0], confirmationFingerprint: args[1], ...(args.length === 3 ? { grantDurationMs: args[2] === "permanent" ? null : 43_200_000 } : {}) };
  }
  if (action === "revoke-grant" && args.length === 1 && /^[0-9a-f-]{16,128}$/.test(args[0])) {
    return { action, grantId: args[0] };
  }
  throw new Error("Ability 管理命令或参数数量不正确，请发送 /ability help 查看用法");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function abilityControlText(value: unknown): string {
  const raw = record(value), body = record(raw?.payload);
  if (body?.type === "action_card_reply") return typeof body.action_value === "string" ? body.action_value : typeof body.value === "string" ? body.value : "";
  return typeof raw?.payload === "string" ? raw.payload : typeof body?.text === "string" ? body.text : "";
}

export function parseAbilityControlMessage(value: unknown, providerAid: string, ownerAid?: string): AbilityControlMessage | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const body = record(raw.payload);
  const text = abilityControlText(raw);
  const command = parseAbilityControl(text);
  const cardReply = body?.type === "action_card_reply";
  if (cardReply && ((body.behavior !== undefined && body.behavior !== "reply") || !command || !["approve", "reject"].includes(command.action)
    || typeof body.card_message_id !== "string" || !body.card_message_id || body.card_message_id.length > 512
    || (body.ref_message_id !== undefined && body.ref_message_id !== body.card_message_id)
    || (body.action_value !== undefined && body.value !== undefined && body.action_value !== body.value))) throw new Error("Ability 审批卡片回复无效，需使用原申请卡片的明确批准或拒绝按钮");
  if (!command) return undefined;
  const envelope = record(raw.envelope);
  if (raw.envelope !== undefined && !envelope) throw new Error("Ability 管理消息的认证信封格式无效");
  const peerId = typeof raw.from === "string" ? raw.from : typeof envelope?.from === "string" ? envelope.from : "";
  if (!aidPattern.test(peerId) || peerId === providerAid || !aidPattern.test(providerAid)) throw new Error("Ability 管理消息来源必须是该 Provider 配置的 Owner 身份");
  for (const fields of [raw, body, envelope]) {
    if (!fields) continue;
    if ([fields.from, fields.sender_aid].some(sender => sender !== undefined && sender !== peerId)) throw new Error("Ability 管理消息来源与认证信封身份不一致");
    if (fields.to !== undefined && fields.to !== providerAid) throw new Error("Ability 管理消息收件者与当前 Provider 不一致");
  }
  const privateMessage = [raw, body, envelope].every(fields => !fields || (fields.group_id === undefined && fields.group_aid === undefined
    && (fields.chat_type === undefined || ["private", "direct", "p2p", "dm"].includes(String(fields.chat_type)))));
  if (raw.encrypted !== true || !privateMessage) throw new Error("Ability 管理命令仅接受 Owner 的加密私聊消息");
  if ((raw.type !== undefined && !["text", "message", ...(cardReply ? ["action_card_reply"] : [])].includes(String(raw.type))) || (body?.type !== undefined && body.type !== "text" && !cardReply)
    || raw.attachments !== undefined || body?.attachments !== undefined) throw new Error("Ability 管理命令必须是无附件的纯文本消息，通知和错误不能作为命令");
  if (!ownerAid || !aidPattern.test(ownerAid)) throw Object.assign(new Error("尚未配置有效的 Ability Owner，请先在本机配置该 Provider 的 Owner AID"), { code: "ability_owner_unconfigured" });
  if (peerId !== ownerAid) throw new Error("Ability 管理消息来源必须是该 Provider 配置的 Owner 身份");
  return { command, peerId,
    ...(typeof raw.message_id === "string" ? { messageId: raw.message_id } : {}),
    ...(typeof body?.thread_id === "string" ? { threadId: body.thread_id } : {}),
  };
}

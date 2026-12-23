import { isInteractionResponse, type AgentInteractionResponse } from "../../agent-interaction";
import { AID_PATTERN } from "../../aid-pattern";
import type { AunPeerMessageRecord, AunPeerMessagingPort } from "./peer-messaging";

/** 本工程 AUN 对端消息命令的最小参数面。输出格式由插件 HTTP 外壳统一封装。 */
export const AUN_MESSAGE_USAGE =
  "用法：aba aun message send --self <本端AID> --to <对端AID> --thread <话题ID> --text '<正文>' [--origin-session <原生会话ID>] [--encrypt yes|auto] [--wait <时长>] [--ttl <秒>] [--interaction-mode task-bound] [--format json]\n"
  + "      aba aun message interaction-respond --self <本端AID> --to <对端AID> --thread <话题ID> --response '<结构化确认JSON>' [--format json]\n"
  + "      aba aun message interrupt <原请求ID> --self <本端AID> --to <对端AID> --thread <话题ID> [--format json]\n"
  + "      aba aun message query <请求ID> --self <本端AID> --to <对端AID> [--attachment-output] [--format json]\n"
  + "普通消息支持关联回复；delivered 仅表示送达，completed 表示本轮回复结束，仍需检查 replies 是否为结果或澄清问题。\n"
  + "WorkBuddy 普通消息发送必须提供 --origin-session，或使用自动保存来源的原生 aun_message 工具。\n"
  + "--attachment-output 下载原请求成功完成后的回复附件；纯文本回复返回空列表，待回包时先查询 replies。";

export class MessageCliError extends Error {
  constructor(readonly code: "INVALID_ARGUMENT" | "NOT_SUPPORTED", message: string) {
    super(message);
    this.name = "MessageCliError";
  }
}

type MessageSendCommand = {
  action: "send";
  selfAid: string;
  peerAid: string;
  threadId: string;
  text: string;
  encrypt: "yes" | "no" | "auto";
  waitMs?: number;
  ttlSeconds?: number;
  interactionMode?: "task-bound";
  originSessionId?: string;
};

type MessageQueryCommand = {
  action: "query";
  selfAid: string;
  peerAid: string;
  requestId: string;
  attachmentOutput?: boolean;
};

type MessageInteractionCommand = { action: "interaction-respond"; selfAid: string; peerAid: string; threadId: string; response: AgentInteractionResponse };
type MessageInterruptCommand = { action: "interrupt"; selfAid: string; peerAid: string; threadId: string; requestId: string };
export type MessageCommand = MessageSendCommand | MessageQueryCommand | MessageInteractionCommand | MessageInterruptCommand;

const valuePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

function invalid(message: string): never {
  throw new MessageCliError("INVALID_ARGUMENT", message);
}

function requiredAid(value: string | undefined, option: string): string {
  if (!value || !AID_PATTERN.test(value)) invalid(`${option} 需要有效的 AID`);
  return value;
}

function requiredId(value: string | undefined, option: string): string {
  if (!value || !valuePattern.test(value)) invalid(`${option} 需要有效的请求或话题标识`);
  return value;
}

function parseDuration(value: string | undefined, option: string, defaultUnit: "ms" | "s", maximum: number, allowZero = false): number {
  if (value === undefined || !/^\d+(?:ms|s|m)?$/i.test(value)) invalid(`${option} 需要正整数时长`);
  const match = value.match(/^(\d+)(ms|s|m)?$/i)!;
  const amount = Number(match[1]);
  const unit = (match[2]?.toLowerCase() ?? defaultUnit);
  const multiplier = unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
  const milliseconds = amount * multiplier;
  if (!Number.isSafeInteger(milliseconds) || (!allowZero && milliseconds < multiplier) || milliseconds > maximum) {
    invalid(`${option} 超出允许范围`);
  }
  return milliseconds;
}

function parseOptionValue(args: string[], index: number, option: string, allowLeadingDashes = false): [string, number] {
  const value = args[index + 1];
  if (value === undefined || !value || !allowLeadingDashes && value.startsWith("--")) invalid(`${option} 需要参数`);
  return [value, index + 1];
}

/** 解析 `aba aun message` 后的 argv；不执行 shell，也不读取文件。 */
export function parseMessageCommand(argv: string[]): MessageCommand {
  const args = [...argv];
  if (args[0] === "message") args.shift();
  const action = args.shift();
  if (action !== "send" && action !== "query" && action !== "interaction-respond" && action !== "interrupt") invalid(AUN_MESSAGE_USAGE);

  const values: string[] = [];
  const options = new Map<string, string | true>();
  let format = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      values.push(arg);
      continue;
    }
    if (arg === "--json") {
      if (format || index !== args.length - 1) invalid("--json 只能作为命令末尾的输出格式参数，且只能出现一次");
      format = true;
      continue;
    }
    if (arg === "--format") {
      if (format || index !== args.length - 2 || args[index + 1] !== "json") invalid("消息命令仅支持末尾唯一的 --format json");
      format = true;
      index++;
      continue;
    }
    const key = arg.slice(2);
    const booleanOption = key === "attachment-output";
    const allowed = action === "send"
      ? ["self", "to", "thread", "text", "encrypt", "wait", "wait-ms", "ttl", "ttl-seconds", "interaction-mode", "origin-session"]
      : action === "interrupt" ? ["self", "to", "thread"] : action === "interaction-respond" ? ["self", "to", "thread", "response"] : ["self", "to", "attachment-output"];
    if (!allowed.includes(key) || options.has(key) || key === "wait-ms" && options.has("wait") || key === "wait" && options.has("wait-ms")
      || key === "ttl-seconds" && options.has("ttl") || key === "ttl" && options.has("ttl-seconds")) invalid(`不支持或重复的消息参数：${arg}`);
    if (booleanOption) {
      options.set(key, true);
      continue;
    }
    const [value, next] = parseOptionValue(args, index, arg, key === "text");
    options.set(key, value);
    index = next;
  }

  const selfAid = requiredAid(typeof options.get("self") === "string" ? options.get("self") as string : undefined, "--self");
  const peerAid = requiredAid(typeof options.get("to") === "string" ? options.get("to") as string : undefined, "--to");
  if (action === "interrupt") {
    if (values.length !== 1) invalid("interrupt 需要原请求 ID");
    return { action, selfAid, peerAid, threadId: requiredId(options.get("thread") as string | undefined, "--thread"), requestId: requiredId(values[0], "原请求 ID") };
  }
  if (action === "interaction-respond") {
    if (values.length) invalid("interaction-respond 不接受位置参数");
    const threadId = requiredId(options.get("thread") as string | undefined, "--thread");
    let response: unknown;
    try { response = JSON.parse(options.get("response") as string); } catch { invalid("--response 需要结构化确认 JSON"); }
    if (!isInteractionResponse(response)) invalid("--response 字段无效");
    return { action, selfAid, peerAid, threadId, response };
  }
  if (action === "query") {
    if (values.length !== 1) invalid("query 需要一个原请求 ID");
    const requestId = requiredId(values[0], "请求 ID");
    return { action, selfAid, peerAid, requestId, ...(options.has("attachment-output") ? { attachmentOutput: true } : {}) };
  }

  if (values.length) invalid("send 不接受位置参数，请使用 --thread 和 --text");
  const threadId = requiredId(typeof options.get("thread") === "string" ? options.get("thread") as string : undefined, "--thread");
  const text = typeof options.get("text") === "string" ? options.get("text") as string : undefined;
  if (!text || !text.trim()) invalid("--text 需要非空正文");
  if (options.has("attachment-output")) invalid("--attachment-output 只适用于 query");
  if (options.has("interaction-mode") && options.get("interaction-mode") !== "task-bound") invalid("--interaction-mode 只支持 task-bound");
  const encryptValue = options.get("encrypt");
  const encrypt = encryptValue === undefined ? "yes" : encryptValue === "yes" || encryptValue === "auto" || encryptValue === "no" ? encryptValue : invalid("--encrypt 只能是 yes、no 或 auto");
  if (encrypt === "no") throw new MessageCliError("NOT_SUPPORTED", "AUN 对端消息必须使用加密发送，不支持 --encrypt no");
  const waitValue = (options.get("wait") ?? options.get("wait-ms")) as string | undefined;
  const ttlValue = (options.get("ttl") ?? options.get("ttl-seconds")) as string | undefined;
  const waitMs = waitValue === undefined ? undefined : parseDuration(waitValue, "--wait", "ms", 30_000, true);
  const ttlMilliseconds = ttlValue === undefined ? undefined : parseDuration(ttlValue, "--ttl", "s", 86_400_000);
  if (ttlMilliseconds !== undefined && ttlMilliseconds % 1000) invalid("--ttl 必须是整数秒");
  return {
    action, selfAid, peerAid, threadId, text, encrypt,
    ...(options.has("origin-session") ? { originSessionId: requiredId(options.get("origin-session") as string, "--origin-session") } : {}),
    ...(options.has("interaction-mode") ? { interactionMode: "task-bound" as const } : {}),
    ...(waitMs === undefined ? {} : { waitMs }),
    ...(ttlMilliseconds === undefined ? {} : { ttlSeconds: ttlMilliseconds / 1000 }),
  };
}

/** 将命令交给现有持久账本；该函数不自行发送 SDK 消息或执行重试。 */
export async function executeMessageCommand(command: MessageCommand, port: AunPeerMessagingPort): Promise<{ action: MessageCommand["action"]; record: AunPeerMessageRecord }> {
  if (command.action === "send") {
    const record = await port.send({
      selfAid: command.selfAid,
      peerAid: command.peerAid,
      ...(command.originSessionId ? { originSessionId: command.originSessionId } : {}),
      payload: { type: "text", text: command.text, thread_id: command.threadId, ...(command.interactionMode ? { interaction_mode: command.interactionMode } : {}) },
      ...(command.waitMs === undefined ? {} : { waitMs: command.waitMs }),
      ...(command.ttlSeconds === undefined ? {} : { ttlSeconds: command.ttlSeconds }),
    });
    return { action: command.action, record };
  }
  if (command.action === "interrupt") {
    const record = await port.send({ selfAid: command.selfAid, peerAid: command.peerAid,
      payload: { type: "text", text: "", thread_id: command.threadId, task_interrupt: { requestId: command.requestId } }, waitMs: 15_000, ttlSeconds: 30 });
    return { action: command.action, record };
  }
  if (command.action === "interaction-respond") {
    const record = await port.send({ selfAid: command.selfAid, peerAid: command.peerAid, requestId: command.response.responseId,
      payload: { type: "text", text: "", thread_id: command.threadId, request_id: command.response.responseId, interaction_response: command.response }, ttlSeconds: 3600 });
    return { action: command.action, record };
  }
  const record = await port.query({ selfAid: command.selfAid, peerAid: command.peerAid, requestId: command.requestId, ...(command.attachmentOutput ? { attachmentOutput: true } : {}) });
  return { action: command.action, record };
}

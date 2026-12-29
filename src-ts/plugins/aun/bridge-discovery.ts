import { AID_PATTERN } from "../../aid-pattern";
import { parseDocument } from "yaml";
import { BridgeDirectoryError, normalizeBridgeHostAlias, OWNER_CONTACTS_PATH } from "./owner-directory";
import type { readAunOwnership } from "./ownership";

export const AUN_BRIDGE_USAGE = "aba aun bridge register <BridgeAID> --alias <联系人备注名> --self <已连接OwnerAID> [--json]\n      aba aun bridge resolve --host <主机标识> --self <本工程已连接AID> [--json]\n      aba aun bridge cleanup --self <已连接AID> [--remove <完整BridgeAID>]... [--json]（省略 --remove 只查询）";

export interface BridgeCommand {
  action: "resolve" | "register" | "cleanup";
  remove?: string[];
  selfAid: string;
  hostAlias?: string;
  aid?: string;
  alias?: string;
}

export function parseBridgeCommand(args: string[]): BridgeCommand {
  const action = args[0];
  if (action !== "resolve" && action !== "register" && action !== "cleanup") throw new BridgeDirectoryError("INVALID_REQUEST", AUN_BRIDGE_USAGE);
  const flags = new Map<string, string>();
  const positional: string[] = [];
  const remove = new Set<string>();
  let json = false;
  for (let index = 1; index < args.length; index++) {
    const key = args[index];
    if (key === "--json") {
      if (json || flags.has("--format")) throw new BridgeDirectoryError("INVALID_REQUEST", "Bridge JSON 输出格式不能重复指定");
      json = true;
      continue;
    }
    if (!key.startsWith("--")) { positional.push(key); continue; }
    if (action === "cleanup" && key === "--remove") {
      const aid = args[++index];
      if (!aid?.startsWith("bridge") || !AID_PATTERN.test(aid) || remove.has(aid)) throw new BridgeDirectoryError("INVALID_REQUEST", "请逐个指定完整且不重复的 Bridge AID");
      remove.add(aid);
      continue;
    }
    if (!["--self", "--host", "--alias", "--format"].includes(key) || flags.has(key) || key === "--format" && json
      || !args[index + 1] || args[index + 1].startsWith("--")) throw new BridgeDirectoryError("INVALID_REQUEST", `Bridge 参数无效：${key}`);
    flags.set(key, args[++index]);
  }
  if (flags.has("--format") && flags.get("--format") !== "json") throw new BridgeDirectoryError("INVALID_REQUEST", "Bridge 仅支持 json 输出格式");
  const selfAid = flags.get("--self") ?? "";
  if (!AID_PATTERN.test(selfAid)) throw new BridgeDirectoryError("INVALID_REQUEST", "Bridge 命令需要 --self 指定本工程已连接的身份");
  if (action === "cleanup") {
    if (positional.length || flags.has("--host") || flags.has("--alias") || remove.has(selfAid)) throw new BridgeDirectoryError("INVALID_REQUEST", AUN_BRIDGE_USAGE);
    return { action, selfAid, remove: [...remove] };
  }
  if (action === "register") {
    const aid = positional[0], alias = flags.get("--alias");
    if (positional.length !== 1 || !aid || !AID_PATTERN.test(aid) || aid === selfAid || !alias || flags.has("--host")) throw new BridgeDirectoryError("INVALID_REQUEST", AUN_BRIDGE_USAGE);
    return { action, selfAid, aid, alias: normalizeBridgeHostAlias(alias) };
  }
  const hostAlias = flags.get("--host");
  if (!hostAlias || flags.has("--alias") || positional.length) throw new BridgeDirectoryError("INVALID_REQUEST", AUN_BRIDGE_USAGE);
  return { action: "resolve", selfAid, hostAlias: normalizeBridgeHostAlias(hostAlias) };
}

const normalizeText = (text: string) => text.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase();

function mentionsHost(value: unknown, hostAlias: string): boolean {
  if (typeof value !== "string") return false;
  // 数字称呼允许 bridge246 这样的标准名称，但不能把 2460 或 1246 当成 246。
  const boundary = /^\d+$/.test(hostAlias) ? /\d/ : /[a-z0-9_-]/i;
  const text = normalizeText(value), startWord = boundary.test(hostAlias[0]);
  const endWord = boundary.test(hostAlias.at(-1)!);
  let offset = 0;
  while (true) {
    const index = text.indexOf(hostAlias, offset);
    if (index < 0) return false;
    const before = index > 0 ? text[index - 1] : "";
    const after = text[index + hostAlias.length] ?? "";
    if ((!startWord || !boundary.test(before)) && (!endWord || !boundary.test(after))) return true;
    offset = index + 1;
  }
}

function describesDesktopBridge(description: unknown): description is string {
  if (typeof description !== "string") return false;
  const text = normalizeText(description);
  return /(桌面.{0,16}(?:桥接|中继|转接)|(?:桥接|中继|转接).{0,16}桌面|desktop.{0,16}bridge|bridge.{0,16}desktop)/i.test(text);
}

export function usableBridgeContact(entry: Record<string, any>, ownerAid: string, blocked: Set<unknown>): boolean {
  return entry.owner_aid === ownerAid && String(entry.type).trim().toLowerCase() === "agent"
    && String(entry.ownership_status).trim().toLowerCase() === "owned" && !blocked.has(entry.aid);
}

export function resolveBridgeDirectory(directory: Record<string, any>, ownerAid: string, host: string): Record<string, any> {
  const hostAlias = normalizeBridgeHostAlias(host), blocked = new Set(directory.blocked_aids.map((item: Record<string, unknown>) => item.target_id));
  const inScope = directory.entries.filter((entry: Record<string, any>) => usableBridgeContact(entry, ownerAid, blocked));
  const hostMatches = inScope.filter((entry: Record<string, any>) => mentionsHost(entry.name, hostAlias) || mentionsHost(entry.remark, hostAlias));
  const candidates = hostMatches.filter((entry: Record<string, any>) => describesDesktopBridge(entry.description));
  if (!candidates.length) throw new BridgeDirectoryError(hostMatches.length ? "BRIDGE_PURPOSE_MISMATCH" : "BRIDGE_NOT_REGISTERED", hostMatches.length ? "Owner 联系人描述未说明桌面桥接用途" : "Owner 内部联系人名称或备注中没有匹配的桌面 Bridge");
  if (candidates.length !== 1) throw new BridgeDirectoryError("BRIDGE_AMBIGUOUS", "Owner 内部联系人中有多个 Bridge 描述匹配该主机", { candidates: candidates.map((entry: Record<string, unknown>) => ({ aid: entry.aid, name: entry.name, description: entry.description })) });
  return candidates[0];
}

/** Owner 备注可单独提供称呼；使用公开名称定位时必须与最新签名名称一致。 */
export function verifyBridgeHost(entry: Record<string, any>, host: string, signedName: string | undefined): void {
  const alias = normalizeBridgeHostAlias(host);
  if (!mentionsHost(entry.remark, alias) && (entry.name !== signedName || !mentionsHost(signedName, alias))) {
    throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Owner 联系人名称与 Bridge 最新签名名称不一致，请先刷新名录");
  }
}

export function verifyBridgeCandidate(aid: string, ownerAid: string, verified: Awaited<ReturnType<typeof readAunOwnership>>): { verified: true; purpose: "signed-description"; ownership: "consensus"; name?: string; description: string } {
  if (verified.ownership.status !== "consensus" || verified.ownership.owner_aid !== ownerAid) throw new BridgeDirectoryError("BRIDGE_OWNERSHIP_UNCONFIRMED", "Bridge 当前归属未确认或已不属于该 Owner");
  const front = verified.agentMd.content!.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!front) throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Bridge 已验签名片缺少描述");
  const parsed = parseDocument(front[1], { uniqueKeys: true });
  let metadata: Record<string, unknown> | undefined;
  try { metadata = parsed.toJS({ maxAliasCount: 0 }); }
  catch { /* 下方统一报告签名描述不匹配。 */ }
  if (parsed.errors.length || !metadata || metadata.aid !== aid || typeof metadata.description !== "string" || !describesDesktopBridge(metadata.description)) {
    throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Bridge 已验签名片未说明桌面桥接用途");
  }
  return { verified: true, purpose: "signed-description", ownership: "consensus", ...(typeof metadata.name === "string" ? { name: metadata.name } : {}), description: metadata.description };
}

export function bridgeResolutionData(directory: Record<string, any>, aid: string, ownerAid: string, hostAlias: string) {
  return { aid, ownerAid, hostAlias, source: { ownerAid, path: OWNER_CONTACTS_PATH, sourceRevision: directory.source_revision, contentDigest: directory.content_digest }, verification: { signature: "verified", ownership: "consensus", purpose: "signed-description" } };
}

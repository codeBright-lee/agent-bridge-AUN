import { AID_PATTERN } from "../../aid-pattern";
import { parseDocument } from "yaml";
import { BridgeDirectoryError, normalizeBridgeHostAlias, normalizeBridgeHostAliases, OWNER_CONTACTS_PATH } from "./owner-directory";
import type { readAunOwnership } from "./ownership";

export const AUN_BRIDGE_USAGE = "mab aun bridge register <BridgeAID> --alias <主机别名> [--alias <其他别名>] --self <已连接OwnerAID> [--json]\n      mab aun bridge unregister <BridgeAID> --self <已连接OwnerAID> [--json]\n      mab aun bridge resolve --host <主机别名> --self <本工程已连接AID> [--json]";

export interface BridgeCommand {
  action: "register" | "unregister" | "resolve";
  selfAid: string;
  aid?: string;
  hostAlias?: string;
  aliases?: string[];
}

export function parseBridgeCommand(args: string[]): BridgeCommand {
  const action = args[0];
  if (!["register", "unregister", "resolve"].includes(action)) throw new BridgeDirectoryError("INVALID_REQUEST", AUN_BRIDGE_USAGE);
  const flags = new Map<string, string>(), aliases: string[] = [], positional: string[] = [];
  let json = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      if (json || flags.has("--format")) throw new BridgeDirectoryError("INVALID_REQUEST", "Bridge JSON 输出格式不能重复指定");
      json = true; continue;
    }
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    if (!["--self", "--host", "--alias", "--format"].includes(arg) || arg !== "--alias" && flags.has(arg) || arg === "--format" && json || !args[i + 1] || args[i + 1].startsWith("--")) throw new BridgeDirectoryError("INVALID_REQUEST", `Bridge 参数无效：${arg}`);
    const value = args[++i];
    if (arg === "--alias") aliases.push(value);
    else flags.set(arg, value);
  }
  if (flags.has("--format") && flags.get("--format") !== "json") throw new BridgeDirectoryError("INVALID_REQUEST", "Bridge 仅支持 json 输出格式");
  const selfAid = flags.get("--self") ?? "";
  if (!AID_PATTERN.test(selfAid)) throw new BridgeDirectoryError("INVALID_REQUEST", "Bridge 命令需要 --self 指定本工程已连接的身份");
  if (action === "resolve") {
    if (positional.length || aliases.length || !flags.has("--host")) throw new BridgeDirectoryError("INVALID_REQUEST", AUN_BRIDGE_USAGE);
    return { action, selfAid, hostAlias: normalizeBridgeHostAlias(flags.get("--host")) };
  }
  if (positional.length !== 1 || !AID_PATTERN.test(positional[0]) || positional[0] === selfAid || flags.has("--host") || action === "unregister" && aliases.length) throw new BridgeDirectoryError("INVALID_REQUEST", AUN_BRIDGE_USAGE);
  return { action: action as "register" | "unregister", selfAid, aid: positional[0], ...(action === "register" ? { aliases: normalizeBridgeHostAliases(aliases) } : {}) };
}

function usable(entry: Record<string, any>, ownerAid: string, blocked: Set<unknown>): boolean {
  return entry.owner_aid === ownerAid && entry.allow_pa_use === true && !blocked.has(entry.aid);
}

export function resolveBridgeDirectory(directory: Record<string, any>, ownerAid: string, host: string): Record<string, any> {
  const hostAlias = normalizeBridgeHostAlias(host), blocked = new Set(directory.blocked_aids.map((item: Record<string, unknown>) => item.target_id));
  const aliases = (entry: Record<string, any>) => Array.isArray(entry.bridge_route?.host_aliases) && entry.bridge_route.host_aliases.some((alias: string) => normalizeBridgeHostAlias(alias) === hostAlias);
  const matching = directory.entries.filter((entry: Record<string, any>) => usable(entry, ownerAid, blocked) && aliases(entry));
  const candidates = matching.filter((entry: Record<string, any>) => entry.exttype === "desktop-bridge");
  if (!candidates.length) throw new BridgeDirectoryError(matching.length ? "BRIDGE_PURPOSE_MISMATCH" : "BRIDGE_NOT_REGISTERED", matching.length ? "该别名的名录条目未同步 desktop-bridge 用途" : "没有匹配的有效 Bridge 路由，请由 Owner 登记完整主机别名");
  if (candidates.length !== 1) throw new BridgeDirectoryError("BRIDGE_AMBIGUOUS", "同一主机别名存在多个有效 Bridge，请由 Owner 修正路由", { candidates: candidates.map((entry: Record<string, unknown>) => ({ aid: entry.aid, bridge_route: entry.bridge_route })) });
  return candidates[0];
}

export function verifyBridgeCandidate(aid: string, ownerAid: string, verified: Awaited<ReturnType<typeof readAunOwnership>>): { verified: true; purpose: "desktop-bridge"; ownership: "consensus" } {
  if (verified.ownership.status !== "consensus" || verified.ownership.owner_aid !== ownerAid) throw new BridgeDirectoryError("BRIDGE_OWNERSHIP_UNCONFIRMED", "Bridge 当前归属未确认或已不属于该 Owner");
  const front = verified.agentMd.content!.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!front) throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "Bridge 已验签名片缺少用途资料");
  const parsed = parseDocument(front[1], { uniqueKeys: true });
  const metadata = parsed.toJS({ maxAliasCount: 0 });
  if (parsed.errors.length || !metadata || metadata.aid !== aid || metadata.exttype !== "desktop-bridge") throw new BridgeDirectoryError("BRIDGE_PURPOSE_MISMATCH", "目标已验签名片未声明 desktop-bridge 用途");
  return { verified: true, purpose: "desktop-bridge", ownership: "consensus" };
}

export function bridgeResolutionData(directory: Record<string, any>, aid: string, ownerAid: string, hostAlias: string) {
  return { aid, ownerAid, hostAlias, source: { ownerAid, path: OWNER_CONTACTS_PATH, sourceRevision: directory.source_revision, contentDigest: directory.content_digest }, verification: { signature: "verified", ownership: "consensus", purpose: "desktop-bridge" } };
}

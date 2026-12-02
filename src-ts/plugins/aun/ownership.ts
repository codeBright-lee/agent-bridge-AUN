import { parseDocument } from "yaml";
import { AunFsError } from "./fs";

export interface AunOwnershipSnapshot {
  status: string;
  sub_aid: string;
  owner_aid: string | null;
  checked_at?: number;
  cached?: boolean;
  relation_version?: number;
  lock?: string;
  agent_md_etag?: string;
  code?: string;
  reason?: string;
}

export interface AunOwnershipTask {
  status: string;
  operation_id?: string;
  code?: string;
  reason?: string;
}

export interface AunOwnershipClient {
  checkOwnershipConsensus?(aid?: string, force?: boolean): Promise<AunOwnershipSnapshot>;
  bindOwneraid?(ownerAid: string): Promise<AunOwnershipTask>;
  acceptOwnershipRequest?(operationId: string): Promise<AunOwnershipTask>;
  bindLocalSubaid?(subClient: AunOwnershipClient): Promise<AunOwnershipTask>;
}

export interface AunOwnershipStore {
  resolve?(aid: string, options?: { timeout?: number; forceRefresh?: boolean; ownershipTtlMs?: number; ownership?: { checkOwnershipConsensus(aid?: string, force?: boolean): Promise<AunOwnershipSnapshot> } }): Promise<{
    ok: boolean;
    data?: { agent_md?: { aid?: string; content?: string; etag?: string; signature?: Record<string, unknown>; verification?: { status?: string } }; ownership?: AunOwnershipSnapshot };
    error?: { code?: string; message?: string };
  }>;
}

export async function readAunOwnership(store: AunOwnershipStore, client: AunOwnershipClient, aid: string) {
  if (!store.resolve || !client.checkOwnershipConsensus) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 AUN SDK 不支持新协议归属核验，请升级 AUN 插件");
  const result = await store.resolve(aid, {
    timeout: 10_000, forceRefresh: true, ownershipTtlMs: 0,
    ownership: { checkOwnershipConsensus: target => client.checkOwnershipConsensus!(target ?? aid, true) },
  });
  if (!result.ok && ["NETWORK_ERROR", "TIMEOUT", "unavailable"].includes(result.error?.code ?? "")) {
    throw new AunFsError("OWNERSHIP_UNAVAILABLE", `归属核验暂不可用：${result.error!.code}：${result.error?.message ?? "请稍后重试"}`, result.error!.code);
  }
  const card = result.ok ? result.data?.agent_md : undefined;
  if (card?.aid !== aid || card.verification?.status !== "verified" || typeof card.content !== "string" || Buffer.byteLength(card.content) > 8192) {
    throw new AunFsError("OWNERSHIP_UNVERIFIED", `归属核验失败：${result.error?.code ?? "agent.md 未通过签名验证"}${result.error?.message ? `：${result.error.message}` : ""}`);
  }
  const front = card.content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!front) throw new AunFsError("OWNERSHIP_UNVERIFIED", "归属核验失败：agent.md 缺少身份声明");
  const parsed = parseDocument(front[1], { uniqueKeys: true });
  if (parsed.errors.length) throw new AunFsError("OWNERSHIP_UNVERIFIED", "归属核验失败：agent.md 身份声明格式无效");
  let meta: { aid?: unknown; type?: unknown; owner?: unknown; ownership?: { statement?: { owner_aid?: unknown; sub_aid?: unknown } } };
  try { meta = parsed.toJS({ maxAliasCount: 0 }); }
  catch { throw new AunFsError("OWNERSHIP_UNVERIFIED", "归属核验失败：agent.md 身份声明包含不支持的引用"); }
  if (!meta || meta.aid !== aid || typeof meta.type !== "string") throw new AunFsError("OWNERSHIP_UNVERIFIED", "归属核验失败：agent.md 身份不匹配");
  const declared = meta.ownership?.statement?.owner_aid ?? meta.owner;
  if (declared !== undefined && (typeof declared !== "string" || !/^[a-z0-9_][a-z0-9_-]*(?:\.[a-z0-9_][a-z0-9_-]*)+$/.test(declared)
    || meta.owner !== declared || meta.ownership?.statement?.sub_aid !== aid)) throw new AunFsError("OWNERSHIP_UNVERIFIED", "归属核验失败：Owner 声明不一致");
  const ownership = result.data?.ownership;
  if (!ownership || ownership.sub_aid !== aid || ownership.cached !== false || !["consensus", "single_sided", "unbound", "not_applicable", "released"].includes(ownership.status)) {
    throw new AunFsError("OWNERSHIP_UNAVAILABLE", `归属核验未完成：${ownership?.code ?? ownership?.status ?? "未返回新鲜快照"}${ownership?.reason ? `：${ownership.reason}` : ""}`, ownership?.status === "unavailable" ? "unavailable" : undefined);
  }
  if (ownership.status === "consensus" && (!declared || ownership.owner_aid !== declared)) throw new AunFsError("OWNERSHIP_UNVERIFIED", "归属核验失败：Owner 共识与签名声明不一致");
  return { type: meta.type, declaredOwner: typeof declared === "string" ? declared : undefined, ownership, agentMd: card };
}

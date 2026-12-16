import { parseDocument } from "yaml";
import { createHash } from "node:crypto";
import { AunFsError } from "./fs";
import { readRemoteAgentMd, RemoteAgentMdError, type RemoteAgentMdResult, type RemoteAgentMdStore } from "./agentmd-remote";

export interface AunOwnershipSnapshot {
  status: string;
  sub_aid: string;
  owner_aid: string | null;
  checked_at?: number;
  cached?: boolean;
  relation_version?: number;
  lock?: string;
  agent_md_etag?: string;
  agent_md_sha256?: string;
  valid_until?: number;
  archive_revision?: number;
  owner_md_etag?: string;
  owner_md_sha256?: string;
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
  transferSubaid?(subAid: string, newOwnerAid: string): Promise<AunOwnershipTask>;
  acceptOwnershipRequest?(operationId: string): Promise<AunOwnershipTask>;
  bindLocalSubaid?(subClient: AunOwnershipClient): Promise<AunOwnershipTask>;
}

export interface AunOwnershipStore extends RemoteAgentMdStore {
  resolve?(aid: string, options?: { timeout?: number; forceRefresh?: boolean; skipAgentMd?: boolean; ownershipTtlMs?: number; ownership?: { checkOwnershipConsensus(aid?: string, force?: boolean): Promise<AunOwnershipSnapshot> } }): Promise<{
    ok: boolean;
    data?: { agent_md?: { aid?: string; content?: string; etag?: string; signature?: Record<string, unknown>; verification?: { status?: string } }; ownership?: AunOwnershipSnapshot };
    error?: { code?: string; message?: string };
  }>;
}

const signedCards = new WeakMap<AunOwnershipStore, Map<string, RemoteAgentMdResult>>();

/** 复用协议档案前核对有效期、关系版本及名片原件，不能只接受 cached 标记。 */
export function validAunOwnershipArchive(ownership: AunOwnershipSnapshot | undefined, content: string, etag?: string): boolean {
  return ownership?.cached === true && ownership.status === "consensus" && ownership.lock === "locked"
    && typeof ownership.valid_until === "number" && Number.isSafeInteger(ownership.valid_until) && ownership.valid_until > Date.now() / 1000
    && typeof ownership.archive_revision === "number" && Number.isSafeInteger(ownership.archive_revision) && ownership.archive_revision > 0
    && typeof ownership.relation_version === "number" && Number.isSafeInteger(ownership.relation_version) && ownership.relation_version > 0
    && typeof ownership.owner_md_etag === "string" && ownership.owner_md_etag.trim().length > 0
    && typeof ownership.owner_md_sha256 === "string" && /^[a-f0-9]{64}$/.test(ownership.owner_md_sha256)
    && ownership.agent_md_etag === etag && ownership.agent_md_sha256 === createHash("sha256").update(content).digest("hex");
}

export async function readAunOwnership(store: AunOwnershipStore, client: AunOwnershipClient, aid: string) {
  if (!store.resolve || !client.checkOwnershipConsensus) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 AUN SDK 不支持新协议归属核验，请升级 AUN 插件");
  const options = {
    timeout: 10_000, skipAgentMd: true, ownershipTtlMs: 0,
    ownership: { checkOwnershipConsensus: target => client.checkOwnershipConsensus!(target ?? aid, true) },
  } satisfies NonNullable<Parameters<NonNullable<AunOwnershipStore["resolve"]>>[1]>;
  let result = await store.resolve(aid, options);
  const matches = (card: RemoteAgentMdResult | undefined) => card && card.etag === result.data?.ownership?.agent_md_etag
    && card.sha256 === result.data?.ownership?.agent_md_sha256;
  let card = result.ok ? result.data?.agent_md : undefined;
  if (result.ok && (!card || card.verification?.status === "unverified")) {
    const cached = signedCards.get(store)?.get(aid);
    if (matches(cached)) card = cached;
    else {
      if (!store.downloadAgentMd) throw new AunFsError("OWNERSHIP_UNSUPPORTED", "当前 AUN SDK 不支持独立验签名片读取，请升级 AUN 插件");
      let downloaded: RemoteAgentMdResult;
      try { downloaded = await readRemoteAgentMd(store, aid, { timeoutMs: 10_000 }); }
      catch (error) {
        if (error instanceof RemoteAgentMdError) throw new AunFsError(["NETWORK_ERROR", "TIMEOUT", "unavailable"].includes(error.code) ? "OWNERSHIP_UNAVAILABLE" : "OWNERSHIP_UNVERIFIED", `归属核验失败：${error.code}：${error.message}`, error.code);
        throw error;
      }
      // 下载期间归属可能变化，必须重新核对原件；证书仍由 SDK 优先读取本地缓存。
      result = await store.resolve(aid, options);
      const human = result.data?.ownership?.status === "not_applicable" && downloaded.frontmatter.type === "human";
      if (result.ok && !matches(downloaded) && !human) throw new AunFsError("OWNERSHIP_UNAVAILABLE", "归属核验未完成：签名名片与当前归属原件不一致", "unavailable");
      card = downloaded;
      if (result.ok && !human) {
        let cards = signedCards.get(store);
        if (!cards) signedCards.set(store, cards = new Map());
        cards.set(aid, downloaded);
      }
    }
  }
  if (!result.ok && ["NETWORK_ERROR", "TIMEOUT", "unavailable"].includes(result.error?.code ?? "")) {
    throw new AunFsError("OWNERSHIP_UNAVAILABLE", `归属核验暂不可用：${result.error!.code}：${result.error?.message ?? "请稍后重试"}`, result.error!.code);
  }
  if (!result.ok) card = undefined;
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
  // 新版 SDK 按协议有效期复用已验证档案，不能仅因 cached=true 拒绝有效共识。
  const validArchive = validAunOwnershipArchive(ownership, card.content, card.etag);
  if (!ownership || ownership.sub_aid !== aid || !(ownership.cached === false || validArchive) || !["consensus", "single_sided", "unbound", "not_applicable", "released"].includes(ownership.status)) {
    throw new AunFsError("OWNERSHIP_UNAVAILABLE", `归属核验未完成：${ownership?.code ?? ownership?.status ?? "未返回新鲜快照"}${ownership?.reason ? `：${ownership.reason}` : ""}`, ownership?.status === "unavailable" ? "unavailable" : undefined);
  }
  if (ownership.status === "consensus" && (!declared || ownership.owner_aid !== declared)) throw new AunFsError("OWNERSHIP_UNVERIFIED", "归属核验失败：Owner 共识与签名声明不一致");
  return { type: meta.type, declaredOwner: typeof declared === "string" ? declared : undefined, ownership, agentMd: card };
}

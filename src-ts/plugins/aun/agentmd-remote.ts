import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import { AID_PATTERN } from "../../aid-pattern";

const MAX_AGENT_MD_BYTES = 8 * 1024;

type Json = Record<string, unknown>;

/** 远端公开名片读取所需的最小 AIDStore 接口；不要求目标身份存在本地密钥库。 */
export interface RemoteAgentMdStore {
  downloadAgentMd?: (aid: string, timeoutMs?: number) => Promise<unknown>;
  resolve?: (aid: string, options?: { forceRefresh?: boolean; timeout?: number; skipAgentMd?: boolean }) => Promise<unknown>;
}

export interface RemoteAgentMdResult {
  aid: string;
  content: string;
  frontmatter: Json;
  verification: Json;
  source: "remote";
  sha256: string;
  etag?: string;
  lastModified?: string;
  status?: number;
}

export class RemoteAgentMdError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RemoteAgentMdError";
  }
}

function record(value: unknown): value is Json {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function resultData(value: unknown): Json {
  if (!record(value)) throw new RemoteAgentMdError("INVALID_RESPONSE", "远端名片响应不是对象");
  if (value.ok === false) {
    const error = record(value.error) ? value.error : undefined;
    const code = typeof error?.code === "string" ? error.code : "REMOTE_READ_FAILED";
    const message = typeof error?.message === "string" ? error.message : "远端名片读取失败";
    throw new RemoteAgentMdError(code, message);
  }
  const data = record(value.data) ? value.data : value;
  return data;
}

function frontmatter(content: string, aid: string): Json {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new RemoteAgentMdError("AGENTMD_INVALID", "远端名片缺少 YAML 头部");
  const document = parseDocument(match[1], { uniqueKeys: true });
  if (document.errors.length) throw new RemoteAgentMdError("AGENTMD_INVALID", "远端名片头部格式无效");
  let parsed: unknown;
  try { parsed = document.toJS({ maxAliasCount: 0 }); }
  catch { throw new RemoteAgentMdError("AGENTMD_INVALID", "远端名片头部包含不支持的引用"); }
  if (!record(parsed) || parsed.aid !== aid || typeof parsed.type !== "string") throw new RemoteAgentMdError("AGENTMD_INVALID", "远端名片身份声明不匹配");
  return parsed;
}

function verified(data: Json): Json {
  const value = record(data.verification) ? data.verification : undefined;
  if (typeof value?.status !== "string" || value.status !== "verified") throw new RemoteAgentMdError("AGENTMD_UNVERIFIED", "远端名片未通过签名验证");
  return value;
}

function asOptionalString(data: Json, key: string): string | undefined {
  return typeof data[key] === "string" && data[key] ? data[key] as string : undefined;
}

/** 下载并验签任意合法远端 AID 的公开名片，不加载或创建目标本地身份。 */
export async function readRemoteAgentMd(store: RemoteAgentMdStore, aid: string, options: { timeoutMs?: number } = {}): Promise<RemoteAgentMdResult> {
  if (!AID_PATTERN.test(aid)) throw new RemoteAgentMdError("INVALID_AID", "目标 AID 格式无效");
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new RemoteAgentMdError("INVALID_REQUEST", "名片读取超时参数无效");
  let raw: unknown;
  if (store.downloadAgentMd) raw = await store.downloadAgentMd(aid, timeoutMs);
  else if (store.resolve) raw = await store.resolve(aid, { forceRefresh: true, timeout: timeoutMs, skipAgentMd: false });
  else throw new RemoteAgentMdError("NOT_SUPPORTED", "当前 AUN SDK 不支持远端名片读取");
  const data = resultData(raw);
  // resolve 的外层 aid 是 SDK 的证书对象，目标身份以验签名片中的 aid 校验。
  if (typeof data.aid === "string" && data.aid !== aid) throw new RemoteAgentMdError("INVALID_RESPONSE", "远端名片 AID 与请求目标不一致");
  const card = record(data.agent_md) ? data.agent_md : data;
  if (card.aid !== aid || typeof card.content !== "string") throw new RemoteAgentMdError("INVALID_RESPONSE", "远端名片响应缺少正文或身份");
  if (Buffer.byteLength(card.content, "utf8") > MAX_AGENT_MD_BYTES) throw new RemoteAgentMdError("OUTPUT_LIMIT", "远端名片超过大小上限");
  const verification = verified(card);
  const parsed = frontmatter(card.content, aid);
  return {
    aid,
    content: card.content,
    frontmatter: parsed,
    verification,
    source: "remote",
    sha256: createHash("sha256").update(card.content, "utf8").digest("hex"),
    ...(asOptionalString(card, "etag") ? { etag: asOptionalString(card, "etag") } : {}),
    ...(asOptionalString(card, "last_modified") ? { lastModified: asOptionalString(card, "last_modified") } : {}),
    ...(typeof card.status === "number" ? { status: card.status } : {}),
  };
}

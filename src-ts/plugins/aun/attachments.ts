import { createHash, randomUUID } from "node:crypto";
import { MIMEType } from "node:util";
import { mkdir, open, rm } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { attachmentFilename, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";
import type { AgentAttachment } from "../../agent";
import { AgentOperationError } from "../../agent";
import { AID_PATTERN } from "../../aid-pattern";

export interface AunAttachmentReference {
  ownerAid: string;
  bucket: string;
  objectKey: string;
  token?: string;
  filename: string;
  contentType?: string;
  sizeBytes?: number;
  sha256?: string;
}

export interface AunStorage {
  stat(path: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  readBytes(path: string, options?: Record<string, unknown>): Promise<Uint8Array>;
  writeBytes(path: string, data: Uint8Array, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  lowlevel: { createShareLink(options: Record<string, unknown>): Promise<Record<string, unknown>>; getByShare?(options: { shareId: string }): Promise<Record<string, unknown>>; createDownloadTicket?(options: Record<string, unknown>): Promise<Record<string, unknown>> };
}
type StorageClient = { storage: Pick<AunStorage, "stat" | "readBytes"> & { lowlevel?: Pick<AunStorage["lowlevel"], "getByShare" | "createDownloadTicket"> } };
const aidPattern = AID_PATTERN;
const mimePattern = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);

function digest(data: Uint8Array): string { return createHash("sha256").update(data).digest("hex"); }
function validKey(key: string): boolean { return /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(key) && !key.split("/").some((part) => part === "." || part === ".."); }
function validHash(value: string): boolean { return /^[a-f0-9]{64}$/i.test(value); }

function normalizedMime(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) throw new Error("AUN 附件 MIME 类型无效");
  if (!value.trim()) return;
  try {
    const type = new MIMEType(value).essence;
    if (mimePattern.test(type)) return type;
  } catch { /* 统一报告无效类型。 */ }
  throw new Error("AUN 附件 MIME 类型无效");
}

function validateReference(ref: AunAttachmentReference): void {
  if (!aidPattern.test(ref.ownerAid) || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(ref.bucket) || !validKey(ref.objectKey)) throw new Error("AUN 附件引用路径无效");
  attachmentFilename(ref.filename);
  if (ref.contentType !== undefined && !mimePattern.test(ref.contentType)) throw new Error("AUN 附件 MIME 类型无效");
  if (ref.sizeBytes !== undefined && (!Number.isSafeInteger(ref.sizeBytes) || ref.sizeBytes < 1 || ref.sizeBytes > MAX_ATTACHMENT_BYTES)) throw new Error("AUN 附件大小无效，单个附件不能超过 32 MiB");
  if (ref.sha256 !== undefined && !validHash(ref.sha256)) throw new Error("AUN 附件哈希无效");
  if (ref.token !== undefined && !/^[A-Za-z0-9._~-]{1,4096}$/.test(ref.token)) throw new Error("AUN 附件分享令牌无效");
}

function pathToken(value: string, ownerAid: string, objectKey: string): string | undefined {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash || url.hostname !== ownerAid || url.pathname !== `/${objectKey}`) throw new Error("AUN 附件链接与对象引用不一致");
  const tokens = url.searchParams.getAll("t");
  if (tokens.length > 1 || tokens.length === 1 && !tokens[0]) throw new Error("AUN 附件分享令牌无效");
  return tokens[0];
}

export function parseAunAttachment(value: unknown): AunAttachmentReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AUN 附件引用无效");
  const item = value as Record<string, unknown>;
  const ownerAid = typeof item.owner_aid === "string" ? item.owner_aid : "";
  const objectKey = typeof item.object_key === "string" ? item.object_key : "";
  const bucket = item.bucket === undefined ? "default" : typeof item.bucket === "string" ? item.bucket : "";
  const filename = attachmentFilename(typeof item.filename === "string" ? item.filename : objectKey);
  const ref: AunAttachmentReference = { ownerAid, bucket, objectKey, filename };
  const contentType = normalizedMime(item.content_type);
  if (contentType) ref.contentType = contentType;
  if (item.size_bytes !== undefined) { if (typeof item.size_bytes !== "number") throw new Error("AUN 附件大小无效"); ref.sizeBytes = item.size_bytes; }
  if (item.sha256 !== undefined) { if (typeof item.sha256 !== "string") throw new Error("AUN 附件哈希无效"); ref.sha256 = item.sha256.toLowerCase(); }
  validateReference(ref);
  if (item.url !== undefined) {
    if (typeof item.url !== "string") throw new Error("AUN 附件链接无效");
    const token = pathToken(item.url, ownerAid, objectKey);
    if (token) ref.token = token;
  }
  validateReference(ref);
  return ref;
}

function metadataValue(meta: Record<string, unknown>, field: string, alias?: string): unknown { return meta[field] ?? (alias ? meta[alias] : undefined); }

function checkedMetadata(meta: Record<string, unknown>, ref: AunAttachmentReference): { size: number; contentType: string; sha256?: string } {
  const size = metadataValue(meta, "size", "size_bytes");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > MAX_ATTACHMENT_BYTES) throw new Error("AUN 附件元数据大小无效");
  if (ref.sizeBytes !== undefined && ref.sizeBytes !== size) throw new Error("AUN 附件大小校验失败");
  if (meta.type && meta.type !== "file") throw new Error("AUN 附件对象不是文件");
  if ([meta.owner, meta.owner_aid].some((owner) => owner && owner !== ref.ownerAid) || meta.bucket && meta.bucket !== ref.bucket
    || [meta.path, meta.object_key].some((path) => path && path !== `/${ref.objectKey}` && path !== ref.objectKey)) throw new Error("AUN 附件元数据引用不一致");
  const rawType = normalizedMime(metadataValue(meta, "contentType", "content_type"));
  const contentType = rawType ?? ref.contentType ?? "application/octet-stream";
  if (ref.contentType && rawType && ref.contentType.toLowerCase() !== contentType) throw new Error("AUN 附件 MIME 类型校验失败");
  const sha256 = typeof meta.sha256 === "string" && meta.sha256 ? meta.sha256.toLowerCase() : undefined;
  if (sha256 && !validHash(sha256)) throw new Error("AUN 附件元数据哈希无效");
  if (sha256 && ref.sha256 && sha256 !== ref.sha256.toLowerCase()) throw new Error("AUN 附件哈希校验失败");
  return { size, contentType, ...(sha256 ? { sha256 } : {}) };
}

export async function downloadAunAttachments(client: StorageClient, refs: readonly AunAttachmentReference[]): Promise<AgentAttachment[]> {
  if (refs.length > MAX_ATTACHMENTS) throw new Error("单条消息最多包含 8 个附件");
  const entries = [];
  let total = 0;
  for (const ref of refs) {
    validateReference(ref);
    const options = { owner: ref.ownerAid, bucket: ref.bucket, ...(ref.token ? { token: ref.token } : {}) };
    let inlineContent: string | undefined;
    let downloadUrl: string | undefined;
    let rawMetadata: Record<string, unknown>;
    if (ref.token) {
      if (!client.storage.lowlevel?.getByShare) throw new Error("AUN SDK 不支持受限分享附件");
      rawMetadata = await client.storage.lowlevel.getByShare({ shareId: ref.token });
      if (!rawMetadata.object_key && !rawMetadata.path) throw new Error("AUN 分享附件缺少对象引用");
      if (typeof rawMetadata.content === "string") inlineContent = rawMetadata.content;
      else if (typeof rawMetadata.download_url === "string") downloadUrl = rawMetadata.download_url;
      else throw new Error("AUN 分享附件缺少内容或下载票据");
    } else rawMetadata = await client.storage.stat(`/${ref.objectKey}`, options);
    const metadata = checkedMetadata(rawMetadata, ref);
    total += metadata.size;
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("单条消息附件总大小不能超过 64 MiB");
    entries.push({ ref, options, inlineContent, downloadUrl, ...metadata });
  }
  const result: AgentAttachment[] = [];
  for (const { ref, options, inlineContent, downloadUrl, size, contentType, sha256 } of entries) {
    if (inlineContent !== undefined && (inlineContent.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(inlineContent))) throw new Error("AUN 分享附件 Base64 无效");
    let data: Uint8Array;
    if (inlineContent !== undefined) data = new Uint8Array(Buffer.from(inlineContent, "base64"));
    else if (downloadUrl !== undefined) data = await readDownloadTicket(downloadUrl, size);
    else {
      try { data = await client.storage.readBytes(`/${ref.objectKey}`, { ...options, limit: MAX_ATTACHMENT_BYTES + 1 }); }
      catch (error) {
        const failure = error as { code?: string | number; message?: string };
        const inlineLimit = ["EINLINE", "EINLINE_LIMIT", "ERR_INLINE_LIMIT", "INLINE_LIMIT", "-32033"].includes(String(failure.code)) || failure.code === -32602 && /inline/i.test(failure.message ?? "") || /range\s+exceeds\s+inline\s+limit/i.test(failure.message ?? "");
        if (!inlineLimit || !client.storage.lowlevel?.createDownloadTicket) throw error;
        const ticket = await client.storage.lowlevel.createDownloadTicket({ owner: ref.ownerAid, bucket: ref.bucket, objectKey: ref.objectKey });
        if (typeof ticket.download_url !== "string") throw new Error("AUN 附件缺少下载票据");
        if (ticket.sha256 && ticket.sha256 !== sha256 && ticket.sha256 !== ref.sha256) throw new Error("AUN 附件下载票据哈希不一致");
        data = await readDownloadTicket(ticket.download_url, size);
      }
    }
    if (!(data instanceof Uint8Array) || data.byteLength !== size) throw new Error("AUN 附件大小校验失败");
    const actualHash = digest(data);
    if (ref.sha256 && actualHash !== ref.sha256.toLowerCase() || sha256 && actualHash !== sha256) throw new Error("AUN 附件哈希校验失败");
    result.push({ kind: imageTypes.has(contentType) ? "image" : "file", data, filename: attachmentFilename(ref.filename), contentType });
  }
  validateAttachments(result);
  return result;
}

export class AunDownloadUrlError extends Error {
  readonly diagnostic: { protocol: string; hostname: string; port: string; reason: string };

  constructor(url: URL, reason: string) {
    super("AUN 下载地址无效");
    this.name = "AunDownloadUrlError";
    this.diagnostic = { protocol: url.protocol, hostname: url.hostname, port: url.port, reason };
  }
}

function checkedDownloadUrl(url: URL): URL {
  const storagePort = url.port === "9470" && /^storage\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname);
  const reason = url.protocol !== "https:" ? "协议" : url.username || url.password ? "凭据" : url.port && !storagePort ? "端口" : url.hash ? "片段" : !url.hostname.includes(".") ? "主机名" : /^(?:localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname) ? "本机地址" : url.hostname.includes(":") ? "主机名" : undefined;
  if (reason) throw new AunDownloadUrlError(url, reason);
  return url;
}

async function readDownloadTicket(value: string, expectedSize: number): Promise<Uint8Array> {
  let url = checkedDownloadUrl(new URL(value));
  const signal = AbortSignal.timeout(60_000);
  let response: Response;
  // 票据和每跳地址都需校验；共用超时，不携带 AID 凭据或向跳转地址补充查询参数。
  for (let redirects = 0; ; redirects++) {
    response = await fetch(url.href, { redirect: "manual", signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("AUN 附件下载重定向缺少地址");
    if (redirects >= 3) throw new Error("AUN 附件下载重定向次数过多");
    url = checkedDownloadUrl(new URL(location, url));
  }
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`AUN 附件下载失败：HTTP ${response.status}`); }
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== expectedSize) { await response.body.cancel(); throw new Error("AUN 附件大小校验失败"); }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > expectedSize) throw new Error("AUN 附件大小校验失败");
      chunks.push(item.value);
    }
  } finally { await reader.cancel(); }
  if (size !== expectedSize) throw new Error("AUN 附件大小校验失败");
  return new Uint8Array(Buffer.concat(chunks));
}

export async function downloadAunAttachment(client: StorageClient, ref: AunAttachmentReference): Promise<AgentAttachment> { return (await downloadAunAttachments(client, [ref]))[0]; }

/** 图片只通过正文中的本机路径交给模型，避免后端再次展开为内联图片。 */
export async function prepareAunModelInput(text: string, items: readonly AgentAttachment[], directory: string, signal?: AbortSignal): Promise<{ text: string; attachments: AgentAttachment[] }> {
  validateAttachments(items);
  signal?.throwIfAborted();
  const isImage = (item: AgentAttachment) => item.kind === "image" || item.contentType.toLowerCase().startsWith("image/");
  const images = items.filter(isImage);
  if (!images.length) return { text, attachments: [...items] };
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const paths: string[] = [];
  try {
    for (const item of images) {
      signal?.throwIfAborted();
      const extension = extname(attachmentFilename(item.filename));
      const file = join(root, `${randomUUID()}${/^\.[a-z0-9]{1,12}$/i.test(extension) ? extension : ""}`);
      const handle = await open(file, "wx", 0o600);
      paths.push(file);
      try { await handle.writeFile(item.data, { signal }); }
      finally { await handle.close(); }
    }
    signal?.throwIfAborted();
  } catch (error) {
    await Promise.allSettled(paths.map(file => rm(file, { force: true })));
    throw error;
  }
  const references = images.map((item, index) => `图片 ${JSON.stringify(item.filename)}：${JSON.stringify(paths[index])}`);
  return {
    text: [text, "图片附件已保存为本机文件，请使用文件工具按需读取以下绝对路径：", ...references].filter(Boolean).join("\n\n"),
    attachments: items.filter(item => !isImage(item)),
  };
}

export async function uploadAunAttachments(client: { storage: Pick<AunStorage, "writeBytes"> }, ownerAid: string, peerAid: string, items: readonly AgentAttachment[]): Promise<Array<Record<string, unknown>>> {
  validateAttachments(items);
  if (!aidPattern.test(ownerAid) || !aidPattern.test(peerAid)) throw new Error("AUN 附件分享 AID 无效");
  const result: Array<Record<string, unknown>> = [];
  for (const item of items) {
    const filename = attachmentFilename(item.filename);
    const objectKey = `shared/${randomUUID()}/${filename.replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const sha256 = digest(item.data);
    const contentType = item.contentType.toLowerCase();
    // 会话媒体控件不携带 AID 凭据，沿用 ec msg 的标准可读对象上传方式。
    const ref = { ownerAid, bucket: "default", objectKey, filename, contentType, sizeBytes: item.data.byteLength, sha256 };
    const uploaded = await client.storage.writeBytes(`/${objectKey}`, item.data, { contentType, public: true, overwrite: true })
      .catch(error => { throw new AgentOperationError("AUN_FS_UPLOAD_FAILED", `上传 AUN FS 文件“${filename}”`, error); });
    checkedMetadata({ ...uploaded, size: uploaded.size ?? uploaded.size_bytes ?? item.data.byteLength }, ref);
    result.push({ owner_aid: ownerAid, object_key: objectKey, filename, content_type: contentType, size_bytes: item.data.byteLength, sha256 });
  }
  return result;
}

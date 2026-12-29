import { createHash } from "node:crypto";
import { AID_PATTERN } from "../../aid-pattern";

const MAX_TEXT_BYTES = 256 * 1024;
export const MAX_AUN_FS_CLI_CAT_BYTES = 128 * 1024;
const MAX_BINARY_BYTES = 64 * 1024;
const MAX_ITEMS = 512;
const MAX_RESULT_BYTES = 1024 * 1024 - 4096;
const DEFAULT_BUCKET = "default";
const AID = AID_PATTERN;

export type AunFsBackend = "personal" | "group";
export type AunFsAccess = "owner" | "public" | "authorized";

export interface AunFsStorage {
  list?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  stat?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  lstat?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  readBytes?(path: string, options?: Record<string, unknown>): Promise<Uint8Array>;
  mkdir?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  remove?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  rename?(source: string, destination: string, options?: Record<string, unknown>): Promise<unknown>;
  copy?(source: string, destination: string, options?: Record<string, unknown>): Promise<unknown>;
  find?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  df?(options?: Record<string, unknown>): Promise<unknown>;
  symlink?(target: string, path: string, options?: Record<string, unknown>): Promise<unknown>;
  mount?(source: { owner?: string; path: string }, path: { owner?: string; path: string }, options?: Record<string, unknown>): Promise<unknown>;
  mountVolume?(volumeId: string, path: { owner?: string; path: string }, options?: Record<string, unknown>): Promise<unknown>;
  approveMount?(path: { owner?: string; path: string }, options?: Record<string, unknown>): Promise<unknown>;
  rejectMount?(path: { owner?: string; path: string }, options?: Record<string, unknown>): Promise<unknown>;
  unmount?(path: { owner?: string; path: string }, options?: Record<string, unknown>): Promise<unknown>;
  setVisibility?(path: string, options: Record<string, unknown>): Promise<unknown>;
  setAcl?(path: string, options: Record<string, unknown>): Promise<unknown>;
  removeAcl?(path: string, options: Record<string, unknown>): Promise<unknown>;
  listAcl?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  issueToken?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  revokeToken?(path: string, options: Record<string, unknown>): Promise<unknown>;
  listTokens?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  lowlevel?: {
    call?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    getLimits?: (options?: Record<string, unknown>) => Promise<unknown>;
    createShareLink?: (options: Record<string, unknown>) => Promise<unknown>;
  };
}

export interface AunFsGroup {
  fs?: {
    ls?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    stat?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    lstat?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    find?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    mkdir?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    rm?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    cp?(source: string, destination: string, options?: Record<string, unknown>): Promise<unknown>;
    mv?(source: string, destination: string, options?: Record<string, unknown>): Promise<unknown>;
    df?(path?: string | null, options?: Record<string, unknown>): Promise<unknown>;
    setAcl?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    removeAcl?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    getAcl?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    listAcl?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    mount?(path: string, options?: Record<string, unknown>): Promise<unknown>;
    umount?(path: string, options?: Record<string, unknown>): Promise<unknown>;
  };
}

export interface AunFsClient { storage?: AunFsStorage; group?: AunFsGroup; }
export interface AunFsContext {
  aid: string;
  access: AunFsAccess;
  resolveBackend: (aid: string) => AunFsBackend | undefined | Promise<AunFsBackend | undefined>;
}
export interface AunFsRequest {
  command: string;
  path?: string;
  source?: string;
  destination?: string;
  authoritative?: boolean;
  action?: string;
  token?: string;
  recursive?: boolean;
  parents?: boolean;
  overwrite?: boolean;
  followSymlinks?: boolean;
  visibility?: string;
  allowRoles?: string[];
  granteeAid?: string;
  perms?: string;
  expiresAt?: number;
  maxUses?: number;
  sourceBucket?: string;
  readonly?: boolean;
  requireApproval?: boolean;
  mountId?: string;
  requestId?: string;
  name?: string;
  nodeType?: string;
  size?: string;
  mtime?: string;
  page?: number;
  pageSize?: number;
  target?: string;
  volumeId?: string;
  maxReads?: number;
  allowedAids?: string[];
  expireInSeconds?: number;
  /** CLI 限制为 128 KiB，内部文件读取可显式使用最多 256 KiB。 */
  maxBytes?: number;
}
export interface AunFsResult {
  command: string;
  backend: AunFsBackend;
  path?: string;
  node?: unknown;
  items?: unknown[];
  text?: string;
  binary?: { size: number; sha256: string };
  data?: unknown;
  raw?: unknown;
}

export class AunFsError extends Error {
  constructor(readonly code: string, message: string, readonly sdkCode?: string | number, readonly httpStatus?: number, readonly retryAfterMs?: number) {
    super(message);
    this.name = "AunFsError";
  }
}

interface ParsedPath { aid: string; path: string; backend: AunFsBackend; }

function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

export function parseAunFsPath(value: unknown): { aid: string; path: string } {
  if (typeof value !== "string" || !value || /[\u0000-\u001f\u007f]/.test(value)) throw new AunFsError("INVALID_PATH", "AUN FS 路径无效");
  const separator = value.indexOf(":");
  if (separator <= 0 || value.slice(separator + 1, separator + 2) !== "/") throw new AunFsError("INVALID_PATH", "AUN FS 路径必须包含 AID:/path");
  const aid = value.slice(0, separator);
  const rawPath = value.slice(separator + 1);
  if (!AID.test(aid) || rawPath.split("/").some((part) => part === "." || part === "..")) throw new AunFsError("INVALID_PATH", "AUN FS 路径无效");
  if (!rawPath.startsWith("/") || rawPath.includes("//") || rawPath.includes("\\")) throw new AunFsError("INVALID_PATH", "AUN FS 路径无效");
  return { aid, path: rawPath };
}

async function parsedPath(context: AunFsContext, value: unknown): Promise<ParsedPath> {
  const parsed = parseAunFsPath(value);
  const backend = await context.resolveBackend(parsed.aid);
  if (backend !== "personal" && backend !== "group") throw new AunFsError("UNKNOWN_BACKEND", `无法确认 AID 的 FS 后端：${parsed.aid}`);
  return { ...parsed, backend };
}

function unsupported(message: string): never { throw new AunFsError("UNSUPPORTED", message); }
function requireMethod<T extends object, K extends keyof T>(value: T | undefined, name: K): NonNullable<T[K]> {
  const method = value?.[name];
  if (typeof method !== "function") unsupported(`当前 AUN SDK 不支持 FS 操作：${String(name)}`);
  return method.bind(value) as NonNullable<T[K]>;
}
function options(parsed: ParsedPath, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return Object.fromEntries(Object.entries({ owner: parsed.aid, bucket: DEFAULT_BUCKET, ...extra }).filter(([, value]) => value !== undefined && value !== null));
}
function compact(extra: Record<string, unknown>): Record<string, unknown> { return Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined)); }
function operation(command: string): "read" | "write" {
  return ["ls", "stat", "lstat", "cat", "getfacl", "find", "df"].includes(command) ? "read" : "write";
}
function checkAccess(context: AunFsContext, command: string): void {
  if (!["owner", "public", "authorized"].includes(context.access)) throw new AunFsError("ACCESS_DENIED", "FS 上下文缺少有效授权级别");
  if (context.access !== "owner" && operation(command) === "write") throw new AunFsError("ACCESS_DENIED", "当前 FS 上下文不允许写操作");
}
function checkRequest(request: AunFsRequest, command: string, backend: AunFsBackend): void {
  for (const field of ["page", "pageSize", "expiresAt", "maxReads", "maxUses", "expireInSeconds"] as const) {
    const value = request[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new AunFsError("INVALID_REQUEST", `FS 参数 ${field} 必须是正整数`);
  }
  if (request.pageSize !== undefined && request.pageSize > MAX_ITEMS) throw new AunFsError("INVALID_REQUEST", "FS pageSize 不能超过 512");
  if (request.maxBytes !== undefined && (!Number.isSafeInteger(request.maxBytes) || request.maxBytes < 1 || request.maxBytes > MAX_TEXT_BYTES)) throw new AunFsError("INVALID_REQUEST", `FS maxBytes 必须是 1 到 ${MAX_TEXT_BYTES} 的整数`);
  if (request.maxBytes !== undefined && command !== "cat") throw new AunFsError("INVALID_REQUEST", "FS maxBytes 仅适用于 cat");
  if (command === "cat" && request.authoritative && request.token !== undefined) throw new AunFsError("INVALID_REQUEST", "authoritative 读取不能与 Storage token 同时使用");
  if (command === "chmod" && backend === "personal" && !["public", "private"].includes(request.visibility ?? "")) throw new AunFsError("INVALID_REQUEST", "chmod 可见性必须是 public 或 private");
  if (command === "setfacl") {
    const grantee = request.granteeAid;
    if (typeof grantee !== "string" || !(AID.test(grantee) || backend === "group" && ["role:admin", "role:member"].includes(grantee))) throw new AunFsError("INVALID_REQUEST", "setfacl 授权对象无效");
    if (request.action !== undefined && !["set", "remove"].includes(request.action)) throw new AunFsError("INVALID_REQUEST", "setfacl 操作必须是 set 或 remove");
    if (request.action !== "remove" && !(backend === "group" && request.perms === undefined) && !["r", "w", "rw", "rwx"].includes(request.perms ?? "")) throw new AunFsError("INVALID_REQUEST", "setfacl 权限必须是 r、w、rw 或 rwx");
  }
  if (command === "token" && request.action === "revoke" && !request.token) throw new AunFsError("INVALID_REQUEST", "撤销 token 必须提供 token");
}
function ensureItems(value: unknown): unknown[] {
  const raw = record(value);
  const items = Array.isArray(value) ? value : Array.isArray(raw.items) ? raw.items : Array.isArray(raw.nodes) ? raw.nodes : undefined;
  if (!items) throw new AunFsError("INVALID_RESPONSE", "AUN FS 列表响应缺少节点数组");
  if (items.length > MAX_ITEMS) throw new AunFsError("OUTPUT_LIMIT", "AUN FS 列表结果超过 512 项");
  return items;
}
function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  throw new AunFsError("INVALID_RESPONSE", "AUN FS SDK 返回了无效字节数据");
}
function digest(data: Uint8Array): string { return createHash("sha256").update(data).digest("hex"); }
function bytesResult(command: string, backend: AunFsBackend, path: string, data: Uint8Array): AunFsResult {
  if (data.byteLength > MAX_TEXT_BYTES) throw new AunFsError("OUTPUT_LIMIT", "AUN FS 文本输出超过 256 KiB");
  try {
    if (data.some(byte => byte < 9 || byte > 13 && byte < 32 || byte === 127)) throw new Error("二进制内容");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return { command, backend, path, text };
  } catch {
    if (data.byteLength > MAX_BINARY_BYTES) throw new AunFsError("OUTPUT_LIMIT", "AUN FS 二进制摘要输入超过 64 KiB");
    return { command, backend, path, binary: { size: data.byteLength, sha256: digest(data) } };
  }
}

export async function readAunFsBytes(storage: AunFsStorage, path: string, options: { owner: string; bucket?: string; token?: string; maxBytes: number; expectedSize?: number }): Promise<Uint8Array> {
  const { maxBytes, expectedSize, ...readOptions } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 32 * 1024 * 1024) throw new AunFsError("INVALID_REQUEST", "FS 读取预算无效");
  const stat = requireMethod(storage, "stat");
  const before = record(await stat(path, readOptions));
  const size = before.size ?? before.size_bytes;
  if (!Number.isSafeInteger(size) || Number(size) < 0) throw new AunFsError("INVALID_RESPONSE", "FS 文件大小无效");
  if (before.type && before.type !== "file") throw new AunFsError("INVALID_REQUEST", "FS 读取目标不是文件");
  if (Number(size) > maxBytes) throw new AunFsError("OUTPUT_LIMIT", "FS 文件超过读取预算");
  if (expectedSize !== undefined && expectedSize !== size) throw new AunFsError("INVALID_RESPONSE", "FS 文件大小已变化");
  // 分块上限查询当前连接，不能要求读取者拥有目标 AID 的配额管理权限。
  const limits = storage.lowlevel?.getLimits ? record(await storage.lowlevel.getLimits()) : {};
  const inline = limits.max_inline_bytes ?? 64 * 1024;
  if (!Number.isSafeInteger(inline) || Number(inline) < 1) unsupported("Storage 内联读取上限无效");
  const chunkSize = Math.min(Number(inline), 64 * 1024, maxBytes + 1);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const read = requireMethod(storage, "readBytes");
  while (total < Number(size)) {
    const limit = Math.min(chunkSize, maxBytes + 1 - total);
    const chunk = bytes(await read(path, { ...readOptions, offset: total, limit }));
    if (chunk.byteLength > limit) throw new AunFsError("INVALID_RESPONSE", "FS 分块返回超过请求长度");
    total += chunk.byteLength;
    if (total > maxBytes) throw new AunFsError("OUTPUT_LIMIT", "FS 文件超过读取预算");
    chunks.push(chunk);
    if (chunk.byteLength < limit) break;
  }
  const data = new Uint8Array(Buffer.concat(chunks));
  const after = record(await stat(path, readOptions));
  if (total !== size || (after.size ?? after.size_bytes) !== size || before.version !== after.version || before.sha256 !== after.sha256) throw new AunFsError("INVALID_RESPONSE", "FS 文件在读取期间已变化");
  if (typeof before.sha256 === "string" && before.sha256 && before.sha256 !== digest(data)) throw new AunFsError("INVALID_RESPONSE", "FS 文件哈希校验失败");
  return data;
}

export async function readAuthoritativeAunFsBytes(storage: AunFsStorage, path: string, options: { owner: string; maxBytes: number; token?: string }): Promise<Uint8Array> {
  return (await readAuthoritativeAunFsObject(storage, path, options)).bytes;
}

export async function readAuthoritativeAunFsObject(storage: AunFsStorage, path: string, options: { owner: string; maxBytes: number; token?: string }) {
  if (!AID.test(options.owner) || parseAunFsPath(`${options.owner}:${path}`).path !== path) throw new AunFsError("INVALID_PATH", "authoritative 读取路径无效");
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > 32 * 1024 * 1024) throw new AunFsError("INVALID_REQUEST", "FS 读取预算无效");
  if (options.token !== undefined) throw new AunFsError("INVALID_REQUEST", "authoritative 读取不能与 Storage token 同时使用");
  if (!storage.lowlevel?.call) unsupported("当前 AUN SDK 不支持 authoritative 读取");
  const raw = record(await storage.lowlevel.call("storage.get_object", compact({ owner_aid: options.owner, bucket: DEFAULT_BUCKET, object_key: path.slice(1), consistency: "authoritative", token: options.token })));
  if (raw.exists === false || raw.found === false) throw new AunFsError("NOT_FOUND", "AUN FS 对象不存在");
  if (raw.owner_aid !== options.owner || raw.bucket !== DEFAULT_BUCKET || (raw.object_key ?? (typeof raw.path === "string" ? raw.path.replace(/^\//, "") : undefined)) !== path.slice(1)) throw new AunFsError("INVALID_RESPONSE", "authoritative 读取对象引用不一致");
  if (!Number.isSafeInteger(raw.version) || Number(raw.version) < 1) throw new AunFsError("INVALID_RESPONSE", "authoritative 读取版本无效");
  const content = raw.content;
  if (typeof content !== "string") throw new AunFsError("INVALID_RESPONSE", "authoritative 读取缺少对象内容");
  if (content.length > Math.ceil(options.maxBytes / 3) * 4 || typeof raw.size_bytes === "number" && raw.size_bytes > options.maxBytes) throw new AunFsError("OUTPUT_LIMIT", "authoritative 读取超过输出预算");
  const data = new Uint8Array(Buffer.from(content, "base64"));
  if (data.byteLength > options.maxBytes) throw new AunFsError("OUTPUT_LIMIT", "authoritative 读取超过输出预算");
  if (Buffer.from(data).toString("base64") !== content) throw new AunFsError("INVALID_RESPONSE", "authoritative 读取内容编码无效");
  if (!Number.isSafeInteger(raw.size_bytes) || raw.size_bytes !== data.byteLength) throw new AunFsError("INVALID_RESPONSE", "authoritative 读取大小不一致");
  if (typeof raw.sha256 !== "string" || raw.sha256 !== digest(data)) throw new AunFsError("INVALID_RESPONSE", "authoritative 读取哈希不一致");
  return { bytes: data, version: Number(raw.version) };
}

async function callPersonal(client: AunFsClient, method: keyof AunFsStorage, parsed: ParsedPath, args: unknown[], extra: Record<string, unknown> = {}): Promise<unknown> {
  const storage = client.storage;
  const fn = requireMethod(storage, method) as (...args: unknown[]) => Promise<unknown>;
  return Reflect.apply(fn, storage, [...args, options(parsed, extra)]);
}

function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function readAnonymous(aid: string, path: string, maxBytes: number, signal?: AbortSignal, layoutOnly = false): Promise<Uint8Array> {
  const parsed = parseAunFsPath(`${aid}:${path}`);
  const profilePath = /^\/bridge\/desktop-layouts\/v1\/(qwenwork|workbuddy|doubao|dsh|zcode|chatgpt)\/[A-Za-z0-9][A-Za-z0-9._+-]*\/r[1-9][0-9]*\/layout\.json$/;
  if (layoutOnly && path !== "/bridge/desktop-layouts/v1/index.json" && !profilePath.test(path)) throw new AunFsError("INVALID_PATH", "公开布局读取路径不在固定目录内");
  const maxAllowed = layoutOnly ? 128 * 1024 : MAX_TEXT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > maxAllowed) throw new AunFsError("INVALID_REQUEST", layoutOnly ? "公开布局读取大小无效" : "公开 FS 读取大小无效");
  let url = new URL(`https://${aid}`);
  url.pathname = parsed.path.split("/").map(segment => encodeURIComponent(segment)).join("/");
  const timeout = AbortSignal.timeout(15_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url.href, { redirect: "manual", credentials: "omit", cache: "no-store", signal: requestSignal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || redirects >= 3) throw new AunFsError("ACCESS_DENIED", "公开 FS 读取重定向无效");
      const next = new URL(location, url);
      const issuer = aid.slice(aid.indexOf(".") + 1);
      const provider = aid.slice(0, aid.indexOf("."));
      const storageOrigin = next.hostname === `storage.${issuer}` && ["", "9470"].includes(next.port);
      const allowedStorage = storageOrigin && next.pathname.startsWith(`/${provider}/`);
      const storageDownload = url.hostname === `storage.${issuer}` && url.pathname.startsWith(`/${provider}/`) && next.origin === url.origin && next.pathname === "/api/storage/download";
      if (next.protocol !== "https:" || next.username || next.password || next.hash || (next.origin !== `https://${aid}` && !allowedStorage && !storageDownload)) throw new AunFsError("ACCESS_DENIED", "公开 FS 读取重定向无效");
      url = next;
      continue;
    }
    if (response.status !== 200 || !response.body) {
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      await response.body?.cancel();
      const code = response.status === 404 ? "NOT_FOUND" : response.status === 429 ? "RATE_LIMITED" : response.status >= 500 ? "UPSTREAM_UNAVAILABLE" : "ACCESS_DENIED";
      throw new AunFsError(code, `公开 FS 读取失败：HTTP ${response.status}`, undefined, response.status, retryAfterMs);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > maxBytes) throw new AunFsError("OUTPUT_LIMIT", "公开 FS 文本输出超过读取预算");
        chunks.push(item.value);
      }
    } finally { await reader.cancel(); }
    return new Uint8Array(Buffer.concat(chunks));
  }
}

export async function readPublicAunFsBytes(aid: string, path: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  return readAnonymous(aid, path, maxBytes, signal, true);
}

async function executeAunFsRequest(client: AunFsClient, context: AunFsContext, request: AunFsRequest): Promise<AunFsResult> {
  if (!request || typeof request.command !== "string") throw new AunFsError("INVALID_REQUEST", "AUN FS 请求无效");
  const command = request.command.toLowerCase();
  if (!["ls", "stat", "lstat", "cat", "cp", "mv", "rm", "mkdir", "ln", "chmod", "setfacl", "getfacl", "token", "find", "df", "link", "mount", "approve", "reject", "umount", "unmount"].includes(command)) throw new AunFsError("UNKNOWN_COMMAND", `未知 FS 子命令：${request.command}`);
  const target = request.path ?? request.destination ?? (command === "df" ? `${context.aid}:/` : undefined);
  if (!target) throw new AunFsError("INVALID_REQUEST", "AUN FS 请求缺少路径");
  const parsed = await parsedPath(context, target);
  checkAccess(context, command);
  checkRequest(request, command, parsed.backend);
  const result: AunFsResult = { command, backend: parsed.backend, path: target };
  const storage = client.storage;
  const group = client.group?.fs;
  if (parsed.backend === "group" && request.token) unsupported("group.fs 不支持个人 Storage token");

  if (command === "cat") {
    const maxBytes = request.maxBytes ?? MAX_AUN_FS_CLI_CAT_BYTES;
    if (parsed.backend === "group") unsupported("当前 AUN SDK 的 group.fs 不支持直接读取文件");
    let data: Uint8Array;
    try {
      if (context.access === "public") {
        if (request.authoritative) unsupported("公开 FS 不支持 authoritative 读取");
        if (request.token) unsupported("匿名公开 FS 读取不支持 Storage token");
        data = await readAnonymous(parsed.aid, parsed.path, maxBytes);
      } else {
        if (!storage) unsupported("当前 AUN SDK 不支持 Storage 读取");
        data = request.authoritative
          ? await readAuthoritativeAunFsBytes(storage, parsed.path, { owner: parsed.aid, maxBytes })
          : await readAunFsBytes(storage, parsed.path, { owner: parsed.aid, bucket: DEFAULT_BUCKET, token: request.token, maxBytes });
      }
    } catch (error) {
      if (error instanceof AunFsError && error.code === "OUTPUT_LIMIT") throw new AunFsError("FS_CAT_TOO_LARGE", `FS 文件超过 ${maxBytes} 字节的完整读取预算`);
      throw error;
    }
    return bytesResult(command, parsed.backend, target, data);
  }
  if (command === "ls" || command === "stat" || command === "lstat" || command === "find" || command === "df" || command === "getfacl") {
    let value: unknown;
    if (context.access === "public") unsupported("当前 AUN SDK 无法证明匿名目录/元数据视图");
    if (parsed.backend === "group") {
      if (command === "ls") value = await requireMethod(group, "ls")(target, { page: request.page ?? 1, size: request.pageSize ?? MAX_ITEMS });
      else if (command === "stat") value = await requireMethod(group, request.followSymlinks ? "stat" : "lstat")(target);
      else if (command === "lstat") value = await requireMethod(group, "lstat")(target);
      else if (command === "find") value = await requireMethod(group, "find")(target, { name: request.name, pattern: request.name, type: request.nodeType, size: request.size, mtime: request.mtime, page: request.page ?? 1, page_size: request.pageSize ?? MAX_ITEMS });
      else if (command === "df") value = await requireMethod(group, "df")(target);
      else value = await requireMethod(group, "getAcl")(target);
    } else {
      const path = parsed.path;
      if (command === "ls") value = await callPersonal(client, "list", parsed, [path], { page: request.page ?? 1, size: request.pageSize ?? MAX_ITEMS, token: request.token });
      else if (command === "stat") value = await callPersonal(client, request.followSymlinks ? "stat" : "lstat", parsed, [path], { token: request.token });
      else if (command === "lstat") value = await callPersonal(client, "lstat", parsed, [path], { token: request.token });
      else if (command === "find") value = await callPersonal(client, "find", parsed, [path], { name: request.name, nodeType: request.nodeType, size: request.size, mtime: request.mtime, page: request.page ?? 1, pageSize: request.pageSize ?? MAX_ITEMS, token: request.token });
      else if (command === "df") value = await callPersonal(client, "df", parsed, []);
      else value = await callPersonal(client, "listAcl", parsed, [path]);
    }
    if (["ls", "find"].includes(command)) {
      return { ...result, items: ensureItems(value), ...(Array.isArray(value) ? {} : { raw: value }) };
    }
    return { ...result, node: value };
  }
  if (["cp", "mv"].includes(command)) {
    if (!request.source || !request.destination) throw new AunFsError("INVALID_REQUEST", `${command} 请求缺少 source 或 destination`);
    const source = await parsedPath(context, request.source);
    const destination = await parsedPath(context, request.destination);
    if (source.backend !== destination.backend) throw new AunFsError("UNSUPPORTED", "不支持跨后端复制或移动");
    if (command === "mv" && source.aid !== destination.aid) throw new AunFsError("UNSUPPORTED", "不支持跨 AID 移动");
    let value: unknown;
    if (source.backend === "group") value = await requireMethod(group, command === "cp" ? "cp" : "mv")(request.source, request.destination, { overwrite: request.overwrite, recursive: request.recursive, follow_symlinks: request.followSymlinks });
    else value = await callPersonal(client, command === "cp" ? "copy" : "rename", source, [source.path, destination.path], { overwrite: request.overwrite, recursive: request.recursive, followSymlinks: request.followSymlinks, ...(command === "cp" ? { dstOwner: destination.aid } : {}) });
    return { ...result, backend: source.backend, node: value };
  }
  if (parsed.backend === "group") {
    if (command === "mkdir") return { ...result, node: await requireMethod(group, "mkdir")(target, { parents: request.parents }) };
    if (command === "rm") return { ...result, data: await requireMethod(group, "rm")(target, { recursive: request.recursive }) };
    if (command === "setfacl") return { ...result, data: await requireMethod(group, request.action === "remove" ? "removeAcl" : "setAcl")(target, compact({ granteeAid: request.granteeAid, perms: request.perms })) };
    if (command === "getfacl") return { ...result, data: await requireMethod(group, "listAcl")(target) };
    if (command === "mount") {
      if (request.source) unsupported("group.fs.mount 不支持任意 source 路径挂载");
      return { ...result, data: await requireMethod(group, "mount")(target, { readonly: request.readonly, require_approval: request.requireApproval, source_bucket: request.sourceBucket, expires_at: request.expiresAt, volume_id: request.volumeId }) };
    }
    if (command === "umount" || command === "unmount") return { ...result, data: await requireMethod(group, "umount")(target) };
    unsupported(`当前 AUN SDK 的 group.fs 不支持：${command}`);
  }
  if (command === "mkdir") return { ...result, node: await callPersonal(client, "mkdir", parsed, [parsed.path], { parents: request.parents }) };
  if (command === "rm") return { ...result, data: await callPersonal(client, "remove", parsed, [parsed.path], { recursive: request.recursive }) };
  if (command === "ln") {
    const source = request.target ?? request.source;
    await parsedPath(context, source);
    return { ...result, node: await callPersonal(client, "symlink", parsed, [source, parsed.path], { overwrite: request.overwrite }) };
  }
  if (command === "chmod") return { ...result, node: await callPersonal(client, "setVisibility", parsed, [parsed.path], { visibility: request.visibility, allowRoles: request.allowRoles }) };
  if (command === "setfacl") {
    const method = request.action === "remove" ? "removeAcl" : "setAcl";
    return { ...result, data: await callPersonal(client, method, parsed, [parsed.path], { granteeAid: request.granteeAid, perms: request.perms, expiresAt: request.expiresAt, maxUses: request.maxUses }) };
  }
  if (command === "token") {
    const method = request.action === "issue" ? "issueToken" : request.action === "revoke" ? "revokeToken" : request.action === "ls" ? "listTokens" : undefined;
    if (!method) throw new AunFsError("INVALID_REQUEST", "token 操作必须是 issue、revoke 或 ls");
    if (request.allowedAids?.length) unsupported("storage.issue_token 不支持 allowedAids，请使用 link 分享白名单");
    return { ...result, data: await callPersonal(client, method, parsed, [parsed.path], { token: request.token, expiresAt: request.expiresAt, maxReads: request.maxReads ?? request.maxUses }) };
  }
  if (command === "link") {
    if (!storage?.lowlevel?.createShareLink) unsupported("当前 AUN SDK 不支持分享链接");
    return { ...result, data: await storage.lowlevel.createShareLink(options(parsed, { objectKey: parsed.path.slice(1), allowedAids: request.allowedAids, expireInSeconds: request.expireInSeconds })) };
  }
  if (command === "mount") {
    const method = request.volumeId ? "mountVolume" : "mount";
    if (!request.volumeId && !request.source) throw new AunFsError("INVALID_REQUEST", "mount 请求缺少 source");
    const source = request.source ? await parsedPath(context, request.source) : undefined;
    const args = request.volumeId ? [request.volumeId, { owner: parsed.aid, path: parsed.path }] : [{ owner: source!.aid, path: source!.path }, { owner: parsed.aid, path: parsed.path }];
    return { ...result, node: await callPersonal(client, method, parsed, args, { sourceOwner: source?.aid, sourceBucket: request.sourceBucket, readonly: request.readonly, requireApproval: request.requireApproval, expiresAt: request.expiresAt }) };
  }
  if (command === "approve" || command === "reject") {
    return { ...result, data: await callPersonal(client, command === "approve" ? "approveMount" : "rejectMount", parsed, [{ owner: parsed.aid, path: parsed.path }], { mountId: request.mountId, requestId: request.requestId }) };
  }
  if (command === "umount" || command === "unmount") return { ...result, data: await callPersonal(client, "unmount", parsed, [{ owner: parsed.aid, path: parsed.path }]) };
  throw new AunFsError("UNKNOWN_COMMAND", `未知 FS 子命令：${request.command}`);
}

function serializedSize(value: AunFsResult): number {
  try { return Buffer.byteLength(JSON.stringify(value)); } catch { return Number.POSITIVE_INFINITY; }
}

export async function executeAunFs(client: AunFsClient, context: AunFsContext, request: AunFsRequest): Promise<AunFsResult> {
  try {
    const result = await executeAunFsRequest(client, context, request);
    // 为命令结果外层信封预留 4 KiB。
    if (serializedSize(result) > MAX_RESULT_BYTES) throw new AunFsError("OUTPUT_LIMIT", "AUN FS 输出超过 1 MiB 预算");
    return result;
  } catch (error) {
    if (error instanceof AunFsError) throw error;
    const code = String((error as { code?: unknown }).code ?? "");
    if (["ENOENT", "NOT_FOUND", "404"].includes(code)) throw new AunFsError("NOT_FOUND", "AUN FS 对象不存在");
    throw error;
  }
}

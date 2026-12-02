import { createHash } from "node:crypto";
import { isValidAid } from "../../aid-pattern";
import type { LayoutDiagnostic, LayoutRelease } from "../../desktop-layouts/profile";
import { AunFsError, readPublicAunFsBytes } from "./fs";
import type { AunPeerMessageRecord } from "./peer-messaging";
const PREFIX = "/bridge/desktop-layouts/v1";
const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const object = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};

export interface LayoutPublicationConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** 每一步重新核验当前发布开关、实际连接和候选凭据。 */
  guard(): Promise<void>;
}

// 独立 AUN 包不依赖宿主布局解析器；读取上限通过回归测试与共享协议保持一致。
const MAX_LAYOUT_INDEX_BYTES = 128 * 1024;
const MAX_LAYOUT_PROFILE_BYTES = 64 * 1024;

export interface AunDesktopLayoutsPort {
  readPublic(publisherAid: string, path: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  publish(publisherAid: string, release: LayoutRelease, signal?: AbortSignal): Promise<void>;
  notify(request: LayoutNotificationRequest, signal?: AbortSignal): Promise<{ requestId: string; status: string }>;
  queryNotification(requestId: string, signal?: AbortSignal): Promise<{ requestId: string; status: string }>;
}
export interface LayoutNotificationRequest { requestId: string; ownerAid: string; diagnostic: LayoutDiagnostic; }
export interface LayoutNotificationConnection {
  selfAid: string; guard(): Promise<void>;
  send(request: { selfAid: string; peerAid: string; requestId: string; payload: Record<string, unknown> }, signal?: AbortSignal): Promise<AunPeerMessageRecord>;
  query(request: { selfAid: string; peerAid: string; requestId: string }): Promise<AunPeerMessageRecord>;
}
export const DESKTOP_LAYOUT_INDEX_PATH = "/bridge/desktop-layouts/v1/index.json";
const profilePath = /^\/bridge\/desktop-layouts\/v1\/(qwenwork|workbuddy|doubao|dsh|zcode|chatgpt)\/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}\/r[1-9][0-9]*\/layout\.json$/;

function checkRead(publisherAid: string, path: string, maxBytes: number): void {
  if (!isValidAid(publisherAid)) throw new AunFsError("INVALID_REQUEST", "桌面布局发布者 AID 无效");
  const index = path === DESKTOP_LAYOUT_INDEX_PATH;
  const profile = profilePath.test(path);
  if (!index && !profile) throw new AunFsError("INVALID_PATH", "桌面布局读取路径不在固定目录内");
  const expectedLimit = index ? MAX_LAYOUT_INDEX_BYTES : MAX_LAYOUT_PROFILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > expectedLimit) throw new AunFsError("INVALID_REQUEST", "桌面布局读取预算超出允许范围");
}

function unavailable(signal?: AbortSignal): AunFsError {
  if (signal?.aborted) return new AunFsError("ABORTED", "桌面布局操作已取消");
  return new AunFsError("UNSUPPORTED", "当前 AUN 布局端口未配置该授权操作");
}

export class AunDesktopLayouts implements AunDesktopLayoutsPort {
  constructor(private readonly options: {
    readPublic?: typeof readPublicAunFsBytes;
    authorizePublication?: (aid: string, release: LayoutRelease) => Promise<LayoutPublicationConnection>;
    authorizeNotification?: (requestId: string) => Promise<{ request: LayoutNotificationRequest; connection: LayoutNotificationConnection }>;
  } = {}) {}

  async readPublic(publisherAid: string, path: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    checkRead(publisherAid, path, maxBytes);
    if (signal?.aborted) throw unavailable(signal);
    return (this.options.readPublic ?? readPublicAunFsBytes)(publisherAid, path, maxBytes, signal);
  }

  async publish(publisherAid: string, release: LayoutRelease, signal?: AbortSignal): Promise<void> {
    if (!this.options.authorizePublication) throw unavailable(signal);
    signal?.throwIfAborted();
    const { entry, profileBytes, index, expectedIndexRevision, verificationRecordId } = release;
    const path = PREFIX + entry.path;
    checkRead(publisherAid, path, MAX_LAYOUT_PROFILE_BYTES);
    const profile = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(profileBytes)));
    if (!profileBytes.length || profileBytes.length > MAX_LAYOUT_PROFILE_BYTES || hash(profileBytes) !== entry.sha256 || profileBytes.length !== entry.size_bytes
      || profile.publisher_aid !== publisherAid || JSON.stringify(profile.identity) !== JSON.stringify(entry.identity) || profile.revision !== entry.revision || profile.min_plugin_version !== entry.min_plugin_version
      || entry.path !== `/${entry.identity.pluginId}/${entry.identity.desktopVersion}/r${entry.revision}/layout.json`
      || index.publisher_aid !== publisherAid || index.schema !== "agent-bridge.desktop-layout-index.v1" || index.revision !== expectedIndexRevision + 1
      || !Number.isSafeInteger(expectedIndexRevision) || expectedIndexRevision < 0 || !verificationRecordId
      || !index.entries.some(item => JSON.stringify(item) === JSON.stringify(entry))) throw new AunFsError("INVALID_REQUEST", "布局发布内容与验收记录不一致");
    const indexBytes = new TextEncoder().encode(JSON.stringify(index));
    if (indexBytes.length > MAX_LAYOUT_INDEX_BYTES) throw new AunFsError("OUTPUT_LIMIT", "布局索引超过大小限制");
    const connection = await this.options.authorizePublication(publisherAid, release);
    const call = async (method: string, params: Record<string, unknown>) => {
      signal?.throwIfAborted(); await connection.guard(); signal?.throwIfAborted();
      try { const result = await connection.call(method, { owner_aid: publisherAid, bucket: "default", ...params }); signal?.throwIfAborted(); await connection.guard(); return object(result); }
      catch (error) {
        const value = error as { code?: string | number };
        if (value.code === -32009 || value.code === "ECONFLICT") throw new AunFsError("PUBLISH_CONFLICT", "布局索引已被其他发布更新");
        throw error;
      }
    };
    const limits = await call("storage.get_limits", {});
    if (!Number.isSafeInteger(limits.max_inline_bytes) || limits.max_inline_bytes < 1) throw new AunFsError("UNSUPPORTED", "无法核验 Storage 内联上传限制");
    const writeObject = async (objectPath: string, bytes: Uint8Array, expectedVersion: number) => {
      const params = { object_key: objectPath.slice(1), content_type: "application/json", is_private: false, expected_version: expectedVersion, expire_in_seconds: 0 };
      if (bytes.length <= limits.max_inline_bytes) {
        await call("storage.put_object", { ...params, content: Buffer.from(bytes).toString("base64"), overwrite: expectedVersion !== 0 });
      } else {
        const upload = await call("storage.create_upload_session", { ...params, size_bytes: bytes.length });
        let url: URL;
        try { url = new URL(upload.upload_url); } catch { throw new AunFsError("INVALID_RESPONSE", "Storage 未返回有效上传地址"); }
        if (url.protocol !== "https:" || url.username || url.password) throw new AunFsError("INVALID_RESPONSE", "Storage 上传地址必须使用 HTTPS");
        signal?.throwIfAborted(); await connection.guard();
        const response = await fetch(url, { method: "PUT", body: Buffer.from(bytes), redirect: "error", signal, headers: { "content-type": "application/json" } });
        if (!response.ok) throw new AunFsError(response.status === 429 ? "RATE_LIMITED" : response.status >= 500 ? "UPSTREAM_UNAVAILABLE" : "UPLOAD_FAILED", `Storage 上传失败：HTTP ${response.status}`);
        await call("storage.complete_upload", { ...params, size_bytes: bytes.length, sha256: hash(bytes), ...(typeof upload.session_id === "string" ? { session_id: upload.session_id } : {}) });
      }
    };
    const head = async (objectPath: string): Promise<Record<string, any> | undefined> => {
      try { const value = await call("storage.head_object", { object_key: objectPath.slice(1), consistency: "authoritative" }); return value.exists === false ? undefined : value; }
      catch (error) { if ([-32008, "ENOENT", "NOT_FOUND"].includes((error as { code: string | number }).code)) return undefined; throw error; }
    };
    const verifyAcl = async (objectPath: string) => {
      const parts = objectPath.split("/").filter(Boolean), paths = ["/", ...parts.map((_, i) => "/" + parts.slice(0, i + 1).join("/"))];
      for (const checkPath of paths) {
        let value: Record<string, any>;
        try { value = await call("storage.list_acl", { path: checkPath.slice(1) }); }
        catch (error) { if (checkPath !== "/" && [-32008, "ENOENT", "NOT_FOUND"].includes((error as { code: string | number }).code)) continue; throw error; }
        if (value.owner_aid !== publisherAid || typeof value.path !== "string" || value.path.replace(/^\/+/, "") !== checkPath.slice(1) || value.bucket !== "default" || !Array.isArray(value.acls)) throw new AunFsError("UNSUPPORTED", "无法核验布局目录完整 ACL");
        for (const item of value.acls) {
          if (typeof item.perms !== "string" || typeof item.grantee_aid !== "string") throw new AunFsError("UNSUPPORTED", "无法核验布局 ACL 权限字段");
          if (item.grantee_aid !== publisherAid && /w|x|write|delete|admin/i.test(item.perms)) throw new AunFsError("ACCESS_DENIED", "布局目录存在其他主体的写入授权");
        }
      }
    };
    const verifyPublic = async (objectPath: string, expected: Uint8Array) => {
      signal?.throwIfAborted(); await connection.guard();
      const bytes = await this.readPublic(publisherAid, objectPath, objectPath === DESKTOP_LAYOUT_INDEX_PATH ? MAX_LAYOUT_INDEX_BYTES : MAX_LAYOUT_PROFILE_BYTES, signal);
      if (hash(bytes) !== hash(expected)) throw new AunFsError("INVALID_RESPONSE", "布局公开回读与上传内容不一致");
    };
    await verifyAcl(path); await verifyAcl(DESKTOP_LAYOUT_INDEX_PATH);
    const existingIndex = await head(DESKTOP_LAYOUT_INDEX_PATH);
    // 上次上传回执未知时，先以权威哈希及公开读取确认结果，不重复写入。
    if (existingIndex?.sha256 === hash(indexBytes)) { await verifyPublic(path, profileBytes); await verifyPublic(DESKTOP_LAYOUT_INDEX_PATH, indexBytes); return; }
    let currentRevision = 0;
    if (existingIndex) {
      const bytes = existingIndex.size_bytes > limits.max_inline_bytes ? await this.readPublic(publisherAid, DESKTOP_LAYOUT_INDEX_PATH, MAX_LAYOUT_INDEX_BYTES, signal)
        : await call("storage.get_object", { object_key: DESKTOP_LAYOUT_INDEX_PATH.slice(1), consistency: "authoritative" }).then(raw => {
          if (raw.sha256 !== existingIndex.sha256 || typeof raw.content !== "string" || raw.content.length > MAX_LAYOUT_INDEX_BYTES * 2) throw new AunFsError("PUBLISH_CONFLICT", "布局索引读取期间发生变化");
          return Buffer.from(raw.content, "base64");
        });
      if (hash(bytes) !== existingIndex.sha256) throw new AunFsError("PUBLISH_CONFLICT", "布局索引读取哈希已变化");
      const old = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      currentRevision = old.revision;
      if (old.publisher_aid !== publisherAid || !Array.isArray(old.entries) || old.entries.some((item: unknown) => !index.entries.some(entry => JSON.stringify(entry) === JSON.stringify(item)))) throw new AunFsError("PUBLISH_CONFLICT", "布局索引不能丢失既有修订");
    }
    if (currentRevision !== expectedIndexRevision || existingIndex && (!Number.isSafeInteger(existingIndex.version) || existingIndex.version < 1)) throw new AunFsError("PUBLISH_CONFLICT", "布局索引预期修订不匹配");
    const existing = await head(path);
    if (existing && existing.sha256 !== entry.sha256) throw new AunFsError("PUBLISH_REVISION_CONFLICT", "布局修订文件已存在且内容不同");
    if (!existing) await writeObject(path, profileBytes, 0);
    await verifyAcl(path); await verifyPublic(path, profileBytes);
    await verifyAcl(DESKTOP_LAYOUT_INDEX_PATH);
    await writeObject(DESKTOP_LAYOUT_INDEX_PATH, indexBytes, existingIndex?.version ?? 0);
    await verifyPublic(DESKTOP_LAYOUT_INDEX_PATH, indexBytes);
  }

  async notify(request: LayoutNotificationRequest, signal?: AbortSignal): Promise<{ requestId: string; status: string }> {
    if (!this.options.authorizeNotification) throw unavailable(signal);
    signal?.throwIfAborted();
    const authorized = await this.options.authorizeNotification(request.requestId);
    if (JSON.stringify(authorized.request) !== JSON.stringify(request)) throw Object.assign(new Error("布局通知与宿主记录不符"), { sent: false });
    const { connection } = authorized;
    await connection.guard(); signal?.throwIfAborted();
    const payload = { type: "text", request_id: request.requestId, layout_diagnostic: request.diagnostic,
      text: `桌面布局适配通知：${request.diagnostic.identity.pluginId} ${request.diagnostic.identity.desktopVersion}；状态：${request.diagnostic.kind}；错误码：${request.diagnostic.errorCode}。`, format: "plain" };
    const result = await connection.send({ selfAid: connection.selfAid, peerAid: request.ownerAid, requestId: request.requestId, payload }, signal);
    signal?.throwIfAborted(); await connection.guard();
    return this.notificationResult(result);
  }

  async queryNotification(requestId: string, signal?: AbortSignal): Promise<{ requestId: string; status: string }> {
    if (!this.options.authorizeNotification) throw unavailable(signal);
    signal?.throwIfAborted();
    const { request, connection } = await this.options.authorizeNotification(requestId);
    await connection.guard(); signal?.throwIfAborted();
    const result = await connection.query({ selfAid: connection.selfAid, peerAid: request.ownerAid, requestId });
    signal?.throwIfAborted(); await connection.guard();
    return this.notificationResult(result);
  }
  private notificationResult(record: AunPeerMessageRecord): { requestId: string; status: string } {
    return { requestId: record.requestId, status: record.status === "failed" ? "failed" : record.deliveryStatus === "delivered" || record.status === "completed" ? "delivered" : record.deliveryStatus ? "accepted" : "unknown" };
  }
}

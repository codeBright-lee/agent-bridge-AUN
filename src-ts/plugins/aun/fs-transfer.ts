import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream/promises";
import type { PluginHttpHandler } from "../../plugin";
import { parseAunFsPath } from "./fs";

export const MAX_FS_TRANSFER_BYTES = 32 * 1024 * 1024;
export const FS_TRANSFER_TIMEOUT_MS = 60_000;
export const FS_TRANSFER_PATH = "/api/plugins/aun/fs-transfer";

export interface FsTransferBackend {
  upload(target: string, bytes: Uint8Array, asAid?: string, options?: { overwrite?: boolean }): Promise<unknown>;
  download(target: string, asAid?: string): Promise<Uint8Array>;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

export function createFsTransferHandler(backend: FsTransferBackend, actor: (request: IncomingMessage) => "local" | "authenticated" | undefined): PluginHttpHandler {
  return async (request, response) => {
    if (!actor(request)) { json(response, 403, { ok: false, message: "文件传输需要本机或已认证的管理身份" }); return; }
    let timer: NodeJS.Timeout | undefined;
    let cancelled = false;
    response.once("close", () => { cancelled = true; });
    try {
      await Promise.race([
        (async () => {
          const url = new URL(request.url ?? "/", "http://localhost");
          if (url.pathname !== FS_TRANSFER_PATH || !["GET", "PUT"].includes(request.method ?? "")) throw new Error("文件传输接口或方法无效");
          if ([...url.searchParams.keys()].some(key => !["path", "as", "overwrite"].includes(key)) || url.searchParams.getAll("path").length !== 1 || url.searchParams.getAll("as").length > 1
            || url.searchParams.getAll("overwrite").length > 1 || url.searchParams.has("overwrite") && url.searchParams.get("overwrite") !== "true") throw new Error("文件传输参数无效");
          const target = url.searchParams.get("path")!;
          const asAid = url.searchParams.get("as") ?? undefined;
          parseAunFsPath(target);
          if (asAid !== undefined) parseAunFsPath(`${asAid}:/identity`);
          if (request.method === "GET") {
            const bytes = await backend.download(target, asAid);
            if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_FS_TRANSFER_BYTES) throw new Error("文件传输不能超过 32 MiB");
            if (cancelled || response.destroyed) return;
            response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", "content-length": bytes.byteLength, "x-content-sha256": createHash("sha256").update(bytes).digest("hex") });
            response.end(bytes);
            await finished(response, { cleanup: true });
            return;
          }
          const rawSize = request.headers["content-length"];
          const expectedHash = request.headers["x-content-sha256"];
          if (request.headers["content-type"] !== "application/octet-stream" || typeof rawSize !== "string" || !/^\d+$/.test(rawSize)
            || !Number.isSafeInteger(Number(rawSize)) || Number(rawSize) > MAX_FS_TRANSFER_BYTES || typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error("上传需要有效的大小、SHA256 和二进制内容类型，文件不能超过 32 MiB");
          const chunks: Buffer[] = [];
          let size = 0;
          const hash = createHash("sha256");
          for await (const chunk of request) {
            const bytes = Buffer.from(chunk);
            size += bytes.length;
            if (cancelled || size > Number(rawSize) || size > MAX_FS_TRANSFER_BYTES) throw new Error("上传文件大小校验失败或传输已结束");
            chunks.push(bytes);
            hash.update(bytes);
          }
          const sha256 = hash.digest("hex");
          if (size !== Number(rawSize) || sha256 !== expectedHash) throw new Error("上传文件大小或哈希校验失败");
          if (cancelled || response.destroyed) return;
          await backend.upload(target, Buffer.concat(chunks, size), asAid, { overwrite: url.searchParams.get("overwrite") === "true" });
          if (!cancelled && !response.destroyed) json(response, 200, { ok: true, message: `文件已上传（${size} 字节）`, data: { command: "cp", backend: "personal", path: target, direction: "upload", size, sha256 } });
        })(),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { cancelled = true; request.destroy(); reject(new Error("文件传输超时；上传状态可能未知，请先核对远端文件")); }, FS_TRANSFER_TIMEOUT_MS); }),
      ]);
    } catch (error) {
      if (!response.destroyed) {
        if (response.headersSent) response.destroy();
        else json(response, 400, { ok: false, message: error instanceof Error ? error.message : "文件传输失败", ...((error as { code?: unknown }).code ? { data: { code: (error as { code?: unknown }).code } } : {}) });
      }
    } finally { if (timer) clearTimeout(timer); }
  };
}

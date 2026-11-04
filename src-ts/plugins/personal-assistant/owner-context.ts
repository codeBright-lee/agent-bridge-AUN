import { isAbsolute, normalize } from "node:path";
import type { AunFsReader } from "../../plugin";

const AID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$/;

export interface OwnerContext {
  content: string;
  status: "fresh" | "cached" | "stale";
  ageMs: number;
  trust: "reference_only";
}

export interface OwnerContextStore {
  get(): Promise<OwnerContext>;
  refresh(): Promise<OwnerContext>;
}

export interface OwnerContextOptions {
  ownerAid: string;
  path: string;
  ttlMs: number;
  ecPath?: string;
  readAunFile?: AunFsReader;
  sourceAid?: string;
  maxBytes?: number;
  now?: () => number;
}

export function createOwnerContextStore(options: OwnerContextOptions): OwnerContextStore {
  const ownerAid = options.ownerAid;
  const path = options.path;
  const ttlMs = options.ttlMs;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  if (!AID_PATTERN.test(ownerAid)) throw new Error("Owner AID 格式无效");
  if (!isAbsolute(path) || path.includes("\\") || path.includes("\0") || normalize(path) !== path || path === "/") throw new Error("Owner 上下文路径必须是规范绝对路径");
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300_000) throw new Error("Owner 上下文 TTL 无效");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) throw new Error("Owner 上下文大小限制无效");
  const readAunFile = options.readAunFile;
  const now = options.now ?? Date.now;
  let cached: { content: string; loadedAt: number } | undefined;

  async function read(): Promise<OwnerContext> {
    try {
      if (!readAunFile) throw new Error("AUN 文件读取服务不可用，请升级核心和 AUN 插件");
      const content = await readAunFile(ownerAid, path, { maxBytes, timeoutMs: 15_000, ...(options.sourceAid ? { sourceAid: options.sourceAid } : {}) });
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > maxBytes) throw new Error("Owner 上下文内容无效或超限");
      cached = { content, loadedAt: now() };
      return result(cached, "fresh", now);
    } catch (error) {
      if (!cached) throw error;
      return result(cached, "stale", now);
    }
  }

  return {
    async get() {
      if (cached && now() - cached.loadedAt < ttlMs) return result(cached, "cached", now);
      return read();
    },
    refresh: read,
  };
}

function result(cache: { content: string; loadedAt: number }, status: OwnerContext["status"], now: () => number): OwnerContext {
  return { content: cache.content, status, ageMs: Math.max(0, now() - cache.loadedAt), trust: "reference_only" };
}

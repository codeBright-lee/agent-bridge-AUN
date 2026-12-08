import { createHash, randomUUID } from "node:crypto";
import { link, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { request, type IncomingMessage } from "node:http";
import type { CliOutput } from "./cli-commands";
import { FS_TRANSFER_PATH, FS_TRANSFER_TIMEOUT_MS, MAX_FS_TRANSFER_BYTES } from "./plugins/aun/fs-transfer";
import { parseAunFsPath } from "./plugins/aun/fs";

interface TransferOptions { host?: string; token?: string; json?: boolean; timeoutMs?: number; }

class TransferError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

function remotePath(value: string): boolean { return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*:\//.test(value) && !/^[a-zA-Z]:\//.test(value); }

function parseTransfer(args: string[]): { source: string; destination: string; asAid?: string; overwrite: boolean } {
  const argv: string[] = [];
  let asAid: string | undefined;
  let overwrite = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--json") continue;
    if (argument === "--overwrite") { overwrite = true; continue; }
    if (argument === "--as") {
      if (asAid !== undefined || !args[index + 1] || args[index + 1].startsWith("--")) throw new TransferError("--as 参数需要唯一的 AID", 2);
      asAid = args[++index];
    } else if (argument.startsWith("-")) throw new TransferError(`文件传输不支持参数：${argument}`, 2);
    else argv.push(argument);
  }
  if (argv[0] !== "cp" || argv.length !== 3 || remotePath(argv[1]) === remotePath(argv[2])) throw new TransferError("文件传输用法：aba fs cp <本地文件> <AID:/路径> 或 aba fs cp <AID:/路径> <本地文件> [--as AID]", 2);
  try {
    parseAunFsPath(remotePath(argv[1]) ? argv[1] : argv[2]);
    if (asAid !== undefined) parseAunFsPath(`${asAid}:/identity`);
  } catch (error) { throw new TransferError(error instanceof Error ? error.message : "文件传输路径或身份无效", 2); }
  return { source: argv[1], destination: argv[2], asAid, overwrite };
}

export function needsFsTransfer(args: string[]): boolean {
  try { parseTransfer(args); return true; }
  catch { return false; }
}

function transferRequest(port: number, path: string, options: TransferOptions, bytes?: Buffer): Promise<IncomingMessage> {
  let host = options.host ?? "127.0.0.1";
  if (host === "0.0.0.0") host = "127.0.0.1";
  if (host === "::") host = "::1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new TransferError("文件传输仅支持本机 loopback 控制地址", 2);
  return new Promise((resolve, reject) => {
    const token = options.token ?? process.env.AGENT_BRIDGE_TOKEN;
    const req = request({ host, port, path, method: bytes ? "PUT" : "GET", headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(bytes ? { "content-type": "application/octet-stream", "content-length": bytes.length, "x-content-sha256": createHash("sha256").update(bytes).digest("hex") } : {}),
    } }, resolve);
    const timer = setTimeout(() => req.destroy(new TransferError("文件传输超时；上传状态可能未知，请先核对远端文件")), options.timeoutMs ?? FS_TRANSFER_TIMEOUT_MS);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(bytes);
  });
}

async function jsonResponse(response: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 64 * 1024) { response.destroy(); throw new TransferError("文件传输元数据响应超过 64 KiB"); }
    chunks.push(bytes);
  }
  let value: Record<string, any>;
  try { value = JSON.parse(Buffer.concat(chunks, size).toString("utf8")); }
  catch { throw new TransferError("文件传输响应不是有效 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TransferError("文件传输响应格式无效");
  if ((response.statusCode ?? 500) >= 300 || value.ok !== true) throw new TransferError(typeof value.message === "string" ? value.message : typeof value.error === "string" ? value.error : "文件传输失败");
  return value;
}

async function upload(source: string, path: string, port: number, options: TransferOptions): Promise<Record<string, any>> {
  const file = await open(source, "r");
  let bytes: Buffer;
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new TransferError("上传源必须是普通文件", 2);
    if (before.size > MAX_FS_TRANSFER_BYTES) throw new TransferError("文件传输不能超过 32 MiB", 2);
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = await file.read(buffer, size, buffer.length - size, null);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    const after = await file.stat();
    if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new TransferError("上传源文件在读取期间发生变化，请重试");
    bytes = buffer.subarray(0, size);
  } finally { await file.close(); }
  const result = await jsonResponse(await transferRequest(port, path, options, bytes));
  if (result.data?.size !== bytes.length || result.data?.sha256 !== createHash("sha256").update(bytes).digest("hex")) throw new TransferError("上传回执大小或哈希校验失败，请核对远端文件");
  return result;
}

async function download(destination: string, remote: string, path: string, port: number, options: TransferOptions, overwrite: boolean): Promise<Record<string, any>> {
  const response = await transferRequest(port, path, options);
  if ((response.statusCode ?? 500) !== 200) { await jsonResponse(response); throw new TransferError("文件下载响应状态无效"); }
  const expectedSize = Number(response.headers["content-length"]);
  const expectedHash = response.headers["x-content-sha256"];
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > MAX_FS_TRANSFER_BYTES || typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash)) {
    response.destroy();
    throw new TransferError("下载缺少有效的大小或哈希，文件不能超过 32 MiB");
  }
  const temporary = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.tmp`);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(temporary, "wx", 0o600);
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of response) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > expectedSize || size > MAX_FS_TRANSFER_BYTES) throw new TransferError("下载文件大小校验失败");
      hash.update(bytes);
      await file.writeFile(bytes);
    }
    const sha256 = hash.digest("hex");
    if (size !== expectedSize) throw new TransferError("下载文件大小校验失败");
    if (sha256 !== expectedHash) throw new TransferError("下载文件哈希校验失败");
    await file.close();
    file = undefined;
    if (overwrite) await rename(temporary, destination);
    else {
      try { await link(temporary, destination); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new TransferError("下载目标已存在；如需替换请显式使用 --overwrite", 2); throw error; }
    }
    return { ok: true, message: `文件已下载（${size} 字节）`, data: { command: "cp", backend: "personal", path: remote, direction: "download", size, sha256 } };
  } finally {
    response.destroy();
    try { if (file) await file.close(); }
    finally { await rm(temporary, { force: true }); }
  }
}

export async function runFsTransfer(args: string[], port: number, options: TransferOptions = {}): Promise<CliOutput> {
  const json = options.json ?? args.includes("--json");
  try {
    const { source, destination, asAid, overwrite } = parseTransfer(args);
    const uploading = remotePath(destination);
    const remote = uploading ? destination : source;
    const query = new URLSearchParams({ path: remote, ...(asAid ? { as: asAid } : {}), ...(overwrite ? { overwrite: "true" } : {}) });
    const path = `${FS_TRANSFER_PATH}?${query}`;
    const result = uploading ? await upload(source, path, port, options) : await download(destination, remote, path, port, options, overwrite);
    return { exitCode: 0, stdout: `${json ? JSON.stringify(result) : result.message}\n`, stderr: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "文件传输失败";
    const exitCode = error instanceof TransferError ? error.exitCode : 1;
    return { exitCode, stdout: json ? `${JSON.stringify({ ok: false, message })}\n` : "", stderr: json ? "" : `${message}\n` };
  }
}

import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { managementActor, setManagementActor } from "../src-ts/plugin-http-auth";
import type { PluginHttpHandler } from "../src-ts/plugin";

const { createFsTransferHandler, MAX_FS_TRANSFER_BYTES } = require("../src-ts/plugins/aun/fs-transfer") as {
  MAX_FS_TRANSFER_BYTES: number;
  createFsTransferHandler: (backend: { upload(target: string, bytes: Uint8Array, asAid?: string, options?: { overwrite?: boolean }): Promise<unknown>; download(target: string, asAid?: string): Promise<Uint8Array> }, actor: typeof managementActor) => PluginHttpHandler;
};
const { runFsTransfer, needsFsTransfer } = require("../src-ts/fs-transfer") as { needsFsTransfer(args: string[]): boolean; runFsTransfer(args: string[], port: number, options: { json?: boolean; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }> };
const remote = "target.agentid.cn:/docs/file.bin";

test("只将有效的本地与远端 cp 分派到二进制传输", () => {
  for (const args of [
    ["cp", "/tmp/source.bin", remote],
    ["cp", remote, "C:/downloads/file.bin", "--as", "local.agentid.cn", "--overwrite", "--json"],
    ["cp", "./带 空格.bin", remote, "--json"],
  ]) assert.equal(needsFsTransfer(args), true);
  for (const args of [
    ["cat", remote], ["cp", remote, "other.agentid.cn:/file.bin"], ["cp", "./source", "./destination"],
    ["cp", remote], ["cp", remote, "./local", "--unknown"], ["cp", remote, "./local", "--as"],
    ["cp", "invalid:/file", "./local"], ["cp", remote, "./local", "--as", "bad aid"],
  ]) assert.equal(needsFsTransfer(args), false);
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test("本机文件通过独立二进制通道上传，大于命令 JSON 上限仍可传输", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-fs-upload-"));
  const data = Buffer.alloc(1024 * 1024 + 1, 7);
  const seen: unknown[][] = [];
  const handler = createFsTransferHandler({
    async upload(target, bytes, asAid) { seen.push([target, Buffer.from(bytes), asAid]); return { etag: "v1" }; },
    async download() { throw new Error("本测试不下载"); },
  }, managementActor);
  const server = createServer((req, res) => { setManagementActor(req, "local"); void handler(req, res); });
  const port = await listen(server);
  try {
    const source = join(root, "source.bin");
    await writeFile(source, data);
    const result = await runFsTransfer(["cp", source, remote, "--as", "local.agentid.cn"], port, { json: true });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.deepEqual(seen, [[remote, data, "local.agentid.cn"]]);
    const output = JSON.parse(result.stdout);
    assert.equal(output.data.size, data.length);
    assert.equal(output.data.sha256, createHash("sha256").update(data).digest("hex"));
    assert.equal(output.data.backend, "personal");
  } finally { await close(server); await rm(root, { recursive: true, force: true }); }
});

test("下载先校验大小与哈希再提交目标，临时文件不残留", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-fs-download-"));
  const bytes = Buffer.from("正常下载正文");
  const handler = createFsTransferHandler({ async upload() {}, async download(target) { assert.equal(target, remote); return bytes; } }, managementActor);
  const server = createServer((req, res) => { setManagementActor(req, "authenticated"); void handler(req, res); });
  const port = await listen(server);
  try {
    const destination = join(root, "result.bin");
    const result = await runFsTransfer(["cp", remote, destination], port, {});
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(await readFile(destination), bytes);
    assert.deepEqual(await readdir(root), ["result.bin"]);
  } finally { await close(server); await rm(root, { recursive: true, force: true }); }
});

test("下载哈希不匹配保留原目标并清理暂存文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-fs-failed-download-"));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "3", "x-content-sha256": "0".repeat(64) });
    res.end("abc");
  });
  const port = await listen(server);
  try {
    const destination = join(root, "result.bin");
    await writeFile(destination, "原内容");
    const result = await runFsTransfer(["cp", remote, destination], port, {});
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /哈希/);
    assert.equal(await readFile(destination, "utf8"), "原内容");
    assert.deepEqual(await readdir(root), ["result.bin"]);
  } finally { await close(server); await rm(root, { recursive: true, force: true }); }
});

test("下载默认保留现有目标，显式 overwrite 才允许替换", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-fs-overwrite-"));
  const bytes = Buffer.from("新内容");
  const handler = createFsTransferHandler({ async upload() {}, async download() { return bytes; } }, managementActor);
  const server = createServer((req, res) => { setManagementActor(req, "local"); void handler(req, res); });
  const port = await listen(server);
  try {
    const destination = join(root, "result.bin");
    await writeFile(destination, "原内容");
    const rejected = await runFsTransfer(["cp", remote, destination], port, {});
    assert.notEqual(rejected.exitCode, 0);
    assert.equal(await readFile(destination, "utf8"), "原内容");
    const replaced = await runFsTransfer(["cp", remote, destination, "--overwrite"], port, {});
    assert.equal(replaced.exitCode, 0, replaced.stderr);
    assert.deepEqual(await readFile(destination), bytes);
    assert.deepEqual(await readdir(root), ["result.bin"]);
  } finally { await close(server); await rm(root, { recursive: true, force: true }); }
});

test("上传仅通过显式 overwrite 参数请求覆盖", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-fs-upload-overwrite-"));
  const overwrite: Array<boolean | undefined> = [];
  const handler = createFsTransferHandler({ async upload(_target, _bytes, _asAid, options) { overwrite.push(options?.overwrite); }, async download() { return Buffer.alloc(0); } }, managementActor);
  const server = createServer((req, res) => { setManagementActor(req, "local"); void handler(req, res); });
  const port = await listen(server);
  try {
    const source = join(root, "source.bin");
    await writeFile(source, "内容");
    assert.equal((await runFsTransfer(["cp", source, remote], port, {})).exitCode, 0);
    assert.equal((await runFsTransfer(["cp", source, remote, "--overwrite"], port, {})).exitCode, 0);
    assert.deepEqual(overwrite, [false, true]);
  } finally { await close(server); await rm(root, { recursive: true, force: true }); }
});

test("文件传输接口独立校验宿主管理身份", async () => {
  let reads = 0;
  const handler = createFsTransferHandler({ async upload() {}, async download() { reads++; return Buffer.from("ok"); } }, managementActor);
  const server = createServer((req, res) => { void handler(req, res); });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/plugins/aun/fs-transfer?path=${encodeURIComponent(remote)}`);
    assert.equal(response.status, 403);
    assert.equal(reads, 0);
  } finally { await close(server); }
});

test("无效 cp 参数和超大本地文件在上传前拒绝", async () => {
  const result = await runFsTransfer(["cp", remote, "/tmp/out", "--unknown"], 1, {});
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /参数/);
  assert.equal(MAX_FS_TRANSFER_BYTES, 32 * 1024 * 1024);
  const root = await mkdtemp(join(tmpdir(), "mab-fs-oversize-"));
  try {
    const source = join(root, "source.bin");
    const file = await open(source, "w");
    await file.truncate(MAX_FS_TRANSFER_BYTES + 1);
    await file.close();
    const large = await runFsTransfer(["cp", source, remote], 1, {});
    assert.equal(large.exitCode, 2);
    assert.match(large.stderr, /32 MiB/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("下载超时清理暂存文件且不创建目标", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-fs-timeout-"));
  const server = createServer((_req, _res) => {});
  const port = await listen(server);
  try {
    const result = await runFsTransfer(["cp", remote, join(root, "result.bin")], port, { timeoutMs: 50 });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /超时/);
    assert.deepEqual(await readdir(root), []);
  } finally { await close(server); await rm(root, { recursive: true, force: true }); }
});

test("响应已开始但正文停滞时仍有传输总超时", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-fs-body-timeout-"));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "3", "x-content-sha256": createHash("sha256").update("abc").digest("hex") });
    res.flushHeaders();
  });
  const port = await listen(server);
  try {
    const result = await runFsTransfer(["cp", remote, join(root, "result.bin")], port, { timeoutMs: 50 });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(await readdir(root), []);
  } finally { await close(server); await rm(root, { recursive: true, force: true }); }
});

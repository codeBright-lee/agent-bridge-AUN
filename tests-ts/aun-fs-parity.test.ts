import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseAunFsCommand } from "../src-ts/plugins/aun/fs-commands";
import { executeAunFs, readAuthoritativeAunFsBytes } from "../src-ts/plugins/aun/fs";

const owner = "owner.agentid.cn";
const path = `${owner}:/data/directories/v2/contacts.json`;
const objectPath = "/data/directories/v2/contacts.json";
const context = { aid: owner, access: "owner" as const, resolveBackend: () => "personal" as const };
const maxCatBytes = 128 * 1024;

function storedObject(data: Uint8Array) {
  return {
    owner_aid: owner, bucket: "default", object_key: objectPath.slice(1), version: 1,
    content: Buffer.from(data).toString("base64"), size_bytes: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

function clientFor(data: Uint8Array) {
  const reads: Record<string, unknown>[] = [];
  return {
    reads,
    client: { storage: {
      async stat() { return { type: "file", size: data.byteLength, version: 1 }; },
      async readBytes(_path: string, options: Record<string, unknown> = {}) {
        reads.push(options);
        return data.subarray(Number(options.offset), Number(options.offset) + Number(options.limit));
      },
      lowlevel: { async call() { return storedObject(data); } },
    } },
  };
}

test("FS cat 解析读取预算，ls 和 find 保留分页参数", () => {
  assert.deepEqual(parseAunFsCommand(["cat", path, "--authoritative", "--max-bytes", String(maxCatBytes)]).request,
    { command: "cat", path, authoritative: true, maxBytes: maxCatBytes });
  assert.deepEqual(parseAunFsCommand(["ls", `${owner}:/data`, "--page", "2", "--page-size", "8"]).request,
    { command: "ls", path: `${owner}:/data`, page: 2, pageSize: 8 });
  assert.deepEqual(parseAunFsCommand(["find", `${owner}:/data`, "--pattern", "*.json", "--node-type", "file", "--page", "2", "--page-size", "8"]).request,
    { command: "find", path: `${owner}:/data`, name: "*.json", nodeType: "file", page: 2, pageSize: 8 });
  for (const value of ["0", "-1", "1.5", "131073", "NaN"]) {
    assert.throws(() => parseAunFsCommand(["cat", path, "--max-bytes", value]), { code: "INVALID_REQUEST" });
  }
  assert.throws(() => parseAunFsCommand(["stat", path, "--max-bytes", "8"]), { code: "INVALID_REQUEST" });
  assert.throws(() => parseAunFsCommand(["cat", path, "--authoritative", "--token", "read-token"]), { code: "INVALID_REQUEST" });
});

test("普通与 authoritative cat 在预算边界完整返回，超限不截断", async () => {
  const source = new TextEncoder().encode("完整名录");
  for (const authoritative of [false, true]) {
    const { client } = clientFor(source);
    const result = await executeAunFs(client, context, { command: "cat", path, authoritative, maxBytes: source.byteLength });
    assert.equal(result.text, "完整名录");
    await assert.rejects(executeAunFs(client, context, { command: "cat", path, authoritative, maxBytes: source.byteLength - 1 }), { code: "FS_CAT_TOO_LARGE" });
    const large = clientFor(new Uint8Array(maxCatBytes + 1).fill(65));
    await assert.rejects(executeAunFs(large.client, context, { command: "cat", path, authoritative }), { code: "FS_CAT_TOO_LARGE" });
    assert.deepEqual(large.reads, []);
  }
});

test("公开 cat 使用同一预算，超限不返回部分文本", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("完整名录", { status: 200 })) as typeof fetch;
  try {
    const publicContext = { ...context, access: "public" as const };
    assert.equal((await executeAunFs({}, publicContext, { command: "cat", path, maxBytes: 12 })).text, "完整名录");
    await assert.rejects(executeAunFs({}, publicContext, { command: "cat", path, maxBytes: 11 }), { code: "FS_CAT_TOO_LARGE" });
  } finally { globalThis.fetch = originalFetch; }
});

test("结构化 cat 校验预算与 authoritative 授权，不调用 SDK", async () => {
  let calls = 0;
  const client = { storage: { lowlevel: { async call() { calls++; return {}; } }, async stat() { calls++; return {}; } } };
  for (const request of [
    { maxBytes: 0 }, { maxBytes: 1.5 }, { maxBytes: 256 * 1024 + 1 },
    { authoritative: true, token: "read-token" },
  ]) await assert.rejects(executeAunFs(client, context, { command: "cat", path, ...request }), { code: "INVALID_REQUEST" });
  assert.equal(calls, 0);
});

test("authoritative helper 校验读取预算与来源路径，缺失版本和字节数不一致时失败", async () => {
  let calls = 0;
  const data = new TextEncoder().encode("完整对象");
  let response: Record<string, unknown> = storedObject(data);
  const storage = { lowlevel: { async call() { calls++; return response; } } };
  for (const options of [{ owner, maxBytes: -1 }, { owner, maxBytes: Number.NaN }, { owner, maxBytes: 12, token: "read-token" }]) {
    await assert.rejects(readAuthoritativeAunFsBytes(storage, objectPath, options), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(readAuthoritativeAunFsBytes(storage, "data/contacts.json", { owner, maxBytes: 12 }), { code: "INVALID_PATH" });
  assert.equal(calls, 0);
  for (const changed of [{ version: undefined }, { version: 0 }, { version: 1.5 }, { size_bytes: data.byteLength - 1 }]) {
    response = { ...storedObject(data), ...changed };
    await assert.rejects(readAuthoritativeAunFsBytes(storage, objectPath, { owner, maxBytes: data.byteLength }), { code: "INVALID_RESPONSE" });
  }
  // 同一 Base64 编码长度覆盖相邻字节数，仍须按解码后的长度核对预算。
  response = { ...storedObject(Buffer.from("ab")), size_bytes: 1 };
  await assert.rejects(readAuthoritativeAunFsBytes(storage, objectPath, { owner, maxBytes: 1 }), { code: "OUTPUT_LIMIT" });
});

test("cat 严格校验 UTF-8 文本，同时保留二进制摘要", async () => {
  const invalidUtf8 = clientFor(new Uint8Array([0xc3, 0x28]));
  for (const authoritative of [false, true]) {
    const result = await executeAunFs(invalidUtf8.client, context, { command: "cat", path, authoritative });
    assert.equal(result.text, undefined);
    assert.equal(result.binary?.size, 2);
  }
  const binary = clientFor(new Uint8Array([0, 1, 2]));
  assert.equal((await executeAunFs(binary.client, context, { command: "cat", path })).binary?.size, 3);
});

test("个人列表与查询保留 SDK 字段映射，结构化分页结果保留原始元信息", async () => {
  const calls: Array<{ method: string; options: unknown }> = [];
  const page = { items: [{ type: "file", path: objectPath }], page: 2, page_size: 8, total: 9, has_more: false };
  const client = { storage: {
    async list(_path: string, options: unknown) { calls.push({ method: "list", options }); return page; },
    async find(_path: string, options: unknown) { calls.push({ method: "find", options }); return page; },
  } };
  const ls = await executeAunFs(client, context, { command: "ls", path: `${owner}:/data`, page: 2, pageSize: 8 });
  const found = await executeAunFs(client, context, { command: "find", path: `${owner}:/data`, name: "*.json", nodeType: "file", page: 2, pageSize: 8 });
  assert.deepEqual(calls, [
    { method: "list", options: { owner, bucket: "default", page: 2, size: 8 } },
    { method: "find", options: { owner, bucket: "default", name: "*.json", nodeType: "file", page: 2, pageSize: 8 } },
  ]);
  for (const result of [ls, found]) {
    assert.deepEqual(result.items, page.items);
    assert.deepEqual((result as { raw?: unknown }).raw, page);
  }
});

test("group find 使用基线参数名称并保留分页元信息", async () => {
  const group = "group.agentid.cn";
  const page = { nodes: [], page: 2, page_size: 8, total: 8 };
  const calls: unknown[] = [];
  const result = await executeAunFs({ group: { fs: { async find(...args: unknown[]) { calls.push(args); return page; } } } },
    { ...context, resolveBackend: () => "group" as const },
    { command: "find", path: `${group}:/data`, name: "*.json", nodeType: "file", page: 2, pageSize: 8 });
  assert.deepEqual(calls, [[`${group}:/data`, { name: "*.json", pattern: "*.json", type: "file", size: undefined, mtime: undefined, page: 2, page_size: 8 }]]);
  assert.deepEqual((result as { raw?: unknown }).raw, page);
});

test("CLI 默认 128 KiB，内部文件接口可显式保留 256 KiB 完整读取", async () => {
  assert.equal(parseAunFsCommand(["cat", path]).request.maxBytes, maxCatBytes);
  const data = new Uint8Array(256 * 1024).fill(65);
  const { client } = clientFor(data);
  await assert.rejects(executeAunFs(client, context, parseAunFsCommand(["cat", path]).request), { code: "FS_CAT_TOO_LARGE" });
  assert.equal((await executeAunFs(client, context, { command: "cat", path, maxBytes: data.byteLength })).text?.length, data.byteLength);
});

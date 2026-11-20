import assert from "node:assert/strict";
import test from "node:test";

const { executeAunFs, AunFsError, readAunFsBytes, readPublicAunFsBytes } = require("../src-ts/plugins/aun/fs") as {
  executeAunFs: (client: any, context: any, request: any) => Promise<any>;
  readAunFsBytes: (storage: any, path: string, options: any) => Promise<Uint8Array>;
  readPublicAunFsBytes: (aid: string, path: string, maxBytes: number, signal?: AbortSignal) => Promise<Uint8Array>;
  AunFsError: new (...args: any[]) => Error & { code: string; httpStatus?: number; retryAfterMs?: number };
};

const ownerAid = "owner.agentid.cn";
const groupAid = "g-abc123.agentid.cn";
const path = `${ownerAid}:/docs/readme.txt`;

function setup(overrides: { backend?: "personal" | "group"; storage?: Record<string, any>; groupFs?: Record<string, any> } = {}) {
  const calls: Array<{ target: string; method: string; args: unknown[] }> = [];
  const make = (target: string, names: string[], source: Record<string, any> = {}) => ({ ...Object.fromEntries(names.map(method => [method,
      (...args: unknown[]) => {
        calls.push({ target, method, args });
        return Promise.resolve(method === "readBytes" ? new TextEncoder().encode("hello") : method === "list" || method === "find" ? [] : { method });
      }])), ...source });
  const storage = make("storage", ["list", "stat", "lstat", "readBytes", "mkdir", "remove", "setVisibility", "setAcl", "removeAcl", "listAcl", "issueToken", "revokeToken", "listTokens", "find", "df", "mount", "mountVolume", "approveMount", "rejectMount", "unmount", "copy", "rename", "symlink"], overrides.storage);
  storage.lowlevel ??= make("storage", ["createShareLink"]);
  const groupFs = make("group", ["ls", "stat", "lstat", "mkdir", "rm", "setAcl", "removeAcl", "getAcl", "listAcl", "find", "df", "mount", "umount", "cp", "mv"], overrides.groupFs);
  const client = { storage, group: { fs: groupFs } };
  const context = { aid: ownerAid, access: "owner", resolveBackend: (aid: string) => aid === ownerAid ? overrides.backend ?? "personal" : aid === groupAid ? "group" : undefined };
  return { calls, client, context };
}

test("按可信后端解析 AID 路径并分派 stat、lstat、ls", async () => {
  const { calls, client, context } = setup();
  const stat = await executeAunFs(client, context, { command: "stat", path });
  const lstat = await executeAunFs(client, context, { command: "lstat", path });
  const ls = await executeAunFs(client, context, { command: "ls", path });
  assert.deepEqual(calls.map(({ method, args }) => [method, ...args]), [
    ["lstat", "/docs/readme.txt", { owner: ownerAid, bucket: "default" }],
    ["lstat", "/docs/readme.txt", { owner: ownerAid, bucket: "default" }],
    ["list", "/docs/readme.txt", { owner: ownerAid, bucket: "default", page: 1, size: 512 }],
  ]);
  assert.deepEqual(stat, { command: "stat", backend: "personal", path, node: { method: "lstat" } });
  assert.equal(lstat.node && (lstat.node as { method: string }).method, "lstat");
  assert.equal(ls.items?.length, 0);
});

test("cat 返回受限文本并支持 authority 原始读取", async () => {
  const { calls, client, context } = setup({ storage: {
    async stat() { return { type: "file", path: "/docs/readme.txt", contentType: "text/plain", size: 5 }; },
    async readBytes(...args: unknown[]) { calls.push({ target: "storage", method: "readBytes", args }); return new TextEncoder().encode("hello"); },
  } });
  const regular = await executeAunFs(client, context, { command: "cat", path });
  assert.equal(regular.text, "hello");
  assert.equal((calls[0].args[1] as { limit: number }).limit, 64 * 1024);

  const rawCalls: unknown[][] = [];
  const authoritative = setup({ storage: { lowlevel: { async call(...args: unknown[]) { rawCalls.push(args); return { owner_aid: ownerAid, bucket: "default", object_key: "docs/readme.txt", version: 1, content: Buffer.from("world").toString("base64"), size_bytes: 5, sha256: "486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7" }; } } } });
  const result = await executeAunFs(authoritative.client, authoritative.context, { command: "cat", path, authoritative: true });
  assert.equal(result.text, "world");
  assert.deepEqual(rawCalls[0], ["storage.get_object", {
    owner_aid: ownerAid, bucket: "default", object_key: "docs/readme.txt", consistency: "authoritative",
  }]);
});

test("个人 Storage 命令映射到 SDK VFS 方法", async () => {
  const { calls, client, context } = setup();
  const requests = [
    { command: "mkdir", path, parents: true, method: "mkdir", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", parents: true }] },
    { command: "rm", path, recursive: true, method: "remove", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", recursive: true }] },
    { command: "chmod", path, visibility: "public", method: "setVisibility", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", visibility: "public" }] },
    { command: "setfacl", path, granteeAid: "peer.agentid.cn", perms: "r", method: "setAcl", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", granteeAid: "peer.agentid.cn", perms: "r" }] },
    { command: "getfacl", path, method: "listAcl", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default" }] },
    { command: "token", path, action: "issue", method: "issueToken", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default" }] },
    { command: "token", path, action: "revoke", token: "token-value", method: "revokeToken", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", token: "token-value" }] },
    { command: "token", path, action: "ls", method: "listTokens", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default" }] },
    { command: "find", path, name: "*.txt", method: "find", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", name: "*.txt", page: 1, pageSize: 512 }] },
    { command: "df", path, method: "df", args: [{ owner: ownerAid, bucket: "default" }] },
    { command: "link", path, method: "createShareLink", args: [{ owner: ownerAid, bucket: "default", objectKey: "docs/readme.txt" }] },
    { command: "mount", path, source: `${ownerAid}:/shared`, method: "mount", args: [{ owner: ownerAid, path: "/shared" }, { owner: ownerAid, path: "/docs/readme.txt" }, { owner: ownerAid, bucket: "default", sourceOwner: ownerAid }] },
    { command: "approve", path, method: "approveMount", args: [{ owner: ownerAid, path: "/docs/readme.txt" }, { owner: ownerAid, bucket: "default" }] },
    { command: "reject", path, method: "rejectMount", args: [{ owner: ownerAid, path: "/docs/readme.txt" }, { owner: ownerAid, bucket: "default" }] },
    { command: "umount", path, method: "unmount", args: [{ owner: ownerAid, path: "/docs/readme.txt" }, { owner: ownerAid, bucket: "default" }] },
  ];
  for (const { method: _method, args: _args, ...request } of requests) await executeAunFs(client, context, request);
  assert.deepEqual(calls.map(({ method, args }) => [method, ...args]), requests.map(({ method, args }) => [method, ...args]));
});

test("group.fs 使用支持的方法，未支持能力明确返回 UNSUPPORTED", async () => {
  const { calls, client, context } = setup({ backend: "group" });
  const groupPath = `${groupAid}:/docs`;
  const stat = await executeAunFs(client, context, { command: "stat", path: groupPath });
  await executeAunFs(client, context, { command: "mkdir", path: groupPath });
  await executeAunFs(client, context, { command: "rm", path: groupPath });
  await executeAunFs(client, context, { command: "setfacl", path: groupPath, granteeAid: "role:admin" });
  await executeAunFs(client, context, { command: "getfacl", path: groupPath });
  await executeAunFs(client, context, { command: "find", path: groupPath });
  await executeAunFs(client, context, { command: "df", path: groupPath });
  await executeAunFs(client, context, { command: "mount", path: groupPath });
  await executeAunFs(client, context, { command: "umount", path: groupPath });
  assert.equal(stat.backend, "group");
  assert.deepEqual(calls.map(({ method }) => method), ["lstat", "mkdir", "rm", "setAcl", "getAcl", "find", "df", "mount", "umount"]);
  for (const request of [
    { command: "cat", path: groupPath }, { command: "chmod", path: groupPath }, { command: "token", path: groupPath, action: "issue" },
    { command: "link", path: groupPath }, { command: "approve", path: groupPath }, { command: "reject", path: groupPath },
  ]) await assert.rejects(executeAunFs(client, context, request), (error: unknown) => error instanceof AunFsError && error.code === "UNSUPPORTED");
});

test("拒绝未知命令、无效路径、跨后端复制及超出输出预算", async () => {
  const { calls, client, context } = setup({ storage: {
    async list() { return Array.from({ length: 513 }, () => ({})); },
  } });
  await assert.rejects(executeAunFs(client, context, { command: "shell", path }), /未知 FS 子命令/);
  for (const invalid of ["/notes.txt", ":/notes.txt", "owner.agentid.cn:/bad\npath", "owner.agentid.cn:"]) {
    await assert.rejects(executeAunFs(client, context, { command: "stat", path: invalid }), /路径/);
  }
  await assert.rejects(executeAunFs(client, context, { command: "cp", source: path, destination: `${groupAid}:/copy` }), /跨后端复制/);
  await assert.rejects(executeAunFs(client, context, { command: "ls", path }), /列表|输出/);
  assert.deepEqual(calls, []);
});

test("FS 执行器依赖显式 client 与调用上下文，不读取环境变量或启动进程", async () => {
  const { calls, client, context } = setup();
  await executeAunFs(client, context, { command: "stat", path });
  assert.equal(calls[0].target, "storage");
  assert.equal(calls[0].method, "lstat");
});

test("保留 SDK 方法 this，允许根目录并让 stat 默认检查链接本身", async () => {
  const storage = {
    calls: [] as unknown[],
    async lstat(this: { calls: unknown[] }, target: string) { this.calls.push(["lstat", target]); return { type: "symlink" }; },
    async stat(this: { calls: unknown[] }, target: string) { this.calls.push(["stat", target]); return { type: "file" }; },
    async list(this: { calls: unknown[] }, target: string) { this.calls.push(["list", target]); return []; },
  };
  const client = { storage };
  const context = { aid: ownerAid, access: "owner", resolveBackend: () => "personal" as const };
  await executeAunFs(client, context, { command: "stat", path: `${ownerAid}:/link` });
  await executeAunFs(client, context, { command: "stat", path: `${ownerAid}:/link`, followSymlinks: true });
  await executeAunFs(client, context, { command: "ls", path: `${ownerAid}:/` });
  assert.deepEqual(storage.calls, [["lstat", "/link"], ["stat", "/link"], ["list", "/"]]);
});

test("公开读取只访问匿名 HTTPS，不借用已连接 AID 的私有 Storage 权限", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return new Response("public text", { status: 200, headers: { "content-type": "text/plain", "content-length": "11" } });
  }) as typeof fetch;
  try {
    const { calls, client, context } = setup();
    const result = await executeAunFs(client, { ...context, access: "public" }, { command: "cat", path });
    assert.equal(result.text, "public text");
    assert.equal(requests[0].url, `https://${ownerAid}/docs/readme.txt`);
    assert.equal(requests[0].init?.credentials, "omit");
    assert.equal(requests[0].init?.cache, "no-store");
    assert.equal(calls.length, 0);
    await assert.rejects(executeAunFs(client, { ...context, access: "public" }, { command: "ls", path }), /匿名|公开/);
    assert.equal(calls.length, 0);
    await assert.rejects(executeAunFs(client, { ...context, access: "public" }, { command: "cat", path, token: "read-token" }), (error: unknown) => error instanceof AunFsError && error.code === "UNSUPPORTED");
    assert.equal(requests.length, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("公开读取拒绝 HTTP 206 部分响应", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("partial", {
    status: 206,
    headers: { "content-range": "bytes 0-6/100" },
  })) as typeof fetch;
  try {
    const { client, context } = setup();
    await assert.rejects(executeAunFs(client, { ...context, access: "public" }, { command: "cat", path }), /HTTP 206/);
  } finally { globalThis.fetch = originalFetch; }
});

test("公开读取保留限流状态、Retry-After 并支持调用方取消", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("busy", { status: 429, headers: { "retry-after": "3" } })) as typeof fetch;
  try {
    await assert.rejects(readPublicAunFsBytes(ownerAid, "/bridge/desktop-layouts/v1/index.json", 128 * 1024), (error: unknown) => error instanceof AunFsError && error.code === "RATE_LIMITED" && error.httpStatus === 429 && error.retryAfterMs === 3000);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(init?.signal);
      assert.ok(init.signal.aborted);
      throw new DOMException("Aborted", "AbortError");
    }) as typeof fetch;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(readPublicAunFsBytes(ownerAid, "/bridge/desktop-layouts/v1/index.json", 128 * 1024, controller.signal), { name: "AbortError" });
  } finally { globalThis.fetch = originalFetch; }
});

test("公开读取区分可重试的 503 与不可重试的 403", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("busy", { status: 503, headers: { "retry-after": "5" } })) as typeof fetch;
    await assert.rejects(readPublicAunFsBytes(ownerAid, "/bridge/desktop-layouts/v1/index.json", 128 * 1024), (error: unknown) => error instanceof AunFsError && error.code === "UPSTREAM_UNAVAILABLE" && error.httpStatus === 503 && error.retryAfterMs === 5000);
    globalThis.fetch = (async () => new Response("forbidden", { status: 403, headers: { "retry-after": "5" } })) as typeof fetch;
    await assert.rejects(readPublicAunFsBytes(ownerAid, "/bridge/desktop-layouts/v1/index.json", 128 * 1024), (error: unknown) => error instanceof AunFsError && error.code === "ACCESS_DENIED" && error.httpStatus === 403);
  } finally { globalThis.fetch = originalFetch; }
});

test("公开布局读取限制固定目录和文件预算", async () => {
  await assert.rejects(readPublicAunFsBytes(ownerAid, "/docs/private.txt", 1024), (error: unknown) => error instanceof AunFsError && error.code === "INVALID_PATH");
  await assert.rejects(readPublicAunFsBytes(ownerAid, "/bridge/desktop-layouts/v1/index.json", 256 * 1024), (error: unknown) => error instanceof AunFsError && error.code === "INVALID_REQUEST");
});

test("公开读取仅跟随当前 AID 的 Storage 重定向", async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const storageUrl = "https://storage.agentid.cn:9470/owner/default/docs/readme.txt";
  const downloadUrl = "https://storage.agentid.cn:9470/api/storage/download?ticket=public-read";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    if (requests.length === 1) return new Response(null, { status: 302, headers: { location: storageUrl } });
    if (requests.length === 2) return new Response(null, { status: 302, headers: { location: downloadUrl } });
    return new Response("complete", { status: 200 });
  }) as typeof fetch;
  try {
    const { client, context } = setup();
    assert.equal((await executeAunFs(client, { ...context, access: "public" }, { command: "cat", path })).text, "complete");
    assert.deepEqual(requests, [`https://${ownerAid}/docs/readme.txt`, storageUrl, downloadUrl]);
    globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: "https://unrelated.example/docs/readme.txt" } })) as typeof fetch;
    await assert.rejects(executeAunFs(client, { ...context, access: "public" }, { command: "cat", path }), /重定向无效/);
  } finally { globalThis.fetch = originalFetch; }
});

test("authoritative 读取核对对象引用、编码、大小和哈希", async () => {
  const valid = { owner_aid: ownerAid, bucket: "default", object_key: "docs/readme.txt", version: 1, content: Buffer.from("world").toString("base64"), size_bytes: 5, sha256: "486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7" };
  for (const changed of [{ owner_aid: "other.agentid.cn" }, { object_key: "other.txt" }, { content: "invalid" }, { size_bytes: 4 }, { sha256: "0".repeat(64) }]) {
    const { client, context } = setup({ storage: { lowlevel: { async call() { return { ...valid, ...changed }; } } } });
    await assert.rejects(executeAunFs(client, context, { command: "cat", path, authoritative: true }), (error: unknown) => error instanceof AunFsError && error.code === "INVALID_RESPONSE");
  }
});

test("拒绝跨 AID 移动并限制序列化结果大小", async () => {
  const { calls, client, context } = setup({ storage: { async list() { return [{ name: "x", metadata: "x".repeat(1024 * 1024 - 2048) }]; } } });
  await assert.rejects(executeAunFs(client, { ...context, resolveBackend: () => "personal" }, { command: "mv", source: path, destination: "peer.agentid.cn:/moved.txt" }), /跨 AID|跨所有者/);
  await assert.rejects(executeAunFs(client, context, { command: "ls", path }), /输出/);
  assert.deepEqual(calls, []);
});

test("保留 Storage not-found 错误码供上层明确判断", async () => {
  const { client, context } = setup({ storage: { async lstat() { throw Object.assign(new Error("missing"), { code: "ENOENT" }); } } });
  await assert.rejects(executeAunFs(client, context, { command: "stat", path }), (error: unknown) => error instanceof AunFsError && error.code === "NOT_FOUND");
});

test("精确映射 token、ACL 撤销及挂载选项", async () => {
  const { calls, client, context } = setup();
  await executeAunFs(client, context, { command: "token", action: "issue", path, expiresAt: 100, maxReads: 2 });
  await executeAunFs(client, context, { command: "setfacl", action: "remove", path, granteeAid: "peer.agentid.cn" });
  await executeAunFs(client, context, { command: "mount", path, volumeId: "volume-1", readonly: true, expiresAt: 100, requireApproval: true });
  assert.deepEqual(calls, [
    { target: "storage", method: "issueToken", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", expiresAt: 100, maxReads: 2 }] },
    { target: "storage", method: "removeAcl", args: ["/docs/readme.txt", { owner: ownerAid, bucket: "default", granteeAid: "peer.agentid.cn" }] },
    { target: "storage", method: "mountVolume", args: ["volume-1", { owner: ownerAid, path: "/docs/readme.txt" }, { owner: ownerAid, bucket: "default", readonly: true, expiresAt: 100, requireApproval: true }] },
  ]);
  const group = setup();
  await executeAunFs(group.client, group.context, { command: "setfacl", action: "remove", path: `${groupAid}:/docs`, granteeAid: "role:admin" });
  await executeAunFs(group.client, group.context, { command: "mount", path: `${groupAid}:/memberdata/${ownerAid}`, readonly: true, requireApproval: true, sourceBucket: "default", expiresAt: 100, volumeId: "volume-1" });
  assert.deepEqual(group.calls.map(({ method, args }) => [method, ...args]), [
    ["removeAcl", `${groupAid}:/docs`, { granteeAid: "role:admin" }],
    ["mount", `${groupAid}:/memberdata/${ownerAid}`, { readonly: true, require_approval: true, source_bucket: "default", expires_at: 100, volume_id: "volume-1" }],
  ]);
});

test("authoritative 不回退缓存读取；DNS 失败不伪装对象不存在", async () => {
  const { client, context } = setup();
  client.storage.lowlevel = {};
  await assert.rejects(executeAunFs(client, context, { command: "cat", path, authoritative: true }), (error: unknown) => error instanceof AunFsError && error.code === "UNSUPPORTED");
  const unavailable = setup({ storage: { async lstat() { throw Object.assign(new Error("DNS unavailable"), { code: "ENOTFOUND" }); } } });
  await assert.rejects(executeAunFs(unavailable.client, unavailable.context, { command: "stat", path }), (error: unknown) => (error as { code: string }).code === "ENOTFOUND");
});

test("未显式授权的上下文及 SDK 无方法时拒绝执行", async () => {
  const { client, context } = setup();
  await assert.rejects(executeAunFs(client, { ...context, access: undefined }, { command: "mkdir", path }), /授权|上下文/);
  await assert.rejects(executeAunFs({ storage: {} }, context, { command: "stat", path }), (error: unknown) => error instanceof AunFsError && error.code === "UNSUPPORTED");
  await assert.rejects(executeAunFs(client, { ...context, access: "authorized" }, { command: "mkdir", path }), /不允许写操作/);
});

test("普通 Storage 读取按服务内联上限分块且核对完整文件", async () => {
  const source = new TextEncoder().encode("complete file");
  const reads: Array<Record<string, any>> = [];
  const storage = {
    lowlevel: { async getLimits() { return { max_inline_bytes: 4 }; } },
    async stat() { return { type: "file", size: source.byteLength, version: 2 }; },
    async readBytes(_path: string, options: Record<string, any>) { reads.push(options); return source.subarray(options.offset, options.offset + options.limit); },
  };
  const bytes = await readAunFsBytes(storage, "/docs/readme.txt", { owner: ownerAid, maxBytes: 32, expectedSize: source.byteLength, token: "read-token" });
  assert.deepEqual(bytes, source);
  assert.deepEqual(reads.map(({ offset, limit, token }) => ({ offset, limit, token })), [
    { offset: 0, limit: 4, token: "read-token" }, { offset: 4, limit: 4, token: "read-token" }, { offset: 8, limit: 4, token: "read-token" }, { offset: 12, limit: 4, token: "read-token" },
  ]);
  let stats = 0;
  await assert.rejects(readAunFsBytes({ ...storage, async stat() { stats++; return { type: "file", size: source.byteLength, version: stats }; } }, "/docs/readme.txt", { owner: ownerAid, maxBytes: 32 }), /读取期间|版本/);
});

test("跨 AID 读取公开文件不查询对方存储配额，文件读取仍携带原授权", async () => {
  const source = new TextEncoder().encode("公开能力索引");
  const storage = {
    lowlevel: { async getLimits(options?: Record<string, unknown>) {
      if (options?.owner) throw Object.assign(new Error("forbidden"), { code: "EACCES" });
      assert.equal(options, undefined);
      return { max_inline_bytes: 8 };
    } },
    async stat(_path: string, options: Record<string, unknown>) {
      assert.deepEqual(options, { owner: ownerAid, token: "read-token" });
      return { type: "file", size: source.byteLength, version: 1 };
    },
    async readBytes(_path: string, options: Record<string, any>) {
      assert.equal(options.owner, ownerAid);
      assert.equal(options.token, "read-token");
      return source.subarray(options.offset, options.offset + options.limit);
    },
  };
  assert.deepEqual(await readAunFsBytes(storage, "/ability/index.json", { owner: ownerAid, maxBytes: 64, token: "read-token" }), source);
  await assert.rejects(readAunFsBytes({ ...storage, async stat() { throw Object.assign(new Error("forbidden"), { code: "EACCES" }); } }, "/private.txt", { owner: ownerAid, maxBytes: 64 }), { code: "EACCES" });
});

test("文本和二进制超预算明确失败，不返回截断内容", async () => {
  const { client, context } = setup({ storage: {
    async stat() { return { type: "file", size: 256 * 1024 + 1 }; },
  } });
  await assert.rejects(executeAunFs(client, context, { command: "cat", path }), /预算|超过/);
  await assert.rejects(executeAunFs(client, context, { command: "token", action: "issue", path, allowedAids: ["peer.agentid.cn"] }), /不支持 allowedAids/);
});

test("结构化请求校验分页和权限字段，不把无效参数传给 SDK", async () => {
  const { calls, client, context } = setup();
  for (const request of [
    { command: "ls", path, page: 0 },
    { command: "find", path, pageSize: 513 },
    { command: "chmod", path, visibility: "team" },
    { command: "setfacl", path, granteeAid: "peer.agentid.cn", perms: "read" },
    { command: "setfacl", path, perms: "r" },
    { command: "token", path, action: "revoke" },
    { command: "token", path, action: "issue", maxReads: 0 },
  ]) await assert.rejects(executeAunFs(client, context, request), (error: unknown) => error instanceof AunFsError && error.code === "INVALID_REQUEST");
  assert.equal(calls.length, 0);
});

test("列表响应缺少数组时明确失败，并保留 group 分页大小", async () => {
  const malformed = setup({ storage: { async list() { return { total: 1 }; } } });
  await assert.rejects(executeAunFs(malformed.client, malformed.context, { command: "ls", path }), (error: unknown) => error instanceof AunFsError && error.code === "INVALID_RESPONSE");
  const group = setup({ groupFs: { async ls(...args: unknown[]) { group.calls.push({ target: "group", method: "ls", args }); return { items: [] }; } } });
  await executeAunFs(group.client, group.context, { command: "ls", path: `${groupAid}:/docs`, pageSize: 8 });
  assert.deepEqual(group.calls[0].args, [`${groupAid}:/docs`, { page: 1, size: 8 }]);
});

test("分块读取在已知文件末尾停止，不额外消耗一次读取", async () => {
  const source = new TextEncoder().encode("file");
  const reads: Array<Record<string, number>> = [];
  const storage = {
    lowlevel: { async getLimits() { return { max_inline_bytes: 4 }; } },
    async stat() { return { type: "file", size: source.byteLength, version: 1 }; },
    async readBytes(_path: string, options: Record<string, number>) {
      reads.push(options);
      if (options.offset >= source.byteLength) throw new Error("不允许读取文件末尾之后的位置");
      return source.subarray(options.offset, options.offset + options.limit);
    },
  };
  assert.deepEqual(await readAunFsBytes(storage, "/docs/readme.txt", { owner: ownerAid, maxBytes: 4 }), source);
  assert.equal(reads.length, 1);
});

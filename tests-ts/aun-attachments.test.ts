import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunDownloadUrlError, downloadAunAttachment, downloadAunAttachments, parseAunAttachment, prepareAunModelInput, uploadAunAttachments } from "../src-ts/plugins/aun/attachments";

const data = new Uint8Array([1, 2, 3]);
const sha256 = createHash("sha256").update(data).digest("hex");

test("AUN GIF 图片也只交付文件路径，混合附件中的普通文件保持原样", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-model-images-"));
  const gif = { kind: "file" as const, filename: "校园里的三个小学生".repeat(20) + ".gif", contentType: "image/gif", data: new Uint8Array([71, 73, 70, 56, 57, 97]) };
  const file = { kind: "file" as const, filename: "说明.txt", contentType: "text/plain", data };
  try {
    const result = await prepareAunModelInput("请阅读", [gif, file], root);
    assert.deepEqual(result.attachments, [file]);
    const match = /：(".*")$/.exec(result.text);
    assert.ok(match);
    assert.deepEqual(await readFile(JSON.parse(match[1])), Buffer.from(gif.data));
    assert.ok(result.text.includes(gif.filename), "原文件名保留在文字说明中，落盘名不受原文件名长度影响");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 图片落盘失败或请求取消时拒绝模型输入，不回退到内联图片", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-model-images-failure-"));
  const blocked = join(root, "已有文件");
  const image = { kind: "image" as const, filename: "原图.png", contentType: "image/png", data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) };
  try {
    await writeFile(blocked, "保持原样");
    await assert.rejects(prepareAunModelInput("请看图", [image], blocked));
    assert.equal(await readFile(blocked, "utf8"), "保持原样");
    const controller = new AbortController();
    controller.abort(new Error("本轮已取消"));
    await assert.rejects(prepareAunModelInput("请看图", [image], root, controller.signal), /本轮已取消/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 空 MIME 文件引用使用存储类型或通用二进制类型", async () => {
  const ref = parseAunAttachment({ owner_aid: "peer.agentid.cn", object_key: "shared/a.txt", filename: "报告.txt", content_type: "" });
  assert.equal(ref.contentType, undefined);
  for (const type of ["text/plain", ""]) {
    const storage = { async stat() { return { size: 3, content_type: type, sha256 }; }, async readBytes() { return data; } };
    const result = await downloadAunAttachment({ storage }, ref);
    assert.equal(result.contentType, type || "application/octet-stream");
    assert.deepEqual(result.data, data);
  }
});

test("AUN 带参数的 MIME 按媒体类型比较，继续校验类型与哈希", async () => {
  const ref = parseAunAttachment({ owner_aid: "peer.agentid.cn", object_key: "shared/a.txt", filename: "报告.txt", content_type: "Text/Plain; charset=UTF-8" });
  assert.equal(ref.contentType, "text/plain");
  const storage = { async stat() { return { size: 3, content_type: "text/plain; charset=utf-8", sha256 }; }, async readBytes() { return data; } };
  assert.equal((await downloadAunAttachment({ storage }, ref)).contentType, "text/plain");
  storage.stat = async () => ({ size: 3, content_type: "application/pdf", sha256 });
  await assert.rejects(downloadAunAttachment({ storage }, ref), /MIME 类型校验失败/);
  storage.stat = async () => ({ size: 3, content_type: "text/plain", sha256: "0".repeat(64) });
  await assert.rejects(downloadAunAttachment({ storage }, ref), /哈希/);
  for (const content_type of [null, 12, "invalid", "text/plain\r\nX-Injected: yes", "text/*"]) {
    assert.throws(() => parseAunAttachment({ owner_aid: "peer.agentid.cn", object_key: "shared/a.txt", content_type }), /MIME/);
  }
});

test("AUN 入站下载先 stat、限制读取并校验哈希", async () => {
  const calls: string[] = [];
  const storage = {
    async stat(path: string, options: Record<string, unknown>) { calls.push(`stat:${path}:${JSON.stringify(options)}`); return { size_bytes: 3, sha256, content_type: "text/plain" }; },
    async readBytes(path: string, options: Record<string, unknown>) { calls.push(`read:${path}:${JSON.stringify(options)}`); return data; },
  };
  const result = await downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", filename: "报告.txt", contentType: "text/plain", sizeBytes: 3, sha256 });
  assert.deepEqual(result, { kind: "file", data, filename: "报告.txt", contentType: "text/plain" });
  assert.match(calls[0], /peer\.agentid\.cn/);
  assert.match(calls[1], /limit[^0-9]*33554433/);
});

test("AUN 出站上传使用公开标准对象引用，不创建私有分享", async () => {
  const calls: Array<[string, unknown]> = [];
  const storage = {
    async writeBytes(path: string, bytes: Uint8Array, options: Record<string, unknown>) { calls.push(["write", { path, bytes, options }]); return { contentType: "text/plain", size_bytes: 3, sha256 }; },
    lowlevel: { async createShareLink(options: Record<string, unknown>) { calls.push(["share", options]); return { owner_aid: "self.agentid.cn", bucket: "default", object_key: options.objectKey, share_id: "Ab3xK9mZ2q", path_url: `https://self.agentid.cn/${options.objectKey}?t=Ab3xK9mZ2q`, allowed_aids: options.allowedAids }; } },
  };
  const result = await uploadAunAttachments({ storage } as any, "self.agentid.cn", "peer.agentid.cn", [{ kind: "file", data, filename: "报告.txt", contentType: "text/plain" }]);
  assert.deepEqual(result[0], {
    owner_aid: "self.agentid.cn", object_key: (calls.find(([kind]) => kind === "write")?.[1] as any).path.slice(1),
    filename: "报告.txt", content_type: "text/plain", size_bytes: 3, sha256,
  });
  assert.equal((calls.find(([kind]) => kind === "write")?.[1] as any).options.public, true);
  assert.equal((calls.find(([kind]) => kind === "write")?.[1] as any).options.overwrite, true);
  assert.equal(calls.filter(([kind]) => kind === "share").length, 0);
});

test("AUN 视频上传遵循 EvolCore 标准对象引用，不创建私有分享", async () => {
  const writes: any[] = [];
  const storage = {
    async writeBytes(path: string, bytes: Uint8Array, options: Record<string, unknown>) { writes.push({ path, bytes, options }); return { contentType: "video/mp4", size_bytes: 3, sha256 }; },
    lowlevel: { async createShareLink() { throw new Error("标准视频附件不应创建私有分享"); } },
  };
  const result = await uploadAunAttachments({ storage } as any, "self.agentid.cn", "peer.agentid.cn", [{ kind: "file", data, filename: "视频.mp4", contentType: "VIDEO/MP4" }]);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].options, { contentType: "video/mp4", public: true, overwrite: true });
  assert.deepEqual(result, [{ owner_aid: "self.agentid.cn", object_key: writes[0].path.slice(1), filename: "视频.mp4", content_type: "video/mp4", size_bytes: 3, sha256 }]);
});

test("AUN 标准附件上传失败时不会创建分享", async () => {
  let shareCalls = 0;
  const storage = {
    async writeBytes() { throw new Error("存储不可用"); },
    lowlevel: { async createShareLink() { shareCalls++; throw new Error("不应创建分享"); } },
  };
  await assert.rejects(() => uploadAunAttachments({ storage } as any, "self.agentid.cn", "peer.agentid.cn", [{ kind: "file", data, filename: "a.txt", contentType: "text/plain" }]), /上传 AUN FS 文件/);
  assert.equal(shareCalls, 0);
});

test("AUN 元数据与正文的哈希不符时拒绝入站附件", async () => {
  const storage = { async stat() { return { size: 3, sha256: "0".repeat(64), contentType: "text/plain", type: "file" }; }, async readBytes() { return data; } };
  await assert.rejects(() => downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", filename: "a.txt", contentType: "text/plain" }), /哈希/);
});

test("AUN 入站附件拒绝越界路径和过大元数据，读取前失败", async () => {
  let reads = 0;
  const storage = { async stat() { return { size: 32 * 1024 * 1024 + 1 }; }, async readBytes() { reads++; return data; } };
  const ref = { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "../private", filename: "a.txt", contentType: "text/plain" };
  await assert.rejects(() => downloadAunAttachment({ storage } as any, ref), /引用|路径/);
  assert.equal(reads, 0);
});

test("AUN 标准附件拒绝上传结果中的错配对象或哈希", async () => {
  for (const metadata of [{ owner_aid: "other.agentid.cn" }, { object_key: "shared/other.txt" }, { sha256: "0".repeat(64) }]) {
    const client = { storage: { async writeBytes() { return { size: 3, sha256, contentType: "text/plain", ...metadata }; } } };
    await assert.rejects(() => uploadAunAttachments(client as any, "self.agentid.cn", "peer.agentid.cn", [{ kind: "file", data, filename: "a.txt", contentType: "text/plain" }]), /引用|哈希/);
  }
});

test("AUN 通用图片类型按普通文件传入", async () => {
  const storage = { async stat() { return { size: 3 }; }, async readBytes() { return data; } };
  const item = await downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.gif", filename: "a.gif", contentType: "image/gif" });
  assert.equal(item.kind, "file");
});

test("AUN 受限分享通过 SDK getByShare 读取内联附件，不调用 private stat", async () => {
  const shares: string[] = [];
  const storage = {
    async stat() { throw new Error("私有分享不能 stat"); }, async readBytes() { throw new Error("私有分享不能 readBytes"); },
    lowlevel: { async getByShare(options: { shareId: string }) { shares.push(options.shareId); return { content: Buffer.from(data).toString("base64"), object_key: "shared/a.txt", path: "/shared/a.txt", size_bytes: 3, content_type: "text/plain", sha256 }; } },
  };
  const result = await downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "报告.txt", contentType: "text/plain", sizeBytes: 3, sha256 });
  assert.deepEqual(shares, ["Ab3xK9mZ2q"]);
  assert.deepEqual(result.data, data);
});

test("AUN 分享返回其他对象或错误 Base64 时拒绝", async () => {
  const ref = { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt", contentType: "text/plain" };
  for (const payload of [
    { object_key: "shared/b.txt", content: "AQID" },
    { object_key: "shared/a.txt", content: "!!!!" },
  ]) {
    const storage = { lowlevel: { async getByShare() { return { size_bytes: 3, ...payload }; } } };
    await assert.rejects(() => downloadAunAttachment({ storage } as any, ref), /引用|Base64/);
  }
});

test("AUN 批量下载在读字节前拒绝数量和总量越界", async () => {
  let reads = 0;
  const storage = { async stat() { return { size: 32 * 1024 * 1024 }; }, async readBytes() { reads++; return data; } };
  const ref = { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", filename: "a.txt" };
  await assert.rejects(() => downloadAunAttachments({ storage } as any, Array(9).fill(ref)), /8/);
  await assert.rejects(() => downloadAunAttachments({ storage } as any, Array(3).fill(ref)), /64/);
  assert.equal(reads, 0);
});

test("AUN 引用拒绝非 HTTPS、userinfo、端口和错配对象的 URL", () => {
  for (const url of [
    "http://peer.agentid.cn/shared/a.txt?t=Ab3xK9mZ2q",
    "https://user@peer.agentid.cn/shared/a.txt?t=Ab3xK9mZ2q",
    "https://peer.agentid.cn:8443/shared/a.txt?t=Ab3xK9mZ2q",
    "https://peer.agentid.cn/shared/b.txt?t=Ab3xK9mZ2q",
    "https://peer.agentid.cn/shared/a.txt?t=one&t=two",
  ]) assert.throws(() => parseAunAttachment({ owner_aid: "peer.agentid.cn", object_key: "shared/a.txt", filename: "a.txt", url }), /引用|链接|令牌/);
});

test("AUN 分享大对象只下载 SDK 票据且限流校验完整性", async () => {
  const fetchOriginal = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url, options) => { urls.push(String(url)); assert.equal(options?.redirect, "manual"); assert.equal(options?.headers, undefined); return new Response(data); }) as typeof fetch;
  try {
    const storage = { lowlevel: { async getByShare() { return { object_key: "shared/a.txt", size_bytes: 3, content_type: "text/plain", sha256, download_url: "https://storage.agentid.cn/download?signed=test" }; } } };
    const result = await downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt" });
    assert.deepEqual(result.data, data);
    assert.equal(urls.length, 1);
    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3, 4]))) as typeof fetch;
    await assert.rejects(() => downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt" }), /大小/);
  } finally { globalThis.fetch = fetchOriginal; }
});

test("AUN 拒绝 SDK 返回的非 HTTPS、本机和带凭据下载地址", async () => {
  for (const download_url of ["http://storage.agentid.cn/a", "https://localhost/a", "https://127.0.0.1/a", "https://user@storage.agentid.cn/a"]) {
    const storage = { lowlevel: { async getByShare() { return { object_key: "shared/a.txt", size_bytes: 3, download_url }; } } };
    await assert.rejects(() => downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt" }), /下载地址/);
  }
});

test("AUN 下载地址拒绝时保留脱敏诊断信息", async () => {
  const storage = { lowlevel: { async getByShare() { return { object_key: "shared/a.txt", size_bytes: 3, download_url: "https://storage.agentid.cn:8443/a?secret=hidden" }; } } };
  await assert.rejects(
    () => downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt" }),
    (error: unknown) => error instanceof AunDownloadUrlError && error.message === "AUN 下载地址无效" && error.diagnostic.hostname === "storage.agentid.cn" && error.diagnostic.port === "8443" && error.diagnostic.reason === "端口",
  );
});

test("AUN SDK inline range 上限错误使用下载票据", async () => {
  const original = globalThis.fetch;
  let tickets = 0;
  globalThis.fetch = (async () => new Response(data)) as typeof fetch;
  try {
    const storage = {
      async stat() { return { size: 3, sha256 }; },
      async readBytes() { throw new Error("RPC response failed: method=storage.get_object, error=range exceeds inline limit 65536 bytes"); },
      lowlevel: { async createDownloadTicket() { tickets++; return { download_url: "https://storage.agentid.cn/download?signed=test", sha256 }; } },
    };
    const ref = { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", filename: "a.txt" };
    assert.deepEqual((await downloadAunAttachment({ storage } as any, ref)).data, data);
    assert.equal(tickets, 1);
  } finally { globalThis.fetch = original; }
});

test("AUN 公开大对象仅在 inline 限制时使用 SDK 下载票据", async () => {
  const original = globalThis.fetch;
  let tickets = 0;
  globalThis.fetch = (async () => new Response(data)) as typeof fetch;
  try {
    const storage = {
      async stat() { return { size: 3, sha256 }; },
      async readBytes() { throw Object.assign(new Error("inline limit"), { code: "EINLINE_LIMIT" }); },
      lowlevel: { async createDownloadTicket() { tickets++; return { download_url: "https://storage.agentid.cn/download?signed=test", sha256 }; } },
    };
    const ref = { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", filename: "a.txt" };
    assert.deepEqual((await downloadAunAttachment({ storage } as any, ref)).data, data);
    assert.equal(tickets, 1);
    storage.readBytes = async () => { throw Object.assign(new Error("forbidden"), { code: "EACCES" }); };
    await assert.rejects(() => downloadAunAttachment({ storage } as any, ref), /forbidden/);
    assert.equal(tickets, 1);
  } finally { globalThis.fetch = original; }
});

test("AUN 下载票据允许有限的 HTTPS AID 重定向", async () => {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; redirect?: RequestRedirect; signal?: AbortSignal | null }> = [];
  let cancelled = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input); requests.push({ url, redirect: init?.redirect, signal: init?.signal });
    assert.equal(init?.headers, undefined);
    if (requests.length === 1) return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 302, headers: { location: "https://storage.agentid.cn:9470/blob?t=short" } });
    return new Response(data);
  }) as typeof fetch;
  try {
    const storage = { lowlevel: { async getByShare() { return { object_key: "shared/a.txt", size_bytes: 3, content_type: "text/plain", sha256, download_url: "https://peer.agentid.cn/shared/a.txt?t=share" }; } } };
    const result = await downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt" });
    assert.deepEqual(result.data, data);
    assert.deepEqual(requests.map((item) => item.redirect), ["manual", "manual"]);
    assert.deepEqual(requests.map((item) => item.url), ["https://peer.agentid.cn/shared/a.txt?t=share", "https://storage.agentid.cn:9470/blob?t=short"]);
    assert.equal(requests[0].signal, requests[1].signal);
    assert.equal(cancelled, 1);
  } finally { globalThis.fetch = original; }
});

test("AUN 每跳拒绝危险下载地址并释放重定向响应", async () => {
  const original = globalThis.fetch;
  const storage = { lowlevel: { async getByShare() { return { object_key: "shared/a.txt", size_bytes: 3, download_url: "https://peer.agentid.cn/shared/a.txt?t=share" }; } } };
  try {
    for (const location of ["http://storage.agentid.cn/a", "https://localhost/a", "https://127.0.0.1/a", "https://10.0.0.1/a", "https://user:password@storage.agentid.cn/a", "https://storage.agentid.cn:8443/a"]) {
      let calls = 0;
      let cancelled = 0;
      globalThis.fetch = (async () => { calls++; return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 302, headers: { location } }); }) as typeof fetch;
      await assert.rejects(() => downloadAunAttachment({ storage } as any, { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt" }), /下载地址/);
      assert.equal(calls, 1);
      assert.equal(cancelled, 1);
    }
  } finally { globalThis.fetch = original; }
});

test("AUN 下载票据最多跟随三次跳转，相对地址不复制旧查询参数", async () => {
  const original = globalThis.fetch;
  const storage = { lowlevel: { async getByShare() { return { object_key: "shared/a.txt", size_bytes: 3, download_url: "https://peer.agentid.cn/shared/a.txt?t=share" }; } } };
  const ref = { ownerAid: "peer.agentid.cn", bucket: "default", objectKey: "shared/a.txt", token: "Ab3xK9mZ2q", filename: "a.txt" };
  try {
    const urls: string[] = [];
    globalThis.fetch = (async (input) => { urls.push(String(input)); return urls.length <= 3 ? new Response(null, { status: 307, headers: { location: `/next-${urls.length}` } }) : new Response(data); }) as typeof fetch;
    assert.deepEqual((await downloadAunAttachment({ storage } as any, ref)).data, data);
    assert.deepEqual(urls, ["https://peer.agentid.cn/shared/a.txt?t=share", "https://peer.agentid.cn/next-1", "https://peer.agentid.cn/next-2", "https://peer.agentid.cn/next-3"]);
    let calls = 0;
    let cancelled = 0;
    globalThis.fetch = (async () => { calls++; return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 308, headers: { location: "/loop" } }); }) as typeof fetch;
    await assert.rejects(() => downloadAunAttachment({ storage } as any, ref), /重定向.*过多|跳转.*过多/);
    assert.equal(calls, 4);
    assert.equal(cancelled, 4);
  } finally { globalThis.fetch = original; }
});

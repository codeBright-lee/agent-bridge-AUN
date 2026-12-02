import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DesktopLayoutSynchronizer, type LayoutPublicReader } from "../src-ts/desktop-layouts/sync";
import { sha256, type LayoutIdentity, type LayoutIndex } from "../src-ts/desktop-layouts/profile";

const publisherAid = "lihui7.agentid.cn";
const identity: LayoutIdentity = { pluginId: "qwenwork", desktopVersion: "2.1.0-26111801", platform: "win32", channel: "stable", language: "zh-CN" };
const tempRoot = process.env.TMPDIR;
assert.ok(tempRoot, "测试临时目录必须由当前会话 TMPDIR 提供");

function profileBytes(overrides: Record<string, unknown> = {}): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    schema: "agent-bridge.desktop-layout.v1", publisher_aid: publisherAid, identity, revision: 1,
    min_plugin_version: "1.0.0", controls: { input: { attributes: { role: "textbox" } } }, ...overrides,
  }));
}

function indexBytes(profile: Uint8Array, status: "published" | "revoked" = "published"): Uint8Array {
  const entry = {
    identity, path: `/qwenwork/${identity.desktopVersion}/r1/layout.json`, revision: 1,
    sha256: sha256(profile), size_bytes: profile.byteLength, min_plugin_version: "1.0.0", status, compatible_versions: [],
  };
  const index: LayoutIndex = { schema: "agent-bridge.desktop-layout-index.v1", publisher_aid: publisherAid, revision: 1, entries: [entry], policies: [] };
  return new TextEncoder().encode(JSON.stringify(index));
}

async function fixture(readPublic: LayoutPublicReader, now: () => number = () => 10_000) {
  const root = await mkdtemp(join(tempRoot!, "desktop-layout-sync-"));
  const dataDir = join(root, "plugin-data");
  await mkdir(dataDir);
  const sync = new DesktopLayoutSynchronizer({ dataDir, publisherAid, readPublic, now, random: () => 0.5 });
  return { root, dataDir, sync, async close() { sync.cancelAll(); await rm(root, { recursive: true, force: true }); } };
}

test("首次同步核验索引与 profile，后续命中持久缓存", async () => {
  const profile = profileBytes();
  const index = indexBytes(profile);
  const calls: string[] = [];
  const f = await fixture(async (_aid, path) => { calls.push(path); return path.endsWith("index.json") ? index : profile; });
  try {
    const first = await f.sync.resolve(identity);
    assert.equal(first.status, "synced");
    assert.equal(first.candidates.length, 1);
    assert.equal(first.candidates[0].source, "network");
    assert.equal(first.candidates[0].sha256, sha256(profile));
    assert.deepEqual(calls, ["/bridge/desktop-layouts/v1/index.json", `/bridge/desktop-layouts/v1${JSON.parse(Buffer.from(index).toString("utf8")).entries[0].path}`]);

    const second = await f.sync.resolve(identity);
    assert.equal(second.status, "cached");
    assert.equal(second.candidates[0].source, "cache");
    assert.equal(calls.length, 2, "五分钟窗口内不得重复请求索引或 profile");
    assert.equal((await readdir(join(f.dataDir, "desktop-layouts"))).filter(name => name.endsWith(".tmp")).length, 0);
  } finally { await f.close(); }
});

test("同一身份的并发同步只发出一组索引与 profile 请求", async () => {
  const profile = profileBytes();
  const index = indexBytes(profile);
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(async (_aid, path) => { calls.push(path); await gate; return path.endsWith("index.json") ? index : profile; });
  try {
    const pending = [f.sync.resolve(identity), f.sync.resolve(identity), f.sync.resolve(identity)];
    release();
    const results = await Promise.all(pending);
    assert.ok(results.every(result => result.candidates.length === 1));
    assert.equal(calls.length, 2);
  } finally { await f.close(); }
});

test("429 退避状态跨重启保留且 Retry-After 不越过固定一小时预算", async () => {
  let now = 0;
  let calls = 0;
  let retryAfterMs = 3_599_000;
  const reader: LayoutPublicReader = async () => {
    calls++;
    throw Object.assign(new Error("限流"), { code: "RATE_LIMITED", httpStatus: 429, retryAfterMs });
  };
  const f = await fixture(reader, () => now);
  try {
    const first = await f.sync.resolve(identity);
    assert.equal(first.status, "sync-pending");
    assert.equal(first.retry?.firstFailureAt, 0);
    assert.equal(first.retry?.deadlineAt, 3_600_000);
    assert.equal(first.retry?.nextAttemptAt, 3_599_000);
    await f.sync.cancelAll();

    now = 3_598_999;
    const restarted = new DesktopLayoutSynchronizer({ dataDir: f.dataDir, publisherAid, readPublic: reader, now: () => now, random: () => 0.5 });
    assert.equal((await restarted.resolve(identity)).status, "retry-wait");
    assert.equal(calls, 1, "重启与轮询不能提前重试或重置预算");

    now = 3_599_000;
    retryAfterMs = 5_000;
    const finalAttempt = await restarted.resolve(identity);
    assert.equal(calls, 2);
    assert.equal(finalAttempt.retry?.firstFailureAt, 0);
    assert.equal(finalAttempt.retry?.deadlineAt, 3_600_000);
    assert.equal(finalAttempt.retry?.nextAttemptAt, 3_600_000);
    now = 3_600_000;
    assert.equal((await restarted.resolve(identity)).errorCode, "LAYOUT_PROFILE_SYNC_TIMEOUT");
    assert.equal(calls, 2, "预算到期后普通请求不新建重试窗口");
  } finally { await f.close(); }
});

test("错误布局哈希是永久文件错误，普通请求和重启不重新下载相同修订", async () => {
  const bytes = profileBytes(), index = indexBytes(bytes);
  let reads = 0, now = 10_000;
  const reader: LayoutPublicReader = async (_aid, path) => { if (path.endsWith("index.json")) return index; reads++; return profileBytes({ revision: 2 }); };
  const f = await fixture(reader, () => now);
  try {
    const result = await f.sync.resolve(identity);
    assert.equal(result.errorCode, "LAYOUT_PROFILE_INVALID");
    assert.equal(result.retry, undefined); assert.equal(reads, 1);
    const restarted = new DesktopLayoutSynchronizer({ dataDir: f.dataDir, publisherAid, readPublic: reader, now: () => now });
    await restarted.resolve(identity);
    now += 300_000; await restarted.resolve(identity);
    assert.equal(reads, 1);
    await restarted.retry(identity); assert.equal(reads, 2);
  } finally { await f.close(); }
});

test("非法索引不建立网络重试预算，正常五分钟刷新前不重复读取", async () => {
  let reads = 0;
  const f = await fixture(async () => { reads++; return new TextEncoder().encode(JSON.stringify({ schema: "未知格式" })); });
  try {
    const result = await f.sync.resolve(identity);
    assert.equal(result.errorCode, "LAYOUT_INDEX_INVALID"); assert.equal(result.retry, undefined);
    await f.sync.resolve(identity); assert.equal(reads, 1);
  } finally { await f.close(); }
});

test("刷新索引发现布局已撤销后不再返回本地 profile", async () => {
  const profile = profileBytes();
  let index = indexBytes(profile);
  let now = 10_000;
  const f = await fixture(async (_aid, path) => path.endsWith("index.json") ? index : profile, () => now);
  try {
    assert.equal((await f.sync.resolve(identity)).candidates.length, 1);
    index = indexBytes(profile, "revoked");
    now += 5 * 60_000;
    const refreshed = await f.sync.resolve(identity);
    assert.equal(refreshed.status, "not-found");
    assert.deepEqual(refreshed.candidates, []);
  } finally { await f.close(); }
});

test("缓存内容损坏会隔离本文件，重新从有效来源核验后再恢复", async () => {
  const profile = profileBytes();
  const index = indexBytes(profile);
  const f = await fixture(async (_aid, path) => path.endsWith("index.json") ? index : profile);
  try {
    await f.sync.resolve(identity);
    const key = sha256(new TextEncoder().encode(JSON.stringify({ publisherAid, identity })));
    const cache = join(f.dataDir, "desktop-layouts", `${key}.profile-${sha256(profile)}.json`);
    await writeFile(cache, "损坏缓存");
    const recovered = await f.sync.retry(identity);
    assert.equal(recovered.status, "synced");
    assert.equal(recovered.candidates[0].source, "network");
    assert.ok((await readdir(join(f.dataDir, "desktop-layouts"))).some(name => name.startsWith(".corrupt-")));
    assert.deepEqual(new Uint8Array(await readFile(cache)), profile);
  } finally { await f.close(); }
});

test("缓存中的符号链接会被隔离，不跟随写入专用目录之外", async () => {
  const profile = profileBytes();
  const index = indexBytes(profile);
  const calls: string[] = [];
  const f = await fixture(async (_aid, path) => { calls.push(path); return path.endsWith("index.json") ? index : profile; });
  try {
    await f.sync.resolve(identity);
    const key = sha256(new TextEncoder().encode(JSON.stringify({ publisherAid, identity })));
    const cache = join(f.dataDir, "desktop-layouts", `${key}.profile-${sha256(profile)}.json`);
    const outside = join(f.root, "outside.json");
    await writeFile(outside, "外部文件");
    await rm(cache);
    await symlink(outside, cache);
    const result = await f.sync.resolve(identity);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].source, "network");
    assert.equal(String(await readFile(outside)), "外部文件");
    assert.ok((await readdir(join(f.dataDir, "desktop-layouts"))).some(name => name.startsWith(".corrupt-")));
    assert.ok(calls.length >= 4, "隔离损坏链接后需从公开来源重新核验");
  } finally { await f.close(); }
});

test("调用方取消最后一个等待者时中止底层公开读取", async () => {
  let observedSignal: AbortSignal | undefined;
  let started!: () => void;
  const readerStarted = new Promise<void>(resolve => { started = resolve; });
  const reader: LayoutPublicReader = async (_aid, _path, _size, signal) => {
    observedSignal = signal;
    started();
    return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const f = await fixture(reader);
  try {
    const controller = new AbortController();
    const pending = f.sync.resolve(identity, controller.signal);
    await readerStarted;
    controller.abort(new DOMException("测试取消", "AbortError"));
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(observedSignal?.aborted, true);
  } finally { await f.close(); }
});

test("同步剩余预算限制单次读取，忽略取消的读取也不会占住同步任务", async () => {
  let now = 0, calls = 0;
  const f = await fixture(async () => {
    if (++calls === 1) throw Object.assign(new Error("临时不可用"), { code: "UPSTREAM_UNAVAILABLE" });
    return new Promise(() => undefined);
  }, () => now);
  const keepAlive = setTimeout(() => undefined, 1000);
  try {
    const first = await f.sync.resolve(identity);
    now = first.retry!.deadlineAt - 20;
    const result = await f.sync.resolve(identity);
    assert.equal(result.errorCode, "TIMEOUT");
    assert.equal(result.retry?.deadlineAt, first.retry?.deadlineAt);
    assert.equal(calls, 2);
  } finally { clearTimeout(keepAlive); await f.close(); }
});

import assert from "node:assert/strict";
import test from "node:test";
import fs = require("node:fs/promises");
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";

async function windowsStore(t: any) {
  const directory = await fs.mkdtemp(join(tmpdir(), "aun-thread-write-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(async () => { Object.defineProperty(process, "platform", platform); await fs.rm(directory, { recursive: true, force: true }); });
  return new AunThreadStore(join(directory, "threads.json"));
}

test("Windows 话题文件短暂占用时只重试原子替换，不重放事务操作", async t => {
  const store = await windowsStore(t), rename = fs.rename;
  let attempts = 0, operations = 0;
  t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (++attempts <= 2) throw Object.assign(new Error("文件被短暂占用"), { code: "EPERM" });
    return rename(...args);
  });
  await store.transaction(file => { operations++; file.receipts.push({ key: "one", hash: "one", result: "已保存" }); });
  assert.equal(attempts, 3); assert.equal(operations, 1);
  assert.equal((await store.read()).receipts.length, 1);
});

test("Windows 话题文件占用超过原重试窗口后恢复时只提交一次事务", async t => {
  const store = await windowsStore(t), rename = fs.rename;
  let attempts = 0, operations = 0;
  t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (++attempts <= 6) throw Object.assign(new Error("文件仍被短暂占用"), { code: "EPERM" });
    return rename(...args);
  });
  await store.transaction(file => { operations++; file.receipts.push({ key: "recovered", hash: "recovered", result: "已保存" }); });
  assert.equal(attempts, 7); assert.equal(operations, 1);
  assert.deepEqual((await store.read()).receipts.map(item => item.key), ["recovered"]);
});

test("话题文件持续被占用时保留旧提交并返回具体存储错误", async t => {
  const store = await windowsStore(t);
  await store.transaction(file => { file.receipts.push({ key: "old", hash: "old", result: "旧数据" }); });
  let attempts = 0;
  t.mock.method(fs, "rename", async () => { attempts++; throw Object.assign(new Error("文件仍被占用"), { code: "EPERM" }); });
  await assert.rejects(store.transaction(file => { file.receipts.push({ key: "new", hash: "new", result: "新数据" }); }), /THREAD_STORE_WRITE_BUSY.*EPERM/);
  assert.equal(attempts, 12);
  assert.deepEqual((await store.read()).receipts.map(item => item.key), ["old"]);
});

test("话题文件重试前重新检查取消状态，避免过期任务提交", async t => {
  const store = await windowsStore(t);
  let attempts = 0;
  t.mock.method(fs, "rename", async () => { attempts++; throw Object.assign(new Error("被占用"), { code: "EBUSY" }); });
  await assert.rejects(store.transaction(() => {}, () => { if (attempts) throw new Error("调用已经取消"); }), /调用已经取消/);
  assert.equal(attempts, 1); assert.equal((await store.read()).receipts.length, 0);
});

test("同步身份核验复用同一文件修订，更新、替换、删除或损坏后不沿用旧映射", async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), "aun-thread-identity-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new AunThreadStore(join(directory, "threads.json"));
  const threadId = "thread-00000000-0000-4000-8000-000000000001";
  await store.transaction(file => file.records.push({ self: "self.agentid.cn", peer: "peer.agentid.cn", threadId, sessionId: "logical", name: "验收", nameUpdatedAt: 0, label: null, topicStatus: "active", createdAt: 0, lastActiveAt: 0, generation: 0, deleted: false, summaries: [], messages: [], nativeTask: { agentPlugin: "codex-tunnel", association: "binding", state: "ready", sessionId: "native" } }));
  const original = fs.readFile; let reads = 0;
  const spy = t.mock.method(fs, "readFile", async (...args: any[]) => { reads++; return (original as any)(...args); });
  const identity = () => store.readIdentity("self.agentid.cn", "peer.agentid.cn", threadId);
  const results = await Promise.all(Array.from({ length: 100 }, identity));
  assert.equal(reads, 1, "并发核验同一文件修订只解码一次历史");
  const first = results[0]; assert.ok(first?.nativeTask);
  assert.equal(first.nativeTask.sessionId, "native");
  assert.equal(Object.hasOwn(first, "messages"), false, "身份快照不携带聊天正文");
  first.nativeTask.sessionId = "mutated";
  assert.equal((await identity())?.nativeTask?.sessionId, "native", "返回对象不可污染快照");
  assert.equal(await store.readIdentity("self.agentid.cn", "other.agentid.cn", threadId), undefined);
  await store.transaction(file => { file.records[0].generation++; file.records[0].deleted = true; });
  assert.equal((await identity())?.deleted, true);
  assert.equal((await identity())?.generation, 1);
  const external = new AunThreadStore(store.path);
  await external.transaction(file => { file.records[0].nativeTask!.sessionId = "native-new"; });
  assert.equal((await identity())?.nativeTask?.sessionId, "native-new", "其它存储实例的原子替换必须立即可见");
  await external.transaction(file => { file.records[0].generation++; });
  const originalRead = store.read.bind(store);
  let replaceDuringRead = true;
  const reading = t.mock.method(store, "read", async () => {
    const before = await originalRead();
    if (replaceDuringRead) {
      replaceDuringRead = false;
      await external.transaction(file => { file.records[0].generation++; file.records[0].nativeTask!.sessionId = "during-read"; });
    }
    return before;
  });
  assert.equal((await identity())?.nativeTask?.sessionId, "during-read", "已发现原子替换后丢弃读到的旧身份");
  reading.mock.restore();
  await external.transaction(file => { file.records[0].generation++; });
  const deleting = t.mock.method(store, "read", async () => { const before = await originalRead(); await fs.rm(store.path); return before; });
  assert.equal(await identity(), undefined, "读取过程中删除话题文件必须立即拒绝旧身份");
  deleting.mock.restore();
  await fs.writeFile(store.path, "{}");
  await assert.rejects(identity(), /话题存储不可读/);
  await fs.rm(store.path);
  assert.equal(await identity(), undefined, "文件删除后不保留旧身份");
  spy.mock.restore();
});

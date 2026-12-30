import assert from "node:assert/strict";
import test from "node:test";
import fs = require("node:fs/promises");
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";
import type { ThreadRecord, ThreadFile } from "../src-ts/plugins/aun/thread-types";

const record = (): ThreadRecord => ({ self: "self.agentid.cn", peer: "peer.agentid.cn", threadId: "thread-00000000-0000-4000-8000-000000000001",
  sessionId: "logical", name: "验收", nameUpdatedAt: 1, label: null, topicStatus: "active", createdAt: 1, lastActiveAt: 1,
  generation: 0, deleted: false, messages: [], summaries: [], nativeTask: { agentPlugin: "workbuddy", association: "binding", state: "ready", sessionId: "native" } });
async function fixture(t: any, options: { maxBytes?: number } = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), "aun-thread-sqlite-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, store: new AunThreadStore(join(directory, "threads.json"), options) };
}
async function childDatabase(t: any, path: string, action: string): Promise<ChildProcess> {
  const script = "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA busy_timeout=5000');" + action;
  const child = spawn(process.execPath, ["-e", script, path], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await new Promise<void>((accept, reject) => {
    let error = "";
    const timer = setTimeout(() => reject(new Error("等待数据库子进程超时")), 10000);
    child.stderr!.on("data", value => error += value);
    child.stdout!.on("data", value => { if (String(value).includes("READY")) { clearTimeout(timer); accept(); } });
    child.once("exit", code => { clearTimeout(timer); reject(new Error("数据库子进程提前退出：" + code + " " + error)); });
    child.once("error", reject);
  });
  return child;
}

test("旧 JSON 原样备份并一次性迁移，后续不重写或回退旧文件", async t => {
  const { store } = await fixture(t);
  const item = record(); item.deleted = true; item.generation = 3;
  item.summaries = [{ rev: 1, content: "摘要", updatedAt: 1 }];
  item.retired = [{ sessionId: "older", name: "旧会话", generation: 1, summaries: [] }];
  const legacy: ThreadFile = { schemaVersion: 1, records: [item], receipts: [{ key: "operation", hash: "hash", result: { done: true } }] };
  const source = JSON.stringify(legacy);
  await fs.writeFile(store.path, source);
  assert.deepEqual(await store.read(), legacy);
  assert.equal((await fs.readFile(store.databasePath)).subarray(0, 16).toString(), "SQLite format 3\0");
  if (process.platform !== "win32") assert.equal((await fs.stat(store.databasePath)).mode & 0o777, 0o600);
  assert.equal(await fs.readFile(store.path, "utf8"), source);
  await store.transaction(file => file.receipts.push({ key: "later", hash: "h", result: 2 }));
  await fs.writeFile(store.path, "已过期的迁移源，不可重新导入");
  const reopened = new AunThreadStore(store.path);
  assert.equal((await reopened.read()).receipts.length, 2);
  assert.deepEqual((await reopened.read()).records[0], item);
});

test("JSON 原子替换被 Windows 拒绝时 SQLite 收件仍可提交", async t => {
  const { store } = await fixture(t);
  const rename = t.mock.method(fs, "rename", async () => { throw Object.assign(new Error("模拟 Windows 共享句柄拒绝替换"), { code: "EPERM" }); });
  let operations = 0;
  await store.transaction(file => { operations++; file.records.push(record()); });
  assert.equal(operations, 1); assert.equal(rename.mock.callCount(), 0);
  assert.equal((await store.read()).records.length, 1);
});

test("同进程多实例串行事务不丢更新，读者看不到未提交内容", async t => {
  const { store } = await fixture(t);
  await store.transaction(file => file.receipts.push({ key: "old", hash: "old", result: 1 }));
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => enter = resolve), gate = new Promise<void>(resolve => release = resolve);
  const writing = store.transaction(async file => { file.receipts.push({ key: "new", hash: "new", result: 2 }); enter(); await gate; });
  await entered;
  const other = new AunThreadStore(store.path);
  assert.deepEqual((await other.read()).receipts.map(item => item.key), ["old"]);
  release(); await writing;
  await Promise.all(Array.from({ length: 12 }, (_, i) => new AunThreadStore(store.path).transaction(file => file.receipts.push({ key: "parallel-" + i, hash: String(i), result: i }))));
  assert.equal((await store.read()).receipts.length, 14);
});

test("真实独立进程占用写锁 1.2 秒后恢复，不重放业务事务", async t => {
  const { store } = await fixture(t); await store.transaction(() => {});
  const child = await childDatabase(t, store.databasePath, "db.exec('BEGIN IMMEDIATE');console.log('READY');setTimeout(()=>{db.exec('COMMIT');db.close()},1200)");
  const exited = once(child, "exit"); let operations = 0;
  const start = performance.now();
  await store.transaction(file => { operations++; file.receipts.push({ key: "one", hash: "h", result: 1 }); });
  assert.ok(performance.now() - start >= 900);
  assert.equal(operations, 1); assert.equal((await store.read()).receipts.length, 1);
  assert.equal((await exited)[0], 0);
});

test("子进程在事务中退出后恢复上次提交，不导入旧 JSON", async t => {
  const { store } = await fixture(t); await store.transaction(file => file.receipts.push({ key: "old", hash: "h", result: 1 }));
  const child = await childDatabase(t, store.databasePath, "db.exec('BEGIN IMMEDIATE');db.prepare('INSERT INTO receipts VALUES (?,?,?)').run('uncommitted',1,JSON.stringify({key:'uncommitted',hash:'h',result:2}));console.log('READY');setTimeout(()=>process.exit(42),100)");
  const [exit] = await once(child, "exit"); assert.equal(exit, 42);
  assert.deepEqual((await new AunThreadStore(store.path).read()).receipts.map(item => item.key), ["old"]);
});

test("取消、事务异常和容量上限都保留旧提交", async t => {
  const { store } = await fixture(t, { maxBytes: 65536 });
  await store.transaction(file => file.receipts.push({ key: "old", hash: "h", result: 1 }));
  await assert.rejects(store.transaction(file => { file.receipts.length = 0; throw new Error("业务失败"); }), /业务失败/);
  let checks = 0;
  await assert.rejects(store.transaction(file => file.receipts.push({ key: "cancelled", hash: "h", result: 2 }), () => { if (++checks === 2) throw new Error("调用已经取消"); }), /调用已经取消/);
  await assert.rejects(store.transaction(file => file.receipts.push({ key: "too-large", hash: "h", result: "内容".repeat(100000) })), { code: "THREAD_STORE_LIMIT" });
  assert.deepEqual((await store.read()).receipts.map(item => item.key), ["old"]);
  assert.ok((await fs.stat(store.databasePath)).size <= 65536);
  const usage = await store.usage(); assert.equal(usage.maxDatabaseBytes, 65536); assert.equal(usage.receipts, 1);
});

test("数据库或迁移源损坏时明确失败，不能用空库覆盖", async t => {
  const { directory, store } = await fixture(t);
  await fs.writeFile(store.path, "{}");
  await assert.rejects(store.read(), { code: "THREAD_STORE_CORRUPT" });
  assert.equal(await fs.readFile(store.path, "utf8"), "{}");
  const other = new AunThreadStore(join(directory, "other.json"));
  await other.transaction(file => file.records.push(record()));
  await fs.writeFile(other.databasePath, "损坏的数据库");
  await fs.writeFile(other.path, JSON.stringify({ schemaVersion: 1, records: [], receipts: [] }));
  await assert.rejects(other.read(), { code: "THREAD_STORE_CORRUPT" });
  assert.equal(await fs.readFile(other.databasePath, "utf8"), "损坏的数据库");
});

test("身份精确查询不解码历史，多实例更新立即可见并隔离 Peer", async t => {
  const { store } = await fixture(t);
  const item = record(); item.messages.push({ msgId: "m1", dir: "in", from: item.peer, to: item.self, time: "2026-12-29T00:00:00Z", timestamp: 1, msgType: "text", content: "历史正文" });
  await store.transaction(file => file.records.push(item));
  const read = t.mock.method(fs, "readFile", async () => { throw new Error("不得读取旧 JSON 或历史快照"); });
  const identity = () => store.readIdentity(item.self, item.peer, item.threadId);
  const first = await identity(); assert.equal(first?.nativeTask?.sessionId, "native");
  assert.equal(Object.hasOwn(first!, "messages"), false);
  first!.nativeTask!.sessionId = "mutated";
  assert.equal((await identity())?.nativeTask?.sessionId, "native");
  assert.equal(await store.readIdentity(item.self, "other.agentid.cn", item.threadId), undefined);
  const other = new AunThreadStore(store.path);
  await other.transaction(file => { file.records[0].generation++; file.records[0].deleted = true; });
  assert.equal((await identity())?.generation, 1); assert.equal((await identity())?.deleted, true);
  assert.equal(read.mock.callCount(), 0);
});

test("清理后的数据库可显式压缩并保留幂等账本", async t => {
  const { store } = await fixture(t);
  await store.transaction(file => file.receipts.push({ key: "large", hash: "h", result: "内容".repeat(15000) }));
  const before = (await store.usage()).databaseBytes as number;
  await store.transaction(file => { file.receipts[0].result = "已清理"; });
  const after = await store.compact();
  assert.ok((after.databaseBytes as number) < before);
  assert.deepEqual((await store.read()).receipts, [{ key: "large", hash: "h", result: "已清理" }]);
  const db = new DatabaseSync(store.databasePath, { readOnly: true });
  try { assert.equal((db.prepare("PRAGMA integrity_check").get() as any).integrity_check, "ok"); } finally { db.close(); }
});

test("迁移后数据库丢失时拒绝从旧 JSON 复活映射", async t => {
  const { store } = await fixture(t);
  await fs.writeFile(store.path, JSON.stringify({ schemaVersion: 1, records: [record()], receipts: [] }));
  await store.read();
  await store.transaction(file => { file.records[0].deleted = true; file.records[0].generation++; });
  await fs.rm(store.databasePath);
  const reopened = new AunThreadStore(store.path);
  await assert.rejects(reopened.read(), { code: "THREAD_STORE_MISSING" });
  await assert.rejects(reopened.transaction(file => { file.records = []; }), { code: "THREAD_STORE_MISSING" });
  await assert.rejects(fs.stat(store.databasePath), { code: "ENOENT" });
});

test("迁移在提交前异常退出后可重新导入完整旧数据", async t => {
  const { store } = await fixture(t);
  const legacy = { schemaVersion: 1, records: [record()], receipts: [] };
  await fs.writeFile(store.path, JSON.stringify(legacy));
  const child = await childDatabase(t, store.databasePath,
    "db.exec('BEGIN IMMEDIATE;CREATE TABLE interrupted(value TEXT)');require('node:fs').writeFileSync(process.argv[1]+'.migrated','迁移标记');console.log('READY');setTimeout(()=>process.exit(42),100)");
  assert.equal((await once(child, "exit"))[0], 42);
  assert.deepEqual(await new AunThreadStore(store.path).read(), legacy);
});

test("独立进程同时首次迁移并连续更新不丢数据", async t => {
  const { store } = await fixture(t);
  await fs.writeFile(store.path, JSON.stringify({ schemaVersion: 1, records: [record()], receipts: [] }));
  const modulePath = require.resolve("../src-ts/plugins/aun/thread-store");
  await Promise.all(Array.from({ length: 4 }, (_, index) => new Promise<void>((accept, reject) => {
    const script = "const {AunThreadStore}=require(process.argv[1]);(async()=>{const s=new AunThreadStore(process.argv[2]);for(let i=0;i<5;i++)await s.transaction(f=>f.receipts.push({key:process.argv[3]+'-'+i,hash:'h',result:i}))})().catch(e=>{console.error(e);process.exitCode=1})";
    const child = spawn(process.execPath, ["-e", script, modulePath, store.path, String(index)], { stdio: ["ignore", "ignore", "pipe"] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let error = ""; child.stderr!.on("data", data => error += data);
    child.once("error", reject); child.once("exit", code => code === 0 ? accept() : reject(new Error(error)));
  })));
  const saved = await store.read();
  assert.equal(saved.receipts.length, 20); assert.deepEqual(saved.records, [record()]);
});

test("长期写锁返回忙错误且不执行回调，等待期间事件循环仍可响应", async t => {
  const { store } = await fixture(t); await store.transaction(() => {});
  const child = await childDatabase(t, store.databasePath, "db.exec('BEGIN IMMEDIATE');console.log('READY');setTimeout(()=>{db.exec('ROLLBACK');db.close()},9000)");
  let operations = 0, ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  try {
    await assert.rejects(store.transaction(() => { operations++; }), { code: "THREAD_STORE_BUSY" });
    assert.equal(operations, 0); assert.ok(ticks >= 20, `事件循环仅响应 ${ticks} 次`);
  } finally { clearInterval(timer); child.kill(); await once(child, "exit"); }
  assert.equal((await store.read()).receipts.length, 0);
});

test("打开已有话题库遇到短暂写锁时等待配置完成，业务回调只执行一次", async t => {
  const { store } = await fixture(t); await store.transaction(() => {});
  const child = await childDatabase(t, store.databasePath, "db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');console.log('READY');setTimeout(()=>{db.exec('ROLLBACK');db.close()},500)");
  let operations = 0;
  await store.transaction(file => { operations++; file.receipts.push({ key: "configured-once", hash: "h", result: 1 }); });
  assert.equal(operations, 1);
  assert.equal((await store.read()).receipts.length, 1);
  if (child.exitCode === null) await once(child, "exit");
});

test("只改标题和追加消息不会重写既有历史行", async t => {
  const { store } = await fixture(t);
  const item = record();
  item.messages.push({ msgId: "old", dir: "in", from: item.peer, to: item.self, time: "旧时间", timestamp: 1, msgType: "text", content: "原正文" });
  await store.transaction(file => file.records.push(item));
  const db = new DatabaseSync(store.databasePath);
  try {
    db.exec("CREATE TABLE audit(action TEXT);CREATE TRIGGER history_update AFTER UPDATE ON messages BEGIN INSERT INTO audit VALUES ('update');END;CREATE TRIGGER history_insert AFTER INSERT ON messages BEGIN INSERT INTO audit VALUES ('insert');END;CREATE TRIGGER history_delete AFTER DELETE ON messages BEGIN INSERT INTO audit VALUES ('delete');END;");
    await store.transaction(file => { file.records[0].name = "新标题"; });
    assert.deepEqual(db.prepare("SELECT * FROM audit").all(), []);
    await store.transaction(file => { file.records[0].messages.push({ ...item.messages[0], msgId: "new", content: "新正文" }); });
    assert.deepEqual(db.prepare("SELECT action FROM audit").all().map(row => row.action), ["insert"]);
  } finally { db.close(); }
});

test("容量触顶后仍可先释放历史页再保存去重编号", async t => {
  const { store } = await fixture(t, { maxBytes: 65536 });
  await store.transaction(file => file.records.push(record()));
  let full = false;
  for (let i = 0; i < 30; i++) {
    try {
      await store.transaction(file => file.records[0].messages.push({ msgId: `m-${i}`, dir: "in", from: "peer", to: "self", time: "旧时间", timestamp: i, msgType: "text", content: "正文".repeat(900) }));
    } catch (error) { assert.equal((error as any).code, "THREAD_STORE_LIMIT"); full = true; break; }
  }
  assert.equal(full, true);
  const count = (await store.read()).records[0].messages.length;
  assert.ok(count > 0);
  await store.transaction(file => {
    const item = file.records[0];
    item.prunedMessages = item.messages.map(({ msgId, dir }) => ({ msgId, dir })); item.messages = [];
  });
  const saved = (await store.read()).records[0];
  assert.equal(saved.messages.length, 0); assert.equal(saved.prunedMessages?.length, count);
  assert.ok((await store.compact()).databaseBytes as number <= 65536);
});

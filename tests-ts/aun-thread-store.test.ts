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

test("话题文件持续被占用时保留旧提交并返回具体存储错误", async t => {
  const store = await windowsStore(t);
  await store.transaction(file => { file.receipts.push({ key: "old", hash: "old", result: "旧数据" }); });
  let attempts = 0;
  t.mock.method(fs, "rename", async () => { attempts++; throw Object.assign(new Error("文件仍被占用"), { code: "EPERM" }); });
  await assert.rejects(store.transaction(file => { file.receipts.push({ key: "new", hash: "new", result: "新数据" }); }), /THREAD_STORE_WRITE_BUSY.*EPERM/);
  assert.equal(attempts, 6);
  assert.deepEqual((await store.read()).receipts.map(item => item.key), ["old"]);
});

test("话题文件重试前重新检查取消状态，避免过期任务提交", async t => {
  const store = await windowsStore(t);
  let attempts = 0;
  t.mock.method(fs, "rename", async () => { attempts++; throw Object.assign(new Error("被占用"), { code: "EBUSY" }); });
  await assert.rejects(store.transaction(() => {}, () => { if (attempts) throw new Error("调用已经取消"); }), /调用已经取消/);
  assert.equal(attempts, 1); assert.equal((await store.read()).receipts.length, 0);
});

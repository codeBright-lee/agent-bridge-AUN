import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LogStore } from "../src-ts/log-store";

test("日志升级到更小预算时立即丢弃超限旧归档，单条也不能突破预算", async () => {
  const root = await mkdtemp(join(tmpdir(), "aba-log-upgrade-limit-"));
  const store = new LogStore(root, 1800);
  try {
    await writeFile(join(root, "mab.log"), "x".repeat(5000));
    await writeFile(join(root, "mab.log.1"), "x".repeat(5000));
    store.append({ time: new Date().toISOString(), level: "warn", source: "测试", message: "超长".repeat(2000) });
    await store.flush();
    const total = (await Promise.all(["mab.log", "mab.log.1"].map(async name => { try { return (await stat(join(root, name))).size; } catch { return 0; } }))).reduce((a, b) => a + b, 0);
    assert.ok(total <= 1800, `日志实际大小 ${total}`);
  } finally { await store.flush(); await rm(root, { recursive: true, force: true }); }
});

test("日志保留重复事件并支持分页", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-"));
  let store: LogStore | undefined;
  try {
    const now = Date.now();
    store = new LogStore(root, 1024 * 1024, () => now);
    store.append({ time: new Date(now).toISOString(), level: "info", source: "测试", message: "重复" });
    store.append({ time: new Date(now + 1).toISOString(), level: "info", source: "测试", message: "重复" });
    await store.flush();
    const page = await store.page(1, 1);
    assert.equal(page.total, null);
    assert.equal(page.logs.length, 1);
    assert.equal(page.hasNext, true);
  } finally { await store?.flush(); await rm(root, { recursive: true, force: true }); }
});

test("日志超过七天后读取会清理过期归档", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-retention-"));
  let store: LogStore | undefined;
  try {
    let now = Date.now();
    store = new LogStore(root, 1024 * 1024, () => now);
    store.append({ time: new Date(now).toISOString(), level: "info", source: "测试", message: "过期" });
    await store.flush();
    now += 8 * 24 * 60 * 60 * 1000;
    assert.equal((await store.page()).total, null);
    await store.flush();
    assert.equal((await stat(join(root, "mab.log"))).size, 0);
  } finally { await store?.flush(); await rm(root, { recursive: true, force: true }); }
});

test("日志字段隐藏正文与令牌，轮转后总量受限", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-limit-"));
  let store: LogStore | undefined;
  try {
    const now = Date.now();
    store = new LogStore(root, 20_000, () => now);
    store.append({ time: new Date(now).toISOString(), level: "info", source: "测试", message: "事件", fields: { task: "敏感正文", token: "secret-value", traceId: "trace-1" } });
    await store.flush();
    const page = await store.page();
    assert.equal(page.total, null);
    assert.ok(!JSON.stringify(page.logs).includes("敏感正文"));
    assert.ok(!JSON.stringify(page.logs).includes("secret-value"));
    assert.ok(JSON.stringify(page.logs).includes("trace-1"));
    const raw = await readFile(join(root, "mab.log"), "utf8");
    assert.ok(!raw.includes("secret-value"));
    const rotating = new LogStore(root, 1800, () => now);
    for (let i = 0; i < 30; i++) rotating.append({ time: new Date(now + i).toISOString(), level: "info", source: "测试", message: "x".repeat(100) });
    await rotating.flush();
    const totalBytes = (await Promise.all(["mab.log", "mab.log.1"].map(async name => { try { return (await stat(join(root, name))).size; } catch { return 0; } }))).reduce((a, b) => a + b, 0);
    assert.ok(totalBytes <= 1800);
  } finally { await store?.flush(); await rm(root, { recursive: true, force: true }); }
});

test("日志支持最低级别和内容关键词筛选后再分页", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-filter-"));
  let store: LogStore | undefined;
  try {
    const now = Date.now();
    store = new LogStore(root, 1024 * 1024, () => now);
    store.append({ time: new Date(now).toISOString(), level: "info", source: "aun", message: "普通" });
    store.append({ time: new Date(now + 1).toISOString(), level: "warn", source: "aun", message: "绑定警告" });
    store.append({ time: new Date(now + 2).toISOString(), level: "error", source: "workbuddy", message: "调用失败", fields: { traceId: "trace-filter" } });
    await store.flush();
    const result = await store.page(1, 10, "warn", "trace-filter");
    assert.equal(result.total, null);
    assert.equal(result.logs[0].message, "调用失败");
  } finally { await store?.flush(); await rm(root, { recursive: true, force: true }); }
});

test("运行日志按来源和起止时间过滤后分页", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-source-time-"));
  let store: LogStore | undefined;
  try {
    const now = Date.now();
    store = new LogStore(root, 1024 * 1024, () => now);
    for (const [offset, source] of [[0, "AUN"], [1, "CDP"], [2, "AUN"]] as const) {
      store.append({ time: new Date(now + offset).toISOString(), level: "info", source, message: `事件 ${offset}` });
    }
    await store.flush();
    const result = await store.page(1, 100, "all", undefined, "AUN", new Date(now + 1).toISOString(), new Date(now + 2).toISOString());
    assert.deepEqual(result.logs.map(log => log.message), ["事件 2"]);
    assert.equal(result.hasNext, false);
    const first = await store.page(1, 1, "all", undefined, "aun");
    assert.equal(first.logs[0].message, "事件 2");
    assert.equal(first.hasNext, true);
    const second = await store.page(2, 1, "all", undefined, "aun");
    assert.equal(second.logs[0].message, "事件 0");
    assert.equal(second.hasNext, false);
    await assert.rejects(store.page(1, 100, "all", undefined, undefined, "无效时间"), /时间/);
    await assert.rejects(store.page(1, 100, "all", undefined, undefined, new Date(now + 2).toISOString(), new Date(now).toISOString()), /开始时间不能晚于结束时间/);
  } finally { await store?.flush(); await rm(root, { recursive: true, force: true }); }
});

test("大日志集从文件尾部按页读取最新记录，不为首页计算全量总数", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-tail-page-"));
  let store: LogStore | undefined;
  try {
    const now = Date.now();
    const entries = Array.from({ length: 5000 }, (_, index) => JSON.stringify({ time: new Date(now + index).toISOString(), level: "info", source: "测试", message: `事件 ${index}`, fields: { detail: "x".repeat(220) } }));
    await writeFile(join(root, "mab.log.1"), `${entries.slice(0, 2500).join("\n")}\n`);
    await writeFile(join(root, "mab.log"), `${entries.slice(2500).join("\n")}\n`);
    store = new LogStore(root, 10 * 1024 * 1024, () => now + 5000);
    const first = await store.page(1, 100);
    assert.equal(first.logs.length, 100);
    assert.equal(first.logs[0].message, "事件 4999");
    assert.equal(first.logs[99].message, "事件 4900");
    assert.equal(first.total, null);
    assert.equal(first.hasNext, true);
    const second = await store.page(2, 100);
    assert.equal(second.logs[0].message, "事件 4899");
    assert.equal(second.logs[99].message, "事件 4800");
    assert.equal(second.total, null);
  } finally { await store?.flush(); await rm(root, { recursive: true, force: true }); }
});


test("后台清理未完成时仍能读取下一页，排队写入在清理后保留", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-cleanup-page-"));
  const now = Date.now();
  const store = new LogStore(root, 10 * 1024 * 1024, () => now);
  let release!: () => void;
  let started!: () => void;
  const cleaning = new Promise<void>(resolve => { started = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    for (let index = 0; index < 3; index++) store.append({ time: new Date(now + index).toISOString(), level: "info", source: "测试", message: `事件 ${index}` });
    await store.flush();
    const target = store as unknown as { cleanup(): Promise<void> };
    const cleanup = target.cleanup.bind(store);
    t.mock.method(target, "cleanup", async () => { started(); await blocked; await cleanup(); });
    await store.page(1, 1);
    await cleaning;
    store.append({ time: new Date(now + 3).toISOString(), level: "info", source: "测试", message: "清理期间写入" });
    const result = await Promise.race([
      store.page(2, 1),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("翻页等待了后台清理")), 1000); }),
    ]);
    assert.equal(result.logs[0].message, "事件 1");
    release();
    await store.flush();
    assert.equal((await store.page(1, 1)).logs[0].message, "清理期间写入");
    assert.match(await readFile(join(root, "mab.log"), "utf8"), /清理期间写入/);
  } finally {
    if (timeout) clearTimeout(timeout);
    release();
    await store.flush();
    await rm(root, { recursive: true, force: true });
  }
});

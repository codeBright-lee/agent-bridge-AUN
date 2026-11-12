import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalAssistantSessionMemory } from "../src-ts/plugins/personal-assistant/session-memory";
import type { ModelMessage } from "../src-ts/plugins/personal-assistant/model-client";

const turn = (content: string): ModelMessage[] => [{ role: "user", content }, { role: "assistant", content: `回答：${content}` }];
const toolTurn: ModelMessage[] = [
  { role: "user", content: "调用 WorkBuddy 记住 PA_TOOL" },
  { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "agents_call", arguments: '{"id":"workbuddy","task":"记住 PA_TOOL"}' } }] },
  { role: "tool", tool_call_id: "call-1", name: "agents_call", content: '{"text":"已记住 PA_TOOL"}' },
  { role: "assistant", content: "WorkBuddy 已记住" },
];

test("会话历史裁剪保留完整轮次和工具调用配对", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-trim-"));
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await memory.save("thread", [...toolTurn, ...Array.from({ length: 19 }, (_, i) => turn(String(i))).flat()]);
    const result = await memory.load("thread");
    assert.equal(result.length, 38);
    assert.equal(result[0].role, "user");
    assert.equal(result.some(message => message.role === "tool"), false);
    await memory.save("tool-thread", toolTurn);
    assert.deepEqual(await new PersonalAssistantSessionMemory(dataDir).load("tool-thread"), toolTurn);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("并发首次读取和保存不遗漏不同会话，文件保持私有", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-concurrent-"));
  try {
    await writeFile(join(dataDir, "model-sessions.json"), JSON.stringify({ old: turn("旧记录") }));
    const memory = new PersonalAssistantSessionMemory(dataDir);
    assert.deepEqual(await Promise.all([memory.load("old"), memory.load("old")]), [turn("旧记录"), turn("旧记录")]);
    await Promise.all(Array.from({ length: 10 }, (_, i) => memory.save(`thread-${i}`, turn(`内容-${i}`))));
    const restored = new PersonalAssistantSessionMemory(dataDir);
    for (let i = 0; i < 10; i++) assert.deepEqual(await restored.load(`thread-${i}`), turn(`内容-${i}`));
    if (process.platform !== "win32") assert.equal((await stat(join(dataDir, "model-sessions.json"))).mode & 0o777, 0o600);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("损坏历史不回显正文或把多余字段带入模型", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-invalid-"));
  const warnings: unknown[] = [];
  try {
    const file = join(dataDir, "model-sessions.json");
    await writeFile(file, '{"private-token-secret-value": malformed');
    const memory = new PersonalAssistantSessionMemory(dataDir, (...args) => warnings.push(args));
    assert.deepEqual(await memory.load("old"), []);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(JSON.stringify(warnings), /private-token-secret-value/);
    await writeFile(file, JSON.stringify({ good: turn("可用"), bad: [{ role: "user", content: "测试", secret: "private-token-secret-value" }, { role: "tool", content: "孤立工具结果", tool_call_id: "missing" }] }));
    const restored = new PersonalAssistantSessionMemory(dataDir);
    assert.deepEqual(await restored.load("good"), turn("可用"));
    assert.deepEqual(await restored.load("bad"), []);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("历史条数与字符数超限时丢弃完整旧轮次，容量超限淘汰最旧会话", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-limit-"));
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await memory.save("large", turn("字".repeat(121_000)));
    assert.ok(JSON.stringify(await memory.load("large")).length <= 120_000);
    for (let i = 0; i < 130; i++) await memory.save(`s-${i}`, turn(String(i)));
    const raw = JSON.parse(await readFile(join(dataDir, "model-sessions.json"), "utf8"));
    assert.equal(Object.keys(raw).length, 128);
    assert.deepEqual(await memory.load("s-0"), []);
    assert.deepEqual(await memory.load("s-129"), turn("129"));
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("历史写盘失败保留内存上下文并记录安全提示", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-write-failure-"));
  const warnings: unknown[] = [];
  try {
    const blocked = join(dataDir, "不可写目录");
    await writeFile(blocked, "阻挡目录创建");
    const memory = new PersonalAssistantSessionMemory(blocked, (...args) => warnings.push(args));
    await memory.save("thread", turn("有效回复"));
    assert.deepEqual(await memory.load("thread"), turn("有效回复"));
    assert.ok(JSON.stringify(warnings).includes("保存失败"));
    assert.doesNotMatch(JSON.stringify(warnings), /有效回复|不可写目录/);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("格式错误的新历史不会删除先前可用的内存记录", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-invalid-save-"));
  const warnings: unknown[] = [];
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir, (...args) => warnings.push(args));
    await memory.save("thread", turn("先前回复"));
    await memory.save("thread", [{ role: "tool", content: "孤立结果", tool_call_id: "missing" }]);
    assert.deepEqual(await memory.load("thread"), turn("先前回复"));
    assert.ok(JSON.stringify(warnings).includes("格式无效"));
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("删除只移除目标会话且重载后保持删除", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-delete-"));
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await memory.save("target", turn("待删除"));
    await memory.save("other", turn("保留"));
    await memory.delete("target");
    assert.deepEqual(await memory.load("target"), []);
    const restored = new PersonalAssistantSessionMemory(dataDir);
    assert.deepEqual(await restored.load("target"), []);
    assert.deepEqual(await restored.load("other"), turn("保留"));
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("删除写盘失败明确报错并保留内存与磁盘记录", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-delete-failure-"));
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await memory.save("target", turn("保留原记录"));
    const before = await readFile(join(dataDir, "model-sessions.json"), "utf8");
    t.mock.method(fs, "writeFile", async () => { throw new Error("写盘不可用"); });
    await assert.rejects(() => memory.delete("target"), /删除失败/);
    assert.deepEqual(await memory.load("target"), turn("保留原记录"));
    assert.equal(await readFile(join(dataDir, "model-sessions.json"), "utf8"), before);
  } finally { t.mock.restoreAll(); await rm(dataDir, { recursive: true, force: true }); }
});

test("历史文件读取失败时删除拒绝覆盖原文件", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-delete-load-failure-"));
  try {
    const file = join(dataDir, "model-sessions.json");
    const raw = "无效的历史文件";
    await writeFile(file, raw);
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await assert.rejects(() => memory.delete("target"), /删除失败/);
    assert.equal(await readFile(file, "utf8"), raw);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("预取消的保存不会更新内存或磁盘", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-aborted-"));
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await memory.save("target", turn("原记录"));
    const before = await readFile(join(dataDir, "model-sessions.json"), "utf8");
    const controller = new AbortController();
    const reason = new Error("请求已停止");
    controller.abort(reason);
    await assert.rejects(memory.save("target", turn("取消记录"), controller.signal), error => error === reason);
    assert.deepEqual(await memory.load("target"), turn("原记录"));
    assert.equal(await readFile(join(dataDir, "model-sessions.json"), "utf8"), before);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("保存仍在写队列中时取消不会影响其它会话", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-queued-abort-"));
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await memory.save("target", turn("原记录"));
    const original = fs.writeFile;
    t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[1]).includes("等待写入")) { started(); await blocked; }
      return original(...args);
    });
    const first = memory.save("other", turn("等待写入"));
    await writing;
    const controller = new AbortController();
    const reason = new Error("排队请求已停止");
    const pending = memory.save("target", turn("取消记录"), controller.signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort(reason);
    release();
    await first;
    await assert.rejects(pending, error => error === reason);
    const restored = new PersonalAssistantSessionMemory(dataDir);
    assert.deepEqual(await memory.load("target"), turn("原记录"));
    assert.deepEqual(await restored.load("target"), turn("原记录"));
    assert.deepEqual(await restored.load("other"), turn("等待写入"));
  } finally { release(); t.mock.restoreAll(); await rm(dataDir, { recursive: true, force: true }); }
});

test("临时文件写入期间取消不会提交内存或替换原历史", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-memory-writing-abort-"));
  try {
    const memory = new PersonalAssistantSessionMemory(dataDir);
    await memory.save("target", turn("原记录"));
    const before = await readFile(join(dataDir, "model-sessions.json"), "utf8");
    const controller = new AbortController();
    const reason = new Error("写入请求已停止");
    const original = fs.writeFile;
    t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      await original(...args);
      controller.abort(reason);
    });
    await assert.rejects(memory.save("target", turn("取消记录"), controller.signal), error => error === reason);
    assert.deepEqual(await memory.load("target"), turn("原记录"));
    assert.equal(await readFile(join(dataDir, "model-sessions.json"), "utf8"), before);
  } finally { t.mock.restoreAll(); await rm(dataDir, { recursive: true, force: true }); }
});

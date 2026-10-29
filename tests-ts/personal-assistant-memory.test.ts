import assert from "node:assert/strict";
import { test } from "node:test";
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

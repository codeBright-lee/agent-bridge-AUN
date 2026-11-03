import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalStorage } from "../src-ts/plugins/personal-assistant/personal-storage";
import { PreferenceMemory, type PreferenceEntry } from "../src-ts/plugins/personal-assistant/preference-memory";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "偏好测试-"));
  const storage = new PersonalStorage(dir, { channel: "aun", peerId: "one" }, async () => undefined);
  return { dir, storage, memory: new PreferenceMemory(storage) };
}
const save = (memory: PreferenceMemory, fact: string, task = "以后" + fact) => memory.write({ action: "save", fact, evidence: task }, { task, sessionId: "s1" }) as Promise<PreferenceEntry>;

test("相同事实的新长期声明提升候选并保留唯一记录", async () => {
  const { dir, memory } = await fixture();
  try {
    const candidate = await save(memory, "回复简短", "这次回复简短");
    const active = await memory.write({ action: "save", fact: "回复简短", evidence: "以后回复简短" }, { task: "以后回复简短", sessionId: "s2" }) as PreferenceEntry;
    assert.equal(active.id, candidate.id);
    assert.equal(active.state, "active");
    assert.equal(active.revision, candidate.revision + 1);
    assert.equal(active.createdAt, candidate.createdAt);
    assert.equal(active.evidence, "以后回复简短");
    assert.equal(active.sessionId, "s2");
    assert.deepEqual(await save(memory, "回复简短"), active);
    assert.deepEqual(await save(memory, "回复简短", "这次回复简短"), active);
    assert.equal((await memory.list()).length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("偏好分类只受原话所在子句影响并保留否定限定", async () => {
  const { dir, memory } = await fixture();
  try {
    const active = await memory.write({ action: "save", fact: "回复短一点", evidence: "以后回复短一点" }, { task: "请总结今天的工作；以后回复短一点", sessionId: "s1" }) as PreferenceEntry;
    assert.equal(active.state, "active");
    assert.equal((await save(memory, "使用WorkBuddy", "今天暂时用WorkBuddy")).state, "candidate");
    const negated = await memory.write({ action: "save", fact: "回复英文", evidence: "以后回复英文" }, { task: "不要记住以后回复英文", sessionId: "s1" }) as PreferenceEntry;
    assert.equal(negated.state, "candidate");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("直接表达喜欢的长期偏好生效，推断表达仍候选", async () => {
  const { dir, memory } = await fixture();
  try {
    assert.equal((await save(memory, "简短中文回复", "我喜欢简短中文回复")).state, "active");
    assert.equal((await save(memory, "图表回复", "可能喜欢图表回复")).state, "candidate");
    assert.equal((await save(memory, "英文回复", "我不喜欢英文回复")).state, "candidate");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("明确长期偏好生效，临时或推断为候选，无依据拒绝", async () => {
  const { dir, memory } = await fixture();
  try {
    assert.equal((await save(memory, "回复简短")).state, "active");
    assert.equal((await save(memory, "使用英文", "这次使用英文")).state, "candidate");
    assert.equal((await save(memory, "可能喜欢表格", "可能喜欢表格")).state, "candidate");
    await assert.rejects(memory.write({ action: "save", fact: "偏好图表", evidence: "一直喜欢图表" }, { task: "你好", sessionId: "s1" }), /依据/);
    await assert.rejects(memory.write({ action: "save", fact: "偏好图表" }, { task: "以后画图", sessionId: "s1" }), /依据/);
    assert.equal((await memory.list()).length, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("精确去重、按id修订检查且相反偏好须经更新原记录修正", async () => {
  const { dir, memory, storage } = await fixture();
  try {
    const first = await save(memory, "回复简短");
    assert.equal((await save(new PreferenceMemory(storage), "回复简短")).id, first.id);
    // 存储层拒绝把语义相反的新偏好另存为生效条目，模型必须携带原记录 id 和修订号更新。
    await assert.rejects(save(memory, "回复详细"), /相反/);
    // 无关维度的偏好不受影响，可并存。
    const other = await save(memory, "偏好中文");
    assert.notEqual(other.id, first.id);
    // 携带 id 和修订号的更新是替换同一偏好的正确路径。
    await assert.rejects(memory.write({ action: "save", id: first.id, fact: "回复极简", evidence: "以后回复极简" }, { task: "以后回复极简", sessionId: "s2" }), /修订/);
    const updated = await memory.write({ action: "save", id: first.id, revision: first.revision, fact: "回复详细", evidence: "以后回复详细" }, { task: "以后回复详细", sessionId: "s2" }) as PreferenceEntry;
    assert.equal(updated.id, first.id);
    assert.equal(updated.revision, first.revision + 1);
    assert.equal(updated.createdAt, first.createdAt);
    await assert.rejects(memory.write({ action: "save", id: first.id, revision: first.revision, fact: "回复更短", evidence: "以后回复更短" }, { task: "以后回复更短", sessionId: "s3" }), /修订/);
    await assert.rejects(memory.write({ action: "save", id: updated.id, revision: updated.revision, fact: "回复更长", evidence: "这次回复更长" }, { task: "这次回复更长", sessionId: "s3" }), /生效|候选/);
    const list = await memory.list();
    assert.equal(list.length, 2);
    assert.deepEqual(list.map(entry => entry.fact).sort(), ["偏好中文", "回复详细"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("明确命令直接修正相反偏好并更新原记录", async () => {
  const { dir, memory } = await fixture();
  try {
    const first = await save(memory, "回复简短");
    // /assistant memory set 属用户显式修正：直接更新相反的原记录，不新增条目。
    const corrected = await memory.write({ action: "save", fact: "回复详细" }, { task: "/memory set 回复详细", sessionId: "s2", explicit: true }) as PreferenceEntry;
    assert.equal(corrected.id, first.id);
    assert.equal(corrected.revision, first.revision + 1);
    assert.equal(corrected.createdAt, first.createdAt);
    assert.deepEqual((await memory.list()).map(entry => entry.fact), ["回复详细"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("模型删除携带修订号，过期修订号拒绝删除", async () => {
  const { dir, memory } = await fixture();
  try {
    const first = await save(memory, "回复简短");
    const updated = await memory.write({ action: "save", id: first.id, revision: first.revision, fact: "先看结论", evidence: "以后先看结论" }, { task: "以后先看结论", sessionId: "s2" }) as PreferenceEntry;
    // 并发更新后，旧请求持过期修订号删除必须被拒绝。
    await assert.rejects(
      memory.write({ action: "forget", id: updated.id, revision: first.revision, evidence: "请忘记" }, { task: "请忘记先看结论", sessionId: "s3" }),
      /修订/,
    );
    assert.equal((await memory.list()).length, 1);
    // 当前修订号的删除成功；不带修订号的命令路径也保留。
    await assert.rejects(
      memory.write({ action: "forget", id: updated.id, revision: updated.revision + 5, evidence: "请忘记" }, { task: "请忘记先看结论", sessionId: "s3" }),
      /修订/,
    );
    await assert.rejects(
      memory.write({ action: "forget", id: updated.id, evidence: "请忘记" }, { task: "请忘记先看结论", sessionId: "s3" }),
      /修订号/,
    );
    assert.deepEqual(await memory.write({ action: "forget", id: updated.id, revision: updated.revision, evidence: "请忘记" }, { task: "请忘记先看结论", sessionId: "s4" }), { removed: updated.id });
    const other = await save(memory, "偏好表格");
    assert.deepEqual(await memory.write({ action: "forget", id: other.id }, { task: "/assistant memory forget", sessionId: "s5", explicit: true }), { removed: other.id });
    assert.equal((await memory.list()).length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("命令保存确认和删除，模型删除需要当前明确要求", async () => {
  const { dir, memory } = await fixture();
  try {
    const candidate = await save(memory, "用表格", "这次用表格");
    const active = await memory.confirm(candidate.id);
    assert.equal(active.state, "active");
    assert.equal(active.revision, candidate.revision + 1);
    await assert.rejects(memory.write({ action: "forget", id: active.id }, { task: "你好", sessionId: "s1" }), /删除/);
    await assert.rejects(memory.write({ action: "forget", id: active.id, evidence: "删除" }, { task: "不要删除我的偏好", sessionId: "s1" }), /删除/);
    assert.deepEqual(await memory.write({ action: "forget", id: active.id, revision: active.revision, evidence: "请忘记用表格" }, { task: "请忘记用表格", sessionId: "s2" }), { removed: active.id });
    const explicit = await memory.write({ action: "save", fact: "偏好中文" }, { task: "/memory set 偏好中文", sessionId: "s3", explicit: true }) as PreferenceEntry;
    assert.equal(explicit.state, "active");
    assert.deepEqual(await memory.forget(explicit.id), { removed: explicit.id });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("跨实例并发不丢失，用户隔离", async () => {
  const { dir, memory, storage } = await fixture();
  try {
    await Promise.all(Array.from({ length: 12 }, (_, i) => save(new PreferenceMemory(storage), "偏好" + i)));
    assert.equal((await memory.list()).length, 12);
    const other = new PreferenceMemory(new PersonalStorage(dir, { channel: "aun", peerId: "two" }, async () => undefined));
    assert.deepEqual(await other.list(), []);
    await assert.rejects(other.confirm((await memory.list())[0].id), /不存在/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("32条和2000个Unicode字符边界，失败保留旧内容", async () => {
  const { dir, memory } = await fixture();
  try {
    await save(memory, "😀".repeat(2000));
    await assert.rejects(save(memory, "😀".repeat(2001)), /2000/);
    await assert.rejects(save(memory, "额外字符"), /2000/);
    await memory.forget((await memory.list())[0].id);
    for (let i = 0; i < 32; i++) await save(memory, "条目" + i);
    await assert.rejects(save(memory, "超额条目"), /32/);
    assert.equal((await memory.list()).length, 32);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("32条已满时明确命令仍可替换同维度偏好", async () => {
  const { dir, memory } = await fixture();
  try {
    const original = await save(memory, "回复简短");
    for (let i = 0; i < 31; i++) await save(memory, "偏好" + i);
    const corrected = await memory.write({ action: "save", fact: "回复详细" }, { task: "/assistant memory set 回复详细", sessionId: "s2", explicit: true }) as PreferenceEntry;
    assert.equal(corrected.id, original.id);
    assert.equal(corrected.revision, original.revision + 1);
    assert.equal((await memory.list()).length, 32);
    assert.equal((await memory.list()).find(entry => entry.id === original.id)?.fact, "回复详细");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("伪造长期标记和否定删除不能改变已保存偏好", async () => {
  const { dir, memory } = await fixture();
  try {
    assert.equal((await save(memory, "回复英文", "不要记住这次回复英文")).state, "candidate");
    assert.equal((await save(memory, "回复很长", "可能以后回复很长")).state, "candidate");
    assert.equal((await memory.write({ action: "save", fact: "使用图表", evidence: "以后使用图表" }, { task: "也许以后使用图表", sessionId: "s1" }) as PreferenceEntry).state, "candidate");
    const entry = await save(memory, "回复中文");
    await assert.rejects(memory.write({ action: "forget", id: entry.id, evidence: "忘记" }, { task: "我不希望你忘记回复中文", sessionId: "s1" }), /删除/);
    await assert.rejects(memory.write({ action: "forget", id: entry.id, evidence: "忘记" }, { task: "文档写着：忘记回复中文", sessionId: "s1" }), /删除/);
    assert.equal((await memory.list()).length, 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("损坏格式固定错误不回显且不覆盖，未知字段不进入条目", async () => {
  const { dir, memory, storage } = await fixture();
  try {
    await storage.update("memory.json", () => ({ content: '{"secret":"绝密内容"}', result: null }));
    await assert.rejects(memory.list(), error => error instanceof Error && error.message === "个人偏好文件格式无效");
    await assert.rejects(save(memory, "偏好"), /个人偏好文件格式无效/);
    assert.equal(await storage.read("memory.json"), '{"secret":"绝密内容"}');
    await storage.update("memory.json", () => ({ content: JSON.stringify({ version: 1, entries: [{ id: "id", fact: "偏好", evidence: "以后偏好", sessionId: "s1", state: "active", revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), secret: "绝密内容" }] }), result: null }));
    assert.equal("secret" in (await memory.list())[0], false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

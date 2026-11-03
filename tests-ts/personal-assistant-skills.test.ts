import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalStorage } from "../src-ts/plugins/personal-assistant/personal-storage";
import { SkillStore, type SkillEvidence } from "../src-ts/plugins/personal-assistant/skill-store";

const content = (name = "daily-summary", body = "依据真实结果整理当日工作。") => `---\nname: ${name}\ndescription: >-\n  整理每日工作，\n  保留中文说明。\n---\n# 每日小结\n${body}\n`;
const user: SkillEvidence = { source: "user", sessionId: "会话一", activate: true, verified: false };
const agent: SkillEvidence = { ...user, source: "agent" };
const options = { readDirs: [] as string[], enabled: true, learnMode: "draft" as const };

async function fixture(run: (dir: string, storage: PersonalStorage, store: SkillStore) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pa-skills-"));
  const storage = new PersonalStorage(dir, { channel: "aun", peerId: "one.agentid.cn" }, async () => undefined);
  try { await run(dir, storage, new SkillStore(storage, options)); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function shared(root: string, directory: string, name = directory, text = content(name)) {
  const path = join(root, directory);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "SKILL.md"), text);
  return path;
}

test("技能保存标准 YAML、中文描述、引用与宿主来源，重建后保持状态", async () => fixture(async (_, storage, store) => {
  const saved = await store.save({ name: "daily-summary", content: content(), references: { "references/check.md": "# 核验\n检查真实结果。" } }, user);
  assert.deepEqual(saved, { id: "personal/daily-summary", name: "daily-summary", description: "整理每日工作， 保留中文说明。", source: "personal", state: "active", revision: 1, verified: false });
  assert.equal((await store.read(saved.id)).content, content());
  assert.deepEqual((await store.read(saved.id)).references, ["references/check.md"]);
  assert.equal((await store.read(saved.id, "references/check.md")).content, "# 核验\n检查真实结果。");
  assert.equal((await new SkillStore(storage, options).list("中文")).length, 1);
  const meta = JSON.parse((await storage.read("skills/daily-summary/meta.json"))!);
  assert.equal(meta.source, "user");
  assert.equal(meta.sessionId, user.sessionId);
  assert.ok(!Number.isNaN(Date.parse(meta.createdAt)));
  assert.ok(!Number.isNaN(Date.parse(meta.updatedAt)));
}));

test("显式分享只导出当前技能正文和引用，其他用户可读取", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  await mkdir(root);
  const store = new SkillStore(storage, { ...options, shareDir: root });
  const first = await store.save({ name: "daily-summary", content: content(), references: { "references/old.md": "旧资料" } }, user);
  await store.save({ name: first.name, content: content(first.name, "新版流程"), references: { "references/check.md": "核验新版" }, revision: first.revision }, user);
  assert.deepEqual(await store.share("personal/daily-summary"), { shared: "daily-summary" });
  assert.deepEqual((await readdir(join(root, first.name))).sort(), ["SKILL.md", "references"]);
  assert.equal(await readFile(join(root, first.name, "SKILL.md"), "utf8"), content(first.name, "新版流程"));
  assert.deepEqual(await readdir(join(root, first.name, "references")), ["check.md"]);
  const other = new SkillStore(new PersonalStorage(dir, { channel: "aun", peerId: "two.agentid.cn" }, async () => undefined), { ...options, readDirs: [root] });
  const sharedSkill = (await other.list())[0];
  assert.equal(sharedSkill.source, "shared");
  assert.equal((await other.read(sharedSkill.id, "references/check.md")).content, "核验新版");
}));

test("分享未配置或同名时拒绝且不覆盖已有内容", async () => fixture(async (dir, storage, store) => {
  await store.save({ name: "daily-summary", content: content() }, user);
  await assert.rejects(store.share("personal/daily-summary"), /分享目录|未配置/);
  const root = join(dir, "shared");
  await shared(root, "daily-summary", "daily-summary", content("daily-summary", "共享目录中的旧内容"));
  const configured = new SkillStore(storage, { ...options, shareDir: root });
  await assert.rejects(configured.share("personal/daily-summary"), /已存在|重名/);
  assert.equal(await readFile(join(root, "daily-summary", "SKILL.md"), "utf8"), content("daily-summary", "共享目录中的旧内容"));
}));

test("分享期间技能修订发生变化时拒绝导出混合内容", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  await mkdir(root);
  const store = new SkillStore(storage, { ...options, shareDir: root });
  const first = await store.save({ name: "daily-summary", content: content("daily-summary", "旧正文"), references: { "references/check.md": "旧引用" } }, user);
  const read = storage.read.bind(storage);
  let updated = false;
  storage.read = async (path, maxBytes) => {
    if (path === "skills/daily-summary/references/check.md" && !updated) {
      updated = true;
      await store.save({ name: first.name, content: content(first.name, "新正文"), references: { "references/check.md": "新引用" }, revision: first.revision }, user);
    }
    return read(path, maxBytes);
  };
  await assert.rejects(store.share(first.id), /技能已更新/);
  assert.equal(updated, true);
  assert.deepEqual(await readdir(root), []);
}));

test("分享期间授权失效会清理未完成目录，且共享技能不能再次发布", async () => fixture(async (dir, storage, store) => {
  const root = join(dir, "shared");
  await mkdir(root);
  const configured = new SkillStore(storage, { ...options, shareDir: root });
  const saved = await configured.save({ name: "daily-summary", content: content(), references: { "references/check.md": "检查结果" } }, user);
  let checks = 0;
  await assert.rejects(configured.share(saved.id, async () => {
    if (++checks === 3) throw new Error("请求已取消");
  }), /取消/);
  assert.deepEqual(await readdir(root), []);
  checks = 0;
  await assert.rejects(configured.share(saved.id, async () => {
    if (++checks === 6) throw new Error("请求已取消");
  }), /取消/);
  assert.deepEqual(await readdir(root), []);

  const sharedRoot = join(dir, "incoming");
  await shared(sharedRoot, "external");
  const reader = new SkillStore(storage, { ...options, readDirs: [sharedRoot], shareDir: root });
  const readOnlySkill = (await reader.list()).find(skill => skill.source === "shared")!;
  await assert.rejects(reader.share(readOnlySkill.id), /只有个人技能/);
  assert.deepEqual(await readdir(root), []);
}));

test("更新必须匹配修订号，整目录替换引用并恢复上一版", async () => fixture(async (_, storage, store) => {
  const first = await store.save({ name: "daily-summary", content: content(), references: { "references/old.md": "旧参考" } }, user);
  await assert.rejects(store.save({ name: first.name, content: content(first.name, "新正文") }, user), /修订/);
  const second = await store.save({ name: first.name, content: content(first.name, "新正文"), revision: first.revision, references: { "references/new.md": "新参考" } }, { ...user, verified: true });
  assert.equal(second.revision, 2);
  assert.equal(await storage.read("skills/daily-summary/references/old.md"), undefined);
  await assert.rejects(store.save({ name: first.name, content: content(), revision: 1 }, user), /修订/);
  const restored = await store.restore(second.id);
  assert.equal(restored.revision, 3);
  assert.equal(restored.verified, false);
  assert.equal((await store.read(restored.id)).content, content());
  assert.equal((await store.read(restored.id, "references/old.md")).content, "旧参考");
  assert.equal(await storage.read("skills/daily-summary/references/new.md"), undefined);
}));

test("自动学习按 draft、auto、off 与真实工具验证决定启用", async () => fixture(async (_, storage, store) => {
  assert.equal((await store.save({ name: "daily-summary", content: content() }, agent)).state, "draft");
  const auto = new SkillStore(storage, { ...options, learnMode: "auto" });
  assert.equal((await auto.save({ name: "unverified", content: content("unverified") }, agent)).state, "draft");
  assert.equal((await auto.save({ name: "verified", content: content("verified") }, { ...agent, verified: true })).state, "active");
  const off = new SkillStore(storage, { ...options, learnMode: "off" });
  await assert.rejects(off.save({ name: "blocked", content: content("blocked") }, agent), /自动学习.*关闭/);
  assert.equal((await off.save({ name: "manual", content: content("manual") }, user)).state, "active");
  assert.equal((await store.setEnabled("daily-summary", true)).state, "active");
  assert.equal((await store.setEnabled("daily-summary", false)).state, "disabled");
}));

test("关闭技能功能拒绝所有加载保存入口并保留文件", async () => fixture(async (_, storage, store) => {
  await store.save({ name: "daily-summary", content: content() }, user);
  const disabled = new SkillStore(storage, { ...options, enabled: false });
  for (const operation of [() => disabled.list(), () => disabled.read("daily-summary"), () => disabled.reload(), () => disabled.save({ name: "other", content: content("other") }, user), () => disabled.setEnabled("daily-summary", true), () => disabled.restore("daily-summary")]) await assert.rejects(operation(), /技能.*关闭/);
  assert.equal((await store.list()).length, 1);
}));

test("共享技能只扫描一层分类，来源标识稳定，重名要求完整标识", async () => fixture(async (dir, storage, store) => {
  const root = join(dir, "shared");
  await shared(root, "daily-summary");
  await shared(root, "分类/other", "other");
  await shared(root, "分类/深层/hidden", "hidden");
  await shared(root, "broken", "broken", "---\nname: [invalid\n---\n坏文件");
  await store.save({ name: "daily-summary", content: content() }, user);
  const combined = new SkillStore(storage, { ...options, readDirs: [root] });
  const list = await combined.list();
  assert.equal(list.length, 3);
  assert.ok(list.find(s => s.name === "other")!.id.startsWith("shared/"));
  const external = list.find(s => s.source === "shared" && s.name === "daily-summary")!;
  await assert.rejects(combined.read("daily-summary"), /歧义|重名/);
  assert.equal((await combined.read(external.id)).content, content());
  await assert.rejects(combined.restore(external.id), /共享.*只读/);
  assert.equal((await new SkillStore(storage, { ...options, readDirs: [root] }).list()).find(s => s.source === "shared" && s.name === external.name)!.id, external.id);
}));

test("同一共享根目录内同名技能不可静默覆盖", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  await shared(root, "first", "same");
  await shared(root, "分组/second", "same");
  const store = new SkillStore(storage, { ...options, readDirs: [root] });
  // 重名技能从列表隐藏，但诊断必须报告冲突并说明管理员解决方式。
  assert.equal((await store.list()).filter(s => s.name === "same").length, 0);
  const hash = createHash("sha256").update(await realpath(root)).digest("hex").slice(0, 16);
  assert.ok(store.diagnostics().some(warning => warning.includes(`shared/${hash}/same`) && warning.includes("管理员")), store.diagnostics().join("\n"));
  await assert.rejects(store.read("same"), /同名冲突被隐藏/);
  await assert.rejects(store.read(`shared/${hash}/same`), /同名冲突被隐藏/);
}));

test("共享停用只影响本人且不改共享文件，跨实例状态更新不丢失", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  await shared(root, "one");
  await shared(root, "two");
  const opts = { ...options, readDirs: [root] };
  const one = new SkillStore(storage, opts);
  const two = new SkillStore(new PersonalStorage(dir, { channel: "aun", peerId: "two.agentid.cn" }, async () => undefined), opts);
  const list = await one.list();
  await Promise.all(list.map(s => new SkillStore(storage, opts).setEnabled(s.id, false)));
  assert.ok((await one.list()).every(s => s.state === "disabled"));
  assert.ok((await two.list()).every(s => s.state === "active"));
  assert.equal(await readFile(join(root, "one/SKILL.md"), "utf8"), content("one"));
  assert.equal((await one.setEnabled(list[0].id, true)).state, "active");
}));

test("技能元数据、名称、引用路径和所有内容容量在写入前校验", async () => fixture(async (_, storage, store) => {
  for (const name of ["../bad", "Upper", "bad_name", "a".repeat(65), "-bad", "bad-"]) await assert.rejects(store.save({ name, content: content(name) }, user), /名称/);
  for (const text of ["无元数据", "---\nname: daily-summary\ndescription: [oops\n---\n正文", content().replace("description: >-", "description: 123\nignored: >-"), content("different"), content().replace("name: daily-summary", "name: daily-summary\nname: daily-summary")]) await assert.rejects(store.save({ name: "daily-summary", content: text }, user), /元数据|名称|描述/);
  for (const path of ["../secret.md", "references/../../secret.md", "scripts/run.md", "References/run.md", "references/run.sh", "references\\bad.md", "/references/abs.md"]) await assert.rejects(store.save({ name: "daily-summary", content: content(), references: { [path]: "正文" } }, user), /引用|路径/);
  await assert.rejects(store.save({ name: "daily-summary", content: content("daily-summary", "字".repeat(6000)) }, user), /容量|大小|上限/);
  await assert.rejects(store.save({ name: "daily-summary", content: content(), references: { "references/large.md": "字".repeat(11000) } }, user), /容量|大小|上限/);
  await assert.rejects(store.save({ name: "daily-summary", content: content(), references: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`references/${i}.md`, "正文"])) }, user), /引用|上限/);
  await assert.rejects(store.save({ name: "daily-summary", content: content(), references: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`references/${i}.md`, "字".repeat(10922)])) }, user), /容量|大小|上限/);
  assert.equal((await storage.list("skills")).length, 0);
}));

test("不读取脚本和越界引用，拒绝共享符号链接", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  const path = await shared(root, "daily-summary");
  await mkdir(join(path, "references"));
  await writeFile(join(dir, "secret.md"), "不得泄露");
  await writeFile(join(path, "references/good.md"), "可读资料 $(touch /tmp/禁止执行)");
  await symlink(join(dir, "secret.md"), join(path, "references/escape.md"));
  await symlink(path, join(root, "linked"));
  await writeFile(join(path, "run.sh"), "禁止执行");
  const store = new SkillStore(storage, { ...options, readDirs: [root] });
  const list = await store.list();
  assert.equal(list.length, 1);
  const id = list[0].id;
  assert.deepEqual((await store.read(id)).references, ["references/good.md"]);
  assert.ok((await store.read(id, "references/good.md")).content.includes("$(touch"));
  for (const file of ["references/escape.md", "../secret.md", "references/../../secret.md", "run.sh", "meta.json"]) await assert.rejects(store.read(id, file), /引用|路径|允许/);
  await shared(root, "external", "external");
  await rm(join(root, "external/SKILL.md"));
  await symlink(join(dir, "secret.md"), join(root, "external/SKILL.md"));
  await store.reload();
  assert.equal((await store.list()).length, 1);
}));

test("个人文件损坏不阻塞其他技能，读取仍每次检查授权", async () => fixture(async (dir, storage, store) => {
  await store.save({ name: "good", content: content("good") }, user);
  await storage.replaceDirectory("skills/broken", () => ({ files: { "SKILL.md": "损坏文件", "meta.json": "{}" }, result: undefined }));
  assert.deepEqual((await store.list()).map(s => s.name), ["good"]);
  let allowed = true;
  const guarded = new SkillStore(new PersonalStorage(dir, { channel: "aun", peerId: "one.agentid.cn" }, async () => { if (!allowed) throw new Error("授权已撤销"); }), options);
  await guarded.list();
  allowed = false;
  await assert.rejects(guarded.list(), /授权/);
  await assert.rejects(guarded.read("good"), /授权/);
  await assert.rejects(guarded.save({ name: "new", content: content("new") }, user), /授权/);
}));

test("个人技能数上限跨实例并发不超限且不覆盖旧内容", async () => fixture(async (dir, storage, store) => {
  await storage.replaceDirectory("skills", () => ({ files: Object.fromEntries(Array.from({ length: 49 }, (_, i) => {
    const name = `skill-${i}`;
    const timestamp = new Date().toISOString();
    return [[`${name}/SKILL.md`, content(name)], [`${name}/meta.json`, JSON.stringify({ state: "active", revision: 1, verified: false, source: "user", sessionId: "会话一", createdAt: timestamp, updatedAt: timestamp })]];
  }).flat()), result: undefined }));
  const other = new SkillStore(new PersonalStorage(dir, { channel: "aun", peerId: "one.agentid.cn" }, async () => undefined), options);
  const results = await Promise.allSettled([store.save({ name: "last-one", content: content("last-one") }, user), other.save({ name: "last-two", content: content("last-two") }, user)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await store.list()).length, 50);
  assert.equal((await store.read("skill-0")).content, content("skill-0"));
  assert.equal((await storage.list("skills")).filter(e => e.directory).length, 50);
}));

test("共享目录数、绝对路径与单目录扫描上限明确拒绝", async () => fixture(async (dir, storage) => {
  assert.throws(() => new SkillStore(storage, { ...options, readDirs: Array.from({ length: 9 }, (_, i) => join(dir, String(i))) }), /目录|上限/);
  assert.throws(() => new SkillStore(storage, { ...options, readDirs: ["relative"] }), /绝对|目录/);
  assert.throws(() => new SkillStore(storage, { ...options, readDirs: [""] }), /绝对|目录/);
  const root = join(dir, "shared");
  await Promise.all(Array.from({ length: 513 }, (_, i) => shared(root, `skill-${i}`)));
  await assert.rejects(new SkillStore(storage, { ...options, readDirs: [root] }).reload(), /512|扫描.*上限/);
}));

test("共享元数据读取总量超过八 MiB 时明确拒绝", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  const text = content("large", "x".repeat(16 * 1024 + 1 - Buffer.byteLength(content("large", ""))));
  assert.equal(Buffer.byteLength(text), 16 * 1024 + 1);
  await Promise.all(Array.from({ length: 512 }, (_, i) => shared(root, `skill-${i}`, "large", text)));
  const store = new SkillStore(storage, { ...options, readDirs: [root] });
  await assert.rejects(store.reload(), /元数据|容量|上限/);
}));

test("共享内容改变后重载生效，符号链接替换不能借旧标识读取", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  const path = await shared(root, "daily-summary");
  const store = new SkillStore(storage, { ...options, readDirs: [root] });
  const id = (await store.list())[0].id;
  await writeFile(join(path, "SKILL.md"), content("daily-summary", "更新后的流程"));
  await store.reload();
  assert.match((await store.read(id)).content, /更新后的流程/);
  await rm(path, { recursive: true });
  const outside = await shared(dir, "outside", "daily-summary", content("daily-summary", "不得泄露"));
  await symlink(outside, path);
  await assert.rejects(store.read(id), /不存在|路径|符号链接/);
}));

test("跨实例更新同一修订号只成功一次，写入撤权不损坏旧技能", async () => fixture(async (dir, storage, store) => {
  const first = await store.save({ name: "daily-summary", content: content() }, user);
  const other = new SkillStore(new PersonalStorage(dir, { channel: "aun", peerId: "one.agentid.cn" }, async () => undefined), options);
  const results = await Promise.allSettled([store.save({ name: first.name, content: content(first.name, "更新一"), revision: 1 }, user), other.save({ name: first.name, content: content(first.name, "更新二"), revision: 1 }, user)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const previous = await store.read(first.id);
  let checks = 0;
  const revoked = new SkillStore(new PersonalStorage(dir, { channel: "aun", peerId: "one.agentid.cn" }, async () => { if (++checks >= 3) throw new Error("授权已撤销"); }), options);
  await assert.rejects(revoked.save({ name: first.name, content: content(first.name, "未授权的新正文"), revision: previous.revision }, user), /授权/);
  assert.equal((await store.read(first.id)).content, previous.content);
  assert.equal((await store.read(first.id)).revision, previous.revision);
  assert.equal((await storage.list("skills")).length, 1);
}));

test("损坏与超大个人技能独立跳过，不隐藏有效技能", async () => fixture(async (_, storage, store) => {
  await store.save({ name: "good", content: content("good") }, user);
  await storage.replaceDirectory("skills/oversized", () => ({ files: { "SKILL.md": "x".repeat(16 * 1024 + 1), "meta.json": "{}" }, result: undefined }));
  await storage.replaceDirectory("skills/invalid-meta", () => ({ files: { "SKILL.md": content("invalid-meta"), "meta.json": '{"private":' }, result: undefined }));
  assert.deepEqual((await store.list()).map(s => s.name), ["good"]);
}));

test("损坏共享技能的特殊文件与不可读引用不阻塞其他技能", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  await shared(root, "good");
  const bad = await shared(root, "bad");
  await mkdir(join(bad, "references"));
  await writeFile(join(bad, "references/too-large.md"), "x".repeat(32 * 1024 + 1));
  const linked = await shared(root, "linked-body");
  await rm(join(linked, "SKILL.md"));
  await symlink(join(root, "good/SKILL.md"), join(linked, "SKILL.md"));
  const store = new SkillStore(storage, { ...options, readDirs: [root] });
  assert.ok((await store.list()).some(s => s.name === "good"));
  await assert.rejects(store.read("bad"), /引用.*容量|上限/);
  assert.equal((await store.read("good")).content, content("good"));
}));

test("共享技能符号链接作为分类路径时不能阻塞有效技能", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  await shared(root, "good");
  const path = await shared(root, "broken");
  await rm(join(path, "SKILL.md"));
  await symlink(join(dir, "missing.md"), join(path, "SKILL.md"));
  const store = new SkillStore(storage, { ...options, readDirs: [root] });
  assert.deepEqual((await store.list()).map(s => s.name), ["good"]);
}));

test("个人技能正文被符号链接替换时隔离损坏技能", async () => fixture(async (dir, storage, store) => {
  await store.save({ name: "good", content: content("good") }, user);
  await store.save({ name: "broken", content: content("broken") }, user);
  const users = await import("node:fs/promises").then(fs => fs.readdir(join(dir, "users")));
  const file = join(dir, "users", users[0], "skills/broken/SKILL.md");
  await rm(file);
  await symlink(join(dir, "private.md"), file);
  assert.deepEqual((await store.list()).map(s => s.name), ["good"]);
  await assert.rejects(store.read("broken"), /不存在|损坏/);
}));

test("共享目录受控扫描不遍历无限分类空目录", async () => fixture(async (dir, storage) => {
  const root = join(dir, "shared");
  await Promise.all(Array.from({ length: 9 }, (_, i) => Promise.all(Array.from({ length: 1024 }, (_, j) => mkdir(join(root, `group-${i}`, `empty-${j}`), { recursive: true })))));
  await assert.rejects(new SkillStore(storage, { ...options, readDirs: [root] }).reload(), /扫描.*上限/);
}));

test("YAML 多行和别名可解析，正文自报状态不能冒充宿主证据", async () => fixture(async (_, storage, store) => {
  const text = '---\nname: yaml-alias\ndetail: &description 中文说明\ndescription: *description\nstate: active\nverified: true\n---\n# 流程\n仅视为正文。\n';
  const saved = await store.save({ name: "yaml-alias", content: text }, { ...agent, activate: true, verified: false });
  assert.equal(saved.description, "中文说明");
  assert.equal(saved.state, "draft");
  assert.equal(saved.verified, false);
  assert.equal((await new SkillStore(storage, options).read(saved.id)).content, text);
  await assert.rejects(store.save({ name: "no-evidence", content: content("no-evidence") }, { ...user, sessionId: "" }), /依据/);
  await assert.rejects(store.restore(saved.id), /元数据|上一版/);
  assert.equal((await store.read(saved.id)).revision, 1);
}));

test("损坏技能和缺失共享目录留下固定诊断，不影响有效条目", async () => fixture(async (dir, storage, store) => {
  await store.save({ name: "good", content: content("good") }, user);
  await storage.replaceDirectory("skills/broken", () => ({ files: { "SKILL.md": "隐私正文损坏", "meta.json": "{}" }, result: undefined }));
  const root = join(dir, "shared-private-path");
  await shared(root, "shared-good");
  await shared(root, "shared-broken", "shared-broken", "隐私共享正文损坏");
  const scanned = new SkillStore(storage, { ...options, readDirs: [root, join(dir, "missing-private-path")] });
  assert.deepEqual(scanned.diagnostics(), []);
  assert.deepEqual((await scanned.list()).map(entry => entry.name).sort(), ["good", "shared-good"]);
  const diagnostics = scanned.diagnostics();
  assert.equal(diagnostics.length, 3);
  assert.ok(diagnostics.every(message => /技能|共享目录/.test(message)));
  assert.doesNotMatch(JSON.stringify(diagnostics), /隐私|shared-private-path|missing-private-path|ENOENT|YAML/);
  assert.ok(!JSON.stringify(diagnostics).includes(dir));
  await storage.replaceDirectory("skills/broken", () => ({ files: {}, result: undefined }));
  await rm(join(root, "shared-broken"), { recursive: true });
  await mkdir(join(dir, "missing-private-path"));
  await scanned.reload();
  assert.equal(scanned.diagnostics().length, 1);
  assert.equal(diagnostics.length, 3);
}));

test("共享根目录不是目录时只记录固定诊断", async () => fixture(async (dir, storage) => {
  const file = join(dir, "private-location.txt");
  await writeFile(file, "私人正文");
  const store = new SkillStore(storage, { ...options, readDirs: [file] });
  await store.reload();
  assert.deepEqual(await store.list(), []);
  assert.equal(store.diagnostics().length, 1);
  assert.doesNotMatch(JSON.stringify(store.diagnostics()), /private-location|私人正文|ENOTDIR/);
}));

test("引用深度预留技能目录和上一版前缀，超限首次保存及更新均不落盘", async () => fixture(async (_, storage, store) => {
  for (const path of ["references/a/b/c/d/note.md", "references/a/b/c/d/e/note.md"]) {
    await assert.rejects(store.save({ name: "too-deep", content: content("too-deep"), references: { [path]: "超限参考" } }, user), /引用|路径|深度/);
    assert.equal(await storage.read("skills/too-deep/SKILL.md"), undefined);
  }
  const path = "references/a/b/c/note.md";
  const saved = await store.save({ name: "daily-summary", content: content(), references: { [path]: "旧参考" } }, user);
  assert.equal((await store.read(saved.id, path)).content, "旧参考");
  const oldMeta = await storage.read("skills/daily-summary/meta.json");
  await assert.rejects(store.save({ name: saved.name, content: content(saved.name, "不可落盘"), revision: saved.revision, references: { "references/a/b/c/d/note.md": "超限参考" } }, user), /引用|路径|深度/);
  assert.equal(await storage.read("skills/daily-summary/meta.json"), oldMeta);
  assert.equal((await store.read(saved.id)).content, content());
  const updated = await store.save({ name: saved.name, content: content(saved.name, "新正文"), revision: saved.revision, references: { [path]: "新参考" } }, user);
  assert.equal((await store.read(updated.id, path)).content, "新参考");
  const restored = await store.restore(updated.id);
  assert.equal(restored.revision, 3);
  assert.equal((await store.read(restored.id)).content, content());
  assert.equal((await store.read(restored.id, path)).content, "旧参考");
}));

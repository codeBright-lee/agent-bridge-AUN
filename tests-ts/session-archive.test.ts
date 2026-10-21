import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionArchive, SESSION_ARCHIVE_LIMITS, type RecordSessionTurn } from "../src-ts/session-archive";

const now = Date.parse("2026-10-21T12:00:00.000Z");
function turn(overrides: Partial<RecordSessionTurn> = {}): RecordSessionTurn {
  return { sessionId: "会话一", agentPlugin: "workbuddy", channel: "aun", principal: "用户一", source: "aun:本端:聊天:对端:话题", time: new Date(now).toISOString(), role: "user", text: "用户正文", completed: true, messageId: "消息一", ...overrides };
}
async function temporary(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mab-session-archive-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("归档默认关闭且不会创建包含正文的文件", () => temporary(async (root) => {
  const archive = new SessionArchive(root);
  await archive.recordTurn(turn());
  assert.deepEqual(await readdir(root), []);
  assert.equal((await archive.listSessions()).total, 0);
}));

test("只保存完成轮次，附件去除字节且消息与请求重试去重", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn({ completed: false }));
  const data = Buffer.from("不应保存附件字节");
  const attachment = { filename: "报告.pdf", contentType: "application/pdf", sizeBytes: data.length, data };
  await Promise.all([
    archive.recordTurn(turn({ attachments: [attachment], requestId: "请求一" })),
    archive.recordTurn(turn({ messageId: "重发消息", requestId: "请求一" })),
    archive.recordTurn(turn({ role: "assistant", messageId: "回复一", requestId: "请求一", text: "完成回复" })),
  ]);
  const loaded = new SessionArchive(root, { enabled: true, now: () => now });
  const page = await loaded.readSession("会话一");
  assert.equal(page.turns.length, 2);
  assert.deepEqual(page.turns[0].attachments, [{ filename: "报告.pdf", contentType: "application/pdf", sizeBytes: data.length }]);
  assert.equal(page.session?.source, turn().source);
  assert.equal(page.session?.principal, "用户一");
  assert.equal(page.complete, true);
  for (const filename of await readdir(root)) {
    assert.equal((await stat(join(root, filename))).mode & 0o777, 0o600);
    assert.equal((await readFile(join(root, filename), "utf8")).includes("不应保存附件字节"), false);
  }
}));

test("会话身份不可跨来源复用，非法角色不能落盘", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  await assert.rejects(archive.recordTurn(turn({ source: "其他来源" })), /来源/);
  await assert.rejects(archive.recordTurn(turn({ role: "system" as "user" })), /角色/);
  assert.equal((await archive.readSession("会话一")).turns.length, 1);
}));

test("固定默认上限且 UTF-8 超限正文明确标记截断", () => temporary(async (root) => {
  assert.equal(SESSION_ARCHIVE_LIMITS.maxTextBytes, 64 * 1024);
  assert.equal(SESSION_ARCHIVE_LIMITS.maxSessionBytes, 8 * 1024 * 1024);
  assert.equal(SESSION_ARCHIVE_LIMITS.maxTotalBytes, 256 * 1024 * 1024);
  assert.equal(SESSION_ARCHIVE_LIMITS.retentionDays, 30);
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn({ text: "中".repeat(30_000) }));
  const page = await archive.readSession("会话一");
  assert.ok(Buffer.byteLength(page.turns[0].text) <= 64 * 1024);
  assert.equal(page.turns[0].text.includes("�"), false);
  assert.equal(page.complete, false);
  assert.ok(page.missingReasons.some((reason) => reason.includes("文本")));
}));

test("会话字节与轮数上限拒绝继续保存并暴露缺口", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now, limits: { maxSessionBytes: 1024, maxTurnsPerSession: 2 } });
  for (let i = 0; i < 4; i++) await archive.recordTurn(turn({ messageId: `${i}`, text: "长".repeat(100) }));
  const page = await archive.readSession("会话一");
  assert.ok(page.turns.length > 0 && page.turns.length <= 2);
  assert.equal(page.complete, false);
  const files = (await readdir(root)).filter((name) => name.endsWith(".jsonl"));
  assert.ok((await stat(join(root, files[0]))).size <= 1024);
}));

test("总字节与会话数上限会清理旧会话并标记目录不完整", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now, limits: { maxTotalBytes: 1500, maxSessions: 2 } });
  for (let i = 0; i < 5; i++) await archive.recordTurn(turn({ sessionId: `${i}`, messageId: `${i}`, time: new Date(now + i).toISOString(), text: "长".repeat(100) }));
  const page = await archive.listSessions();
  assert.ok(page.total > 0 && page.total <= 2);
  assert.equal(page.complete, false);
  let bytes = 0;
  for (const filename of await readdir(root)) bytes += (await stat(join(root, filename))).size;
  assert.ok(bytes <= 1500);
}));

test("分页上限为五十个会话和一百条消息且来源过滤发生在分页前", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  for (let i = 0; i < 55; i++) await archive.recordTurn(turn({ sessionId: `会话${i}`, messageId: `${i}` }));
  for (let i = 0; i < 101; i++) await archive.recordTurn(turn({ sessionId: "分页会话", messageId: `${i}`, source: "独立来源" }));
  const list = await archive.listSessions({ limit: 100 });
  assert.equal(list.sessions.length, 50);
  assert.equal(list.hasNext, true);
  assert.equal((await archive.listSessions({ sources: ["独立来源"] })).total, 1);
  const first = await archive.readSession("分页会话", { limit: 500 });
  assert.equal(first.turns.length, 100);
  assert.equal(first.hasNext, true);
  assert.equal((await archive.readSession("分页会话", { page: 2 })).turns.length, 1);
}));

test("保留期逐条清理进行中的旧历史并保留不完整标记", () => temporary(async (root) => {
  let clock = now - 31 * 86400_000;
  const archive = new SessionArchive(root, { enabled: true, now: () => clock });
  await archive.recordTurn(turn({ time: new Date(clock).toISOString() }));
  clock = now;
  await archive.recordTurn(turn({ messageId: "新消息", text: "保留", time: new Date(now).toISOString() }));
  await archive.prune();
  const page = await archive.readSession("会话一");
  assert.deepEqual(page.turns.map((item) => item.text), ["保留"]);
  assert.equal(page.complete, false);
  assert.ok(page.missingReasons.some((reason) => reason.includes("过期")));
}));

test("损坏和缺失正文显式报告不完整，删除和清空可重启验证", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const filename = (await readdir(root)).find((name) => name.endsWith(".jsonl"))!;
  await appendFile(join(root, filename), "{坏行\n");
  const page = await archive.readSession("会话一");
  assert.equal(page.turns.length, 1);
  assert.equal(page.complete, false);
  assert.ok(page.missingReasons.some((reason) => reason.includes("损坏")));
  await rm(join(root, filename));
  assert.equal((await archive.readSession("会话一")).complete, false);
  await archive.deleteSession("会话一");
  assert.equal((await new SessionArchive(root).listSessions()).total, 0);
  await archive.recordTurn(turn({ sessionId: "二" }));
  await archive.clear();
  assert.equal((await new SessionArchive(root).listSessions()).total, 0);
  assert.equal((await readdir(root)).filter((name) => name.endsWith(".jsonl")).length, 0);
}));

test("损坏目录不会伪装成完整空列表或覆盖原文件", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const filename = (await readdir(root)).find((name) => name.endsWith(".json"))!;
  await appendFile(join(root, filename), "坏数据");
  const broken = new SessionArchive(root, { enabled: true, now: () => now });
  assert.equal((await broken.listSessions()).complete, false);
  await assert.rejects(broken.recordTurn(turn({ sessionId: "新会话" })), /目录/);
  assert.ok((await readFile(join(root, filename), "utf8")).endsWith("坏数据"));
}));

test("启停设置与写入按调用顺序执行，目录快照不被后续更新改变", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { now: () => now });
  archive.setEnabled(true);
  const pending = archive.recordTurn(turn());
  archive.setEnabled(false);
  await pending;
  await archive.recordTurn(turn({ messageId: "不保存" }));
  const snapshot = await archive.snapshotSessions();
  assert.equal(snapshot.sessions[0].turnCount, 1);
  archive.setEnabled(true);
  await archive.recordTurn(turn({ messageId: "保存" }));
  assert.equal(snapshot.sessions[0].turnCount, 1);
  assert.equal((await archive.readSession("会话一")).turns.length, 2);
}));

test("会话数拒录不删除现有会话，单会话不完整不影响目录可信度", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now, limits: { maxSessions: 1, maxTextBytes: 4 } });
  await archive.recordTurn(turn());
  assert.equal((await archive.listSessions()).complete, true);
  assert.equal((await archive.readSession("会话一")).complete, false);
  await archive.recordTurn(turn({ sessionId: "会话二" }));
  assert.equal((await archive.listSessions()).sessions[0].sessionId, "会话一");
  assert.equal((await archive.listSessions()).complete, false);
}));

test("写入失败不会假装成功且保留可查询的缺口", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const filename = (await readdir(root)).find((name) => name.endsWith(".jsonl"))!;
  await rm(join(root, filename));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(root, filename));
  await assert.rejects(archive.recordTurn(turn({ messageId: "写入失败" })));
  const page = await archive.readSession("会话一");
  assert.equal(page.complete, false);
  assert.ok(page.missingReasons.some((reason) => reason.includes("写入失败")));
}));

test("闲置超过保留期后所有查询入口先清理过期正文", () => temporary(async (root) => {
  for (const query of ["read", "list", "snapshot"]) {
    let clock = now;
    const path = join(root, query);
    const archive = new SessionArchive(path, { enabled: true, now: () => clock });
    await archive.recordTurn(turn());
    clock += 31 * 86400_000;
    if (query === "read") {
      const page = await archive.readSession("会话一");
      assert.equal(page.turns.length, 0);
      assert.equal(page.complete, false);
    } else if (query === "list") assert.equal((await archive.listSessions()).total, 0);
    else assert.equal((await archive.snapshotSessions()).sessions.length, 0);
    assert.equal((await readdir(path)).some((file) => file.endsWith(".jsonl")), false);
  }
}));

test("保留期刚届满且距离上次清理不到一小时也不能读取", () => temporary(async (root) => {
  let clock = now;
  const archive = new SessionArchive(root, { enabled: true, now: () => clock });
  await archive.recordTurn(turn({ time: new Date(now - 30 * 86400_000 + 1000).toISOString() }));
  await archive.prune();
  clock += 1001;
  assert.equal((await archive.readSession("会话一")).turns.length, 0);
}));

test("合法 JSON 中的损坏目录字段会被标记且拒绝覆盖", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const path = join(root, "metadata.json");
  const original = JSON.parse(await readFile(path, "utf8"));
  for (const mutate of [
    (value: any) => { value.sessions = []; },
    (value: any) => { value.sessions["会话一"] = null; },
    (value: any) => { value.sessions["会话一"].title = { 无效: true }; },
    (value: any) => { value.sessions["会话一"].firstSeenAt = 2026; },
    (value: any) => { value.sessions["会话一"].incomplete = "错误"; },
    (value: any) => { value.sessions["会话一"].turnCount = 1.2; },
  ]) {
    const metadata = structuredClone(original);
    mutate(metadata);
    await writeFile(path, JSON.stringify(metadata));
    const broken = new SessionArchive(root, { enabled: true, now: () => now });
    assert.equal((await broken.listSessions()).complete, false);
    await assert.rejects(broken.recordTurn(turn()), /目录/);
  }
}));

test("记录中的非法时间和附件元数据不能作为正文返回", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const file = join(root, (await readdir(root)).find((name) => name.endsWith(".jsonl"))!);
  const original = JSON.parse((await readFile(file, "utf8")).trim());
  for (const patch of [{ time: 2026 }, { attachments: {} }, { attachments: [null] }, { attachments: [{ filename: 123, contentType: "text/plain", sizeBytes: 5 }] }, { attachments: [{ filename: "报告", contentType: "text/plain", sizeBytes: -1 }] }]) {
    await writeFile(file, `${JSON.stringify({ ...original, ...patch })}\n`);
    const page = await archive.readSession("会话一");
    assert.equal(page.turns.length, 0);
    assert.equal(page.complete, false);
  }
}));

test("超大归档文件在读入前拒绝且返回不完整", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const file = join(root, (await readdir(root)).find((name) => name.endsWith(".jsonl"))!);
  await truncate(file, SESSION_ARCHIVE_LIMITS.maxSessionBytes + 1);
  const page = await archive.readSession("会话一");
  assert.equal(page.turns.length, 0);
  assert.equal(page.complete, false);
  assert.ok(page.missingReasons.some((reason) => reason.includes("大小")));
  await truncate(join(root, "metadata.json"), 8 * 1024 * 1024 + 1);
  assert.equal((await new SessionArchive(root, { now: () => now }).snapshotSessions()).complete, false);
}));

test("拒录产生的完整性元数据同样受总磁盘字节上限约束", () => temporary(async (root) => {
  const initial = new SessionArchive(root, { enabled: true, now: () => now });
  await initial.recordTurn(turn());
  let bytes = 0;
  for (const filename of await readdir(root)) bytes += (await stat(join(root, filename))).size;
  const archive = new SessionArchive(root, { enabled: true, now: () => now, limits: { maxTotalBytes: bytes, maxTurnsPerSession: 1 } });
  await archive.recordTurn(turn({ messageId: "超额" }));
  let after = 0;
  for (const filename of await readdir(root)) after += (await stat(join(root, filename))).size;
  assert.ok(after <= bytes, `${after} > ${bytes}`);
}));

test("删除正文失败时保留原目录并明确报告缺口", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const file = join(root, (await readdir(root)).find((name) => name.endsWith(".jsonl"))!);
  await rm(file);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(file);
  await assert.rejects(archive.deleteSession("会话一"));
  assert.equal((await archive.listSessions()).total, 1);
  assert.equal((await archive.readSession("会话一")).complete, false);
  assert.equal((await new SessionArchive(root, { now: () => now }).listSessions()).total, 1);
}));

test("整轮批量归档和读取串行执行，读取不会看到半轮", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  const response = turn({ role: "assistant", messageId: "回复", text: "完整回复" });
  const writing = archive.recordTurns([turn(), response]);
  const reading = archive.readSession("会话一");
  await writing;
  assert.deepEqual((await reading).turns.map((item) => item.role), ["user", "assistant"]);
  const before = archive.readSession("会话一");
  const next = archive.recordTurns([turn({ messageId: "下一问" }), turn({ ...response, messageId: "下一答" })]);
  assert.equal((await before).turns.length, 2);
  await next;
  assert.equal((await archive.readSession("会话一")).turns.length, 4);
}));

test("整轮归档中途写入失败时已写入部分明确不完整", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const file = join(root, (await readdir(root)).find((name) => name.endsWith(".jsonl"))!);
  await rm(file);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(file);
  await assert.rejects(archive.recordTurns([turn({ messageId: "新消息" }), turn({ messageId: "失败" })]));
  assert.equal((await archive.readSession("会话一")).complete, false);
}));

test("查询已经启动时后续批量写入删除及清空必须等待整个快照读取", () => temporary(async (root) => {
  for (const query of ["read", "list", "snapshot"]) {
    for (const mutation of ["record", "delete", "clear"]) {
      const archive = new SessionArchive(join(root, `${query}-${mutation}`), { enabled: true, now: () => now });
      await archive.recordTurn(turn());
      let release!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const entered = new Promise<void>((resolve) => { started = resolve; });
      const internal = archive as unknown as { loadMetadata(): Promise<unknown> };
      const loadMetadata = internal.loadMetadata.bind(archive);
      let loads = 0;
      let mutationEntered = false;
      internal.loadMetadata = async () => {
        const metadata = await loadMetadata();
        if (++loads === 2) { started(); await blocked; }
        else if (loads > 2) mutationEntered = true;
        return metadata;
      };
      const reading = query === "read" ? archive.readSession("会话一") : query === "list" ? archive.listSessions() : archive.snapshotSessions();
      await entered;
      let mutationFinished = false;
      const change = (mutation === "record" ? archive.recordTurns([turn({ messageId: "下一问" }), turn({ messageId: "下一答", role: "assistant" })]) : mutation === "delete" ? archive.deleteSession("会话一") : archive.clear()).then(() => { mutationFinished = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const enteredBeforeQueryFinished = mutationEntered || mutationFinished;
      release();
      const result = await reading;
      if ("turns" in result) assert.equal(result.turns.length, 1);
      else assert.equal(result.sessions[0].turnCount, 1);
      await change;
      assert.equal(enteredBeforeQueryFinished, false, `${query}/${mutation} 在查询期间修改了归档`);
    }
  }
}));

test("完整来源键超过单维标识上限时仍可归档并重启读取", () => temporary(async (root) => {
  const source = JSON.stringify(["aun", "本端", "聊天", "对端", "话题".repeat(250)]);
  assert.ok(source.length > 512 && source.length <= 4096);
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn({ source, principal: source }));
  const restarted = new SessionArchive(root, { now: () => now });
  const page = await restarted.readSession("会话一");
  assert.equal(page.complete, true);
  assert.equal(page.turns[0].text, "用户正文");
  assert.equal(page.session?.source, source);
  assert.equal(page.session?.principal, source);
}));

test("来源和主体拒绝超长或含控制字符的键，会话标识仍限制单维长度", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  for (const field of ["source", "principal"] as const) {
    for (const value of ["长".repeat(4097), "含\u0000字符", "含\r字符", "含\n字符"]) await assert.rejects(archive.recordTurn(turn({ [field]: value })), /无效/);
  }
  await assert.rejects(archive.recordTurn(turn({ sessionId: "长".repeat(513) })), /会话标识/);
}));

test("长来源累计目录元数据超过读取上限时清理旧会话并保持可重启读取", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  await archive.recordTurn(turn());
  const internal = archive as unknown as { metadata: { sessions: Record<string, unknown> }; saveMetadata(metadata: unknown): Promise<void> };
  const source = JSON.stringify(["aun", "本端", "聊天", "对端", "话".repeat(4000)]);
  for (let index = 0; index < 400; index++) internal.metadata.sessions[`长来源${index}`] = {
    sessionId: `长来源${index}`, source, principal: source, channel: "aun", agentPlugin: "workbuddy", firstSeenAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), turnCount: 0,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(internal.metadata)) > 8 * 1024 * 1024);
  await internal.saveMetadata(internal.metadata);
  assert.ok((await stat(join(root, "metadata.json"))).size <= 8 * 1024 * 1024);
  const restarted = new SessionArchive(root, { now: () => now });
  const snapshot = await restarted.snapshotSessions();
  assert.ok(snapshot.sessions.length > 0 && snapshot.sessions.length < 401);
  assert.equal(snapshot.complete, false);
  assert.ok(snapshot.missingReasons.some((reason) => reason.includes("目录元数据")));
  assert.equal(snapshot.missingReasons.some((reason) => reason.includes("损坏")), false);
}));

test("批量归档在首个落盘前预校验全部消息，避免半轮完整记录", () => temporary(async (root) => {
  const archive = new SessionArchive(root, { enabled: true, now: () => now });
  const invalid = turn({ role: "assistant", messageId: "无效", attachments: [{ filename: "过长".repeat(300), contentType: "text/plain", sizeBytes: 1 }] });
  await assert.rejects(archive.recordTurns([turn({ messageId: "批次用户" }), invalid]), /附件/);
  assert.equal((await archive.listSessions()).total, 0);
}));

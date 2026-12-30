import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";
import { AunThreadService, type ThreadPort } from "../src-ts/plugins/aun/thread-service";
import { isNativeCwd, mainTopicId, topicDisplayName, type ThreadHistoryMessage } from "../src-ts/plugins/aun/thread-types";
import { parseThreadCommand, threadTextArgv, threadTime } from "../src-ts/plugins/aun/thread-commands";

const self = "local.agentid.cn", peer = "owner.agentid.cn", thread = "thread-1794473502577-6332-0e1d";
const context = { self, peer, threadId: thread };
function message(id: string, timestamp: number, dir: "in" | "out" = "in"): ThreadHistoryMessage {
  return { msgId: id, timestamp, dir, from: dir === "in" ? peer : self, to: dir === "in" ? self : peer, time: new Date(timestamp).toISOString(), msgType: "text", content: `消息 ${id}` };
}
async function fixture(port?: Partial<ThreadPort>) {
  const root = await mkdtemp(join(tmpdir(), "aun-thread-")), path = join(root, "threads.json");
  const sent: Record<string, any>[] = [];
  const make = () => new AunThreadService(new AunThreadStore(path), { plugin: () => "workbuddy", send: async (_self, _peer, payload) => { sent.push(payload); }, ...port });
  const service = make();
  return { root, path, service, make, sent, close: () => rm(root, { recursive: true, force: true }) };
}

test("AUN 话题：参数、字面文本、主话题身份与远端白名单", () => {
  assert.equal(mainTopicId(self, peer), mainTopicId(peer, self));
  assert.deepEqual(threadTextArgv("aba aun thread rename current '整理话题'"), ["rename", "current", "整理话题"]);
  assert.deepEqual(threadTextArgv("ec thread status current archived"), ["status", "current", "archived"]);
  assert.equal(threadTextArgv("ec thread-other status current archived"), undefined);
  assert.throws(() => threadTextArgv("/thread rename current '未闭合"));
  assert.throws(() => parseThreadCommand(["summary", "set", thread, "摘要"]));
  assert.throws(() => parseThreadCommand(["history", thread, "--limit", "0"]));
  assert.throws(() => parseThreadCommand(["delete", thread], true));
  assert.throws(() => parseThreadCommand(["summary", "log", thread, "--format", "text"], true));
  assert.equal(parseThreadCommand(["summary", "log", `${peer}/${thread}`, "--self", self, "--format", "json"], true).command, "summary log");
  assert.throws(() => parseThreadCommand(["create", peer]));
  assert.equal(threadTime("2026-11-12 17:00:00 +08:00"), Date.parse("2026-11-12T09:00:00Z"));
  assert.equal(threadTime("5m", 600000), 300000);
  assert.equal(threadTime("1794473502"), 1794473502000);
  assert.throws(() => threadTime("2026-02-30"));
  assert.equal(parseThreadCommand(["storage", "--self", self]).command, "storage show");
  assert.throws(() => parseThreadCommand(["storage", "clean"]));
  assert.throws(() => parseThreadCommand(["storage", "show"], true));
});

test("存储清理先预览，隔离本端和对端，保留映射、摘要、墓碑与去重凭证", async () => {
  const f = await fixture();
  try {
    const old = Date.now() - 30 * 86400000;
    await f.service.register(context, { message: message("old", old) });
    await f.service.execute(["summary", "set", thread, "保留摘要", "--name", "-"], context, false, { key: "retained-operation" });
    await f.service.remove(context, thread, false);
    await f.service.store.transaction(file => {
      const item = file.records[0]; item.lastActiveAt = old;
      item.nativeTask = { agentPlugin: "workbuddy", association: "a", state: "ready", sessionId: "native-keep" };
      file.records.push({ ...structuredClone(item), self: "another.agentid.cn", deleted: false });
      file.records.push({ ...structuredClone(item), peer: "another.agentid.cn", deleted: false });
    });
    const before = await f.service.store.read();
    const args = ["storage", "clean", "--before", String(Date.now() - 14 * 86400000)];
    const preview: any = await f.service.execute(args, context);
    assert.equal(preview.dryRun, true); assert.equal(preview.messages, 1);
    assert.deepEqual(await f.service.store.read(), before);
    await f.service.execute([...args, "--execute"], context);
    const after = await f.service.store.read();
    assert.equal(after.records[0].messages.length, 0);
    assert.equal(after.records[0].deleted, true);
    assert.equal(after.records[0].nativeTask?.sessionId, "native-keep");
    assert.deepEqual(after.records[0].summaries, before.records[0].summaries);
    assert.deepEqual(after.receipts, before.receipts);
    assert.equal(after.records[1].messages.length, 1); assert.equal(after.records[2].messages.length, 1);
    const replay = await f.service.register(context, { message: message("old", old) });
    assert.equal(replay.deleted, true, "清理后的旧投递不得复活墓碑");
    const revived = await f.service.register(context, { message: message("fresh", Date.now()) });
    assert.equal(revived.deleted, false); assert.equal(revived.firstMessageId, "fresh");
    assert.equal(f.sent.length, 0, "清理不向桌面发送消息");
    const usage: any = await f.service.execute(["storage", "show"], context);
    assert.equal(usage.engine, "sqlite"); assert.equal(usage.topics, 3);
  } finally { await f.close(); }
});

test("清理跳过活跃、新近和运行中的话题，并在取消时回滚", async () => {
  const f = await fixture();
  try {
    const old = Date.now() - 30 * 86400000;
    const item = await f.service.register(context, { message: message("old", old) });
    const args = ["storage", "clean", "--before", String(Date.now() - 14 * 86400000), "--execute"];
    assert.equal((await f.service.execute(args, context) as any).messages, 0);
    await f.service.setField(context, thread, "topicStatus", "closed");
    const lease = f.service.runtime.begin(item);
    assert.equal((await f.service.execute(args, context) as any).messages, 0); lease.finish();
    await f.service.store.transaction(file => { file.records[0].lastActiveAt = Date.now(); });
    assert.equal((await f.service.execute(args, context) as any).messages, 0);
    await f.service.store.transaction(file => { file.records[0].lastActiveAt = old; });
    let checks = 0;
    await assert.rejects(f.service.execute(args, context, false, { guard: () => { if (++checks === 2) throw new Error("已取消清理"); } }), /已取消清理/);
    assert.equal((await f.service.store.read()).records[0].messages.length, 1);
    await assert.rejects(f.service.execute(["storage", "clean", "--before", "now", "--execute"], context), { code: "INVALID_ARGUMENT" });
    await f.service.execute(args, context);
    await f.service.register(context, { message: message("new", Date.now()) });
    assert.equal((await f.service.store.read()).records[0].firstMessageId, "old");
  } finally { await f.close(); }
});

test("AUN 话题存储支持数据目录与系统临时目录位于不同文件系统", async t => {
  if (process.env.EVOLCORE_SESSION_ID) return t.skip("托管会话仅允许使用当前 TMPDIR，跨文件系统场景留待宿主测试");
  const temporaryRoot = process.env.TMPDIR || tmpdir();
  let destinationRoot: string;
  try {
    const candidate = await stat("/dev/shm");
    if (candidate.dev === (await stat(temporaryRoot)).dev) return t.skip("当前系统没有可用的独立临时文件系统");
    destinationRoot = await mkdtemp("/dev/shm/aun-thread-target-");
  } catch {
    return t.skip("当前系统没有可用的独立临时文件系统");
  }
  try {
    const path = join(destinationRoot, "threads.json");
    await new AunThreadStore(path).transaction(file => { file.records = []; });
    assert.equal((await new AunThreadStore(path).read()).schemaVersion, 1);
  } finally { await rm(destinationRoot, { recursive: true, force: true }); }
});

test("AUN 话题：索引检查与预览不落盘，重建保留墓碑和摘要", async () => {
  const f = await fixture({ bindings: async () => [{ source: JSON.stringify(["aun", self, "", peer, thread]), agentPlugin: "workbuddy", sessionId: "native", updatedAt: new Date().toISOString() }] });
  try {
    const before = await f.service.store.read();
    const checked: any = await f.service.execute(["check-index"], { self });
    assert.equal(checked.missing, 1);
    const preview: any = await f.service.execute(["rebuild-index", "--check"], { self });
    assert.equal(preview.rebuilt, 1); assert.deepEqual(await f.service.store.read(), before);
    const rebuilt: any = await f.service.execute(["rebuild-index"], { self });
    assert.equal(rebuilt.added, 1);
    await f.service.execute(["summary", "set", thread, "保留摘要", "--name", "-"], context);
    await f.service.remove(context, thread, false);
    await f.service.execute(["rebuild-index"], { self });
    assert.equal((await f.service.options(context, { archived: "all" })).length, 0);
    const log: any = await f.service.execute(["summary", "log", thread], context);
    assert.equal(log.summaries[0].content, "保留摘要");
  } finally { await f.close(); }
});

test("AUN 话题：摘要连带改名的重放不覆盖后续标题，冲突只返回部分失败", async () => {
  const f = await fixture();
  try {
    await f.service.register(context, { name: "原名" });
    const argv = ["summary", "set", thread, "已完成摘要", "--name", "摘要标题"];
    const result: any = await f.service.execute(argv, context, false, { key: "summary-1" });
    assert.equal(result.renamedTo, "摘要标题");
    await f.service.rename(context, thread, "之后改名");
    await f.service.execute(argv, context, false, { key: "summary-1" });
    assert.equal((await f.service.query(context, thread)).name, "之后改名");
    const failed: any = await f.service.execute(["summary", "set", thread, "摘要成功", "--name", "字".repeat(34)], context);
    assert.equal(failed.rev, 2); assert.ok(failed.renameError);
  } finally { await f.close(); }
});

test("AUN 话题：首条登记、完整目录、过滤、重启及真实绑定隔离", async () => {
  const f = await fixture({ bindings: async () => [
    { source: JSON.stringify(["aun", self, "", peer, thread]), agentPlugin: "workbuddy", sessionId: "native-1", updatedAt: new Date().toISOString() },
    { source: JSON.stringify(["aun", "other.agentid.cn", "", peer, thread]), agentPlugin: "workbuddy", sessionId: "other-native", updatedAt: new Date().toISOString() },
  ] });
  try {
    await f.service.register(context, { name: "首条标题", message: message("m1", 10) });
    await f.service.register(context, { name: "旧消息标题", status: "archived", message: message("m1", 10) });
    assert.equal((await f.service.options(context, {})).length, 1);
    assert.equal((await f.service.query(context, thread)).agentSessionId, null, "宿主绑定 ID 不能冒充原生 ID");
    await f.service.setField(context, thread, "topicStatus", "archived");
    assert.equal((await f.service.options(context, {})).length, 0);
    assert.equal((await f.service.options(context, { archived: "all" })).length, 1);
    assert.equal((await f.make().query(context, thread)).name, "首条标题");
    assert.deepEqual(await f.service.options(context, { mode: "fork-turns", sourceThreadId: thread }), []);
    await assert.rejects(f.service.options(context, { mode: "fork-turns", sourceThreadId: "thread-1-abcd-0000" }), { code: "TOPIC_NOT_FOUND" });
    await assert.rejects(f.service.query({ ...context, peer: "else.agentid.cn" }, thread), { code: "NOT_ALLOWED" });
  } finally { await f.close(); }
});

test("AUN 收信标题折叠空白，删除后重建仍保留完整正文", async () => {
  const f = await fixture();
  const content = "  评审\r\n桌面插件\t 兼容性  ";
  try {
    const incoming = { ...message("多段首条", 10), content };
    const record = await f.service.register(context, { name: content, message: incoming });
    assert.equal(record.name, "评审 桌面插件 兼容性");
    assert.equal(record.messages[0].content, content);
    await assert.rejects(f.service.rename(context, thread, "手动\n改名"), { code: "INVALID_ARGS" });
    await f.service.remove(context, thread, false);
    const revived = await f.service.register(context, { name: content, message: { ...incoming, msgId: "重建首条", timestamp: 20 } });
    assert.equal(revived.name, record.name);
    assert.equal(revived.messages.at(-1)!.content, content);
    assert.notEqual(revived.sessionId, record.sessionId);
    assert.equal((await f.make().query(context, thread)).name, "评审 桌面插件 兼容性");
  } finally { await f.close(); }
});

test("AUN 收信长标题按字形截短，空白标题回退正文", async () => {
  const f = await fixture();
  try {
    const content = `👨‍👩‍👧‍👦${"字".repeat(40)}\n第二段`;
    const record = await f.service.register(context, { name: content, message: { ...message("长标题", 10), content } });
    assert.equal(record.name, `👨‍👩‍👧‍👦${"字".repeat(29)}...`);
    assert.equal(record.messages[0].content, content);
    const fallback = await f.service.register({ ...context, threadId: "thread-1794473502578-6332-0e1d" }, {
      name: " \r\n\t ", message: { ...message("空白标题", 20), content: "正文\n第二行" },
    });
    assert.equal(fallback.name, "正文 第二行");
    assert.equal(fallback.messages[0].content, "正文\n第二行");
  } finally { await f.close(); }
});

test("AUN 新建原生映射持久化，目录投影去重且删除不复活同一原生任务", async () => {
  const f = await fixture({ association: () => "关联一", nativeRecent: async () => ({ agentPlugin: "workbuddy", association: "关联一",
    sessions: [{ id: "native-one", title: "桌面标题" }], complete: true, missingReasons: [], readAt: new Date().toISOString() }) });
  try {
    const record = await f.service.register(context, { name: "新建话题", message: message("m1", Date.now()) });
    await f.service.bindNativeTask(record, { agentPlugin: "workbuddy", association: "关联一", state: "unknown" }, () => {});
    await f.service.bindNativeTask(record, { agentPlugin: "workbuddy", association: "关联一", state: "ready", sessionId: "native-one" }, () => {});
    assert.equal((await f.make().query(context, thread)).agentSessionId, "native-one");
    assert.equal((await f.service.options(context, {})).length, 1);
    await assert.rejects(f.service.bindNativeTask(record, { agentPlugin: "workbuddy", association: "关联一", state: "ready", sessionId: "other" }, () => {}));
    await f.service.remove(context, thread, false);
    assert.equal((await f.service.options(context, {})).length, 0);
    await assert.rejects(f.service.bindNativeTask(record, { agentPlugin: "workbuddy", association: "关联一", state: "ready", sessionId: "old" }, () => {}));
    const revived = await f.service.register(context, { message: message("m2", Date.now()) });
    assert.equal(revived.nativeTask, undefined); assert.equal(revived.firstMessageId, "m2");
    assert.equal((await f.service.options(context, {})).length, 1, "重建后旧原生任务不能再次投影");
  } finally { await f.close(); }
});

test("明确未开始的原生任务仅能按原身份和代次恢复，已绑定或删除话题拒绝恢复", async () => {
  const expected = { agentPlugin: "doubao", association: "原关联" };
  const f = await fixture({ plugin: () => expected.agentPlugin, association: () => expected.association });
  try {
    const record = await f.service.register(context, { name: "保留话题", message: message("first", 10) });
    await f.service.bindNativeTask(record, { ...expected, state: "unknown" }, () => {});
    const reset = (target = record, binding = expected, guard = () => {}) => f.service.resetUnstartedNativeTask(target, binding, guard);
    for (const binding of [{ ...expected, agentPlugin: "workbuddy" }, { ...expected, association: "已改绑" }]) await assert.rejects(reset(record, binding), { code: "INVALID_STATE" });
    await assert.rejects(reset({ ...record, sessionId: "已更换代次" }), { code: "INVALID_STATE" });
    await assert.rejects(reset(record, expected, () => { throw new Error("权限已撤销"); }), /权限已撤销/);
    assert.equal((await f.service.store.read()).records[0].nativeTask?.state, "unknown");
    await reset();
    assert.deepEqual((await f.make().store.read()).records[0].nativeTask, { ...expected, state: "unstarted" });
    await f.service.bindNativeTask(record, { ...expected, state: "unknown" }, () => {});
    await f.service.bindNativeTask(record, { ...expected, state: "ready", sessionId: "原生任务" }, () => {});
    await assert.rejects(reset(), { code: "INVALID_STATE" });
    await f.service.remove(context, thread, false);
    await assert.rejects(reset(), { code: "INVALID_STATE" });
  } finally { await f.close(); }
});

test("Codex 新建话题同步工作目录，不导入无关全局线程，保留改名", async () => {
  let cwd = "/home/test/agent_bridge";
  const f = await fixture({ plugin: () => "codex-tunnel", association: () => "关联一", nativeRecent: async () => ({ agentPlugin: "codex-tunnel", association: "关联一",
    sessions: [{ id: "created", title: "原生新建标题", cwd }, { id: "projected", title: "很长的原生会话标题".repeat(8), cwd }], complete: true, missingReasons: [], readAt: new Date().toISOString() }) } as Partial<ThreadPort>);
  try {
    const record = await f.service.register(context, { name: "我的标题" });
    await f.service.bindNativeTask(record, { agentPlugin: "codex-tunnel", association: "关联一", state: "ready", sessionId: "created" }, () => {});
    const initial = await f.service.options(context, {}) as any[];
    assert.equal(initial.length, 1);
    const created = initial.find((x: any) => x.agentSessionId === "created")!;
    assert.equal(created.label, "【agent_bridge】我的标题");
    assert.equal((created as any).workingDirectory, cwd);
    assert.equal((await f.make().query(context, thread)).name, created.label);
    await f.service.rename(context, thread, "人工改名");
    assert.equal((await f.service.query(context, thread)).name, "【agent_bridge】人工改名");
    assert.equal((f.sent.at(-1) as any).data.name, "【agent_bridge】人工改名");
    const version = (await f.service.query(context, thread)).nameUpdatedAt as number;
    cwd = "C:\\工作目录\\其它项目";
    const next = (await f.service.options(context, {}) as any[]).find((x: any) => x.agentSessionId === "created")!;
    assert.equal(next.label, "【其它项目】人工改名");
    assert.ok(next.nameUpdatedAt > version);
    assert.equal((next as any).workingDirectory, cwd);
    assert.equal((await f.service.store.read()).records.find(r => r.threadId === thread)!.name, "人工改名", "目录只用于展示，不覆盖人工标题");
    await f.service.remove(context, thread, false);
    const replacement = await f.service.register(context, { name: "重新开始" });
    assert.equal(replacement.nativeCwd, undefined, "删除后重建不能沿用旧目录");
    assert.equal((await f.make().query(context, thread)).name, "重新开始");
  } finally { await f.close(); }
});

test("Codex 全局线程按 AID 和 Peer 隔离，旧空投影不可列出或读取", async () => {
  const f = await fixture({ plugin: () => "codex-tunnel", association: () => "关联一", nativeRecent: async () => ({
    agentPlugin: "codex-tunnel", association: "关联一", sessions: ["mine", "other-aid", "other-peer", "unbound", "legacy-unused", "legacy-used"].map(id => ({ id, title: id })),
    complete: true, missingReasons: [], readAt: new Date().toISOString(),
  }) });
  try {
    for (const [aid, caller, id] of [[self, peer, "mine"], ["second.agentid.cn", peer, "other-aid"], [self, "another.agentid.cn", "other-peer"]]) {
      const r = await f.service.register({ self: aid, peer: caller, threadId: `thread-${id === "mine" ? "1794473502577" : id === "other-aid" ? "1794473502578" : "1794473502579"}-6332-0e1d` }, { name: id });
      await f.service.bindNativeTask(r, { agentPlugin: "codex-tunnel", association: "关联一", state: "ready", sessionId: id }, () => {});
    }
    const unused = await f.service.register({ ...context, threadId: "thread-1794473502580-6332-0e1d" }, { name: "旧空投影" });
    const used = await f.service.register({ ...context, threadId: "thread-1794473502581-6332-0e1d" }, { name: "旧实际对话", message: message("真实入站", 1) });
    await f.service.store.transaction(file => {
      for (const [r, id] of [[unused, "legacy-unused"], [used, "legacy-used"]] as const) Object.assign(file.records.find(item => item.threadId === r.threadId)!,
        { nativeProjection: true, agentPlugin: "codex-tunnel", nativeAssociation: "关联一", agentSessionId: id, agentSessionUpdatedAt: 1 });
    });
    const options = await f.service.options(context, {}) as any[];
    assert.deepEqual(options.map(item => item.agentSessionId).sort(), ["legacy-used", "mine"]);
    const listed = await f.service.execute(["list", peer], context) as any;
    assert.deepEqual(listed.threads.map((item: any) => item.threadId).sort(), ["thread-1794473502577-6332-0e1d", used.threadId]);
    await assert.rejects(f.service.query(context, unused.threadId), /话题不存在/);
    assert.equal((await f.service.query(context, used.threadId)).agentSessionId, "legacy-used");
    const foreign = await f.service.options({ self: "second.agentid.cn", peer }, {}) as any[];
    assert.deepEqual(foreign.map(item => item.agentSessionId), ["other-aid"]);
    const another = await f.service.options({ self, peer: "another.agentid.cn" }, {}) as any[];
    assert.deepEqual(another.map(item => item.agentSessionId), ["other-peer"]);
    assert.ok((await f.service.store.read()).records.some(item => item.threadId === unused.threadId), "隐藏旧投影不能删除原数据");
  } finally { await f.close(); }
});

test("Codex 目录兼容绝对路径和长目录名，拒绝相对路径及其它插件目录", async () => {
  for (const cwd of ["/", "/项目/代码/", "C:\\项目\\代码", "\\\\server\\share\\项目"]) assert.ok(isNativeCwd(cwd), cwd);
  for (const cwd of ["", "relative/path", "C:relative", "/tmp/换\n行", "/" + "a".repeat(4096)]) assert.equal(isNativeCwd(cwd), false, cwd);
  assert.equal(topicDisplayName({ name: "旧标题", nativeCwd: "/" }), "【/】旧标题");
  assert.equal(topicDisplayName({ name: "很长的会话标题".repeat(10), nativeCwd: "/目录" + "👨‍👩‍👧‍👦".repeat(20) }).includes("…】"), true);
  const f = await fixture({ association: () => "关联一", nativeRecent: async () => ({ agentPlugin: "workbuddy", association: "关联一",
    sessions: [{ id: "task", title: "任务", cwd: "/other" }], complete: true, missingReasons: [], readAt: new Date().toISOString() }) });
  try {
    await assert.rejects(f.service.options(context, {}), /原生会话工作目录无效/);
    assert.equal((await f.service.store.read()).records.length, 0);
  } finally { await f.close(); }
});

test("Codex Goal 标记同步所属话题，保留人工标题并随真实状态更新", async () => {
  let goal = "【Goal进行中】";
  const f = await fixture({ plugin: () => "codex-tunnel", association: () => "关联一", nativeRecent: async () => ({ agentPlugin: "codex-tunnel", association: "关联一",
    sessions: ["created", "projected"].map(id => ({ id, title: `${goal}原生标题`, cwd: "/home/test/agent_bridge" })), complete: true, missingReasons: [], readAt: new Date().toISOString() }) });
  try {
    const record = await f.service.register(context, { name: "我的标题" });
    await f.service.bindNativeTask(record, { agentPlugin: "codex-tunnel", association: "关联一", state: "ready", sessionId: "created" }, () => {});
    const active = await f.service.options(context, {}) as any[];
    assert.equal(active.find(item => item.agentSessionId === "created").label, "【Goal进行中】【agent_bridge】我的标题");
    assert.equal(active.some(item => item.agentSessionId === "projected"), false);
    await f.service.rename(context, thread, "人工改名");
    const version = (await f.service.query(context, thread)).nameUpdatedAt as number;
    goal = "【Goal已完成】";
    const completed = await f.make().options(context, {}) as any[];
    const current = completed.find(item => item.agentSessionId === "created");
    assert.equal(current.label, "【Goal已完成】【agent_bridge】人工改名");
    assert.ok(current.nameUpdatedAt > version);
    goal = "";
    assert.equal((await f.service.options(context, {}) as any[]).find(item => item.agentSessionId === "created").label, "【agent_bridge】人工改名");
    assert.equal((await f.service.store.read()).records.find(item => item.threadId === thread)!.name, "人工改名");
  } finally { await f.close(); }
});

test("AUN 改绑隐藏旧原生任务 ID，同插件新关联不能把旧 ID 重新投影", async () => {
  let association = "旧关联";
  const f = await fixture({ association: () => association, nativeRecent: async () => ({ agentPlugin: "workbuddy", association,
    sessions: [{ id: "old-native", title: "旧桌面" }], complete: true, missingReasons: [], readAt: new Date().toISOString() }) });
  try {
    const record = await f.service.register(context, { message: message("m1", Date.now()) });
    await f.service.bindNativeTask(record, { agentPlugin: "workbuddy", association, state: "ready", sessionId: "old-native" }, () => {});
    association = "新关联";
    assert.deepEqual(await f.service.options(context, {}), []);
    await assert.rejects(f.service.query(context, thread), { code: "TOPIC_NOT_FOUND" });
  } finally { await f.close(); }
});

test("AUN 话题：摘要 CAS、clear 墓碑、增量游标及 Android stdout 合同", async () => {
  const f = await fixture();
  try {
    const record = await f.service.register(context, { message: message("m1", 10) });
    await f.service.append(record, message("m2", 20, "out"));
    await f.service.execute(["summary", "set", thread, "第一版", "--name", "-", "--if-rev", "0"], context);
    const parallel = await Promise.allSettled([f.service, f.make()].map(s => s.execute(["summary", "set", thread, "第二版", "--name", "-", "--if-rev", "1"], context)));
    assert.equal(parallel.filter(r => r.status === "fulfilled").length, 1);
    assert.equal((parallel.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code, "SUMMARY_CAS_CONFLICT");
    await f.service.execute(["summary", "clear", thread], context);
    const log: any = await f.make().execute(["summary", "log", `${peer}/${thread}`, "--self", self, "--format", "json"], context, true);
    assert.equal(log.thread.peer, peer); assert.equal(log.thread.threadId, thread);
    assert.equal(log.currentSummary, null); assert.equal(log.summaries.length, 2);
    assert.equal(log.summaries[1].coveredThroughTs, 20);
    await assert.rejects(f.service.execute(["summary", "set", thread, "错误游标", "--name", "-", "--if-rev", "2"], context), { code: "SUMMARY_CAS_CONFLICT" });
    const result: any = await f.service.execute(["summary", "set", thread, "第三版", "--name", "-", "--if-rev", "3"], context);
    assert.equal(result.rev, 4);
    const history: any = await f.service.execute(["history", thread, "--after", "10"], context);
    assert.equal(history.total, 2); assert.deepEqual(history.messages.map((item: any) => item.msgId), ["m1", "m2"]);
  } finally { await f.close(); }
});

test("AUN 话题：CLI 忙时拒绝，Menu 删除取消旧代次并隔离重建", async () => {
  const f = await fixture();
  try {
    const record = await f.service.register(context, { message: message("m1", 10) });
    const active = f.service.runtime.begin(record), queued = f.service.runtime.begin(record);
    assert.equal((await f.service.query(context, thread)).status, "processing");
    await assert.rejects(f.service.remove(context, thread, true), { code: "TOPIC_BUSY" });
    await f.service.remove(context, thread, false, { key: "delete-request" });
    assert.equal(active.signal.aborted, true); assert.equal(queued.signal.aborted, true);
    const next = await f.make().register(context, { message: message("m2", 20) });
    assert.notEqual(next.sessionId, record.sessionId); assert.ok(next.runtimeThreadId?.startsWith("aun-runtime-"));
    await f.service.remove(context, thread, false, { key: "delete-request" });
    assert.equal((await f.service.options(context, {})).length, 1, "旧删除重放不能删除新代次");
    await f.service.append(record, message("late", 30, "out"));
    const history: any = await f.service.execute(["history", thread], context);
    assert.deepEqual(history.messages.map((m: any) => m.msgId), ["m1", "m2"]);
    await assert.rejects(f.service.execute(["status", mainTopicId(self, peer), "completed"], context), { code: "TOPIC_NOT_FOUND" });
  } finally { await f.close(); }
});

test("AUN 停止仅取消当前话题，旧执行清理不能移除续聊信号", async () => {
  const f = await fixture();
  try {
    const record = await f.service.register(context, { message: message("stop-first", 10) });
    const other = await f.service.register({ ...context, threadId: "thread-1794473502578-6332-0e1d" }, { message: message("other-first", 11) });
    const active = f.service.runtime.begin(record), queued = f.service.runtime.begin(record), unrelated = f.service.runtime.begin(other);
    f.service.runtime.interrupt(record);
    assert.equal(active.signal.aborted, true); assert.equal(queued.signal.aborted, true);
    assert.equal(unrelated.signal.aborted, false);
    const continued = f.service.runtime.begin(record);
    active.finish(); queued.finish();
    assert.equal(f.service.runtime.count(record), 1);
    f.service.runtime.interrupt(record);
    assert.equal(continued.signal.aborted, true);
    unrelated.finish(); continued.finish();
  } finally { await f.close(); }
});

test("AUN 话题：删除提交后立即重建仍取消旧执行，重放不取消新执行", async () => {
  const f = await fixture();
  try {
    const old = await f.service.register(context, { message: message("旧消息", 10) });
    const active = f.service.runtime.begin(old);
    const transaction = f.service.store.transaction.bind(f.service.store);
    let next: Awaited<ReturnType<AunThreadService["register"]>> | undefined;
    let newLease: ReturnType<AunThreadService["runtime"]["begin"]> | undefined;
    f.service.store.transaction = async (operation, guard) => {
      const result = await transaction(operation, guard);
      if (!next && (result as any)?.previous) {
        next = await f.make().register(context, { message: message("新消息", 20) });
        newLease = f.service.runtime.begin(next);
      }
      return result;
    };
    await f.service.remove(context, thread, false, { key: "并发删除" });
    assert.equal(active.signal.aborted, true);
    assert.equal(newLease!.signal.aborted, false);
    await f.service.remove(context, thread, false, { key: "并发删除" });
    assert.equal(newLease!.signal.aborted, false);
    assert.equal((await f.service.query(context, thread)).status, "processing");
    newLease!.finish();
  } finally { await f.close(); }
});

test("AUN 话题：可靠标题事件、版本顺序、重复请求及失败原子性", async () => {
  let rejectSend = true;
  const sent: Record<string, any>[] = [];
  const f = await fixture({ send: async (_self, _peer, payload) => { if (rejectSend) throw new Error("连接暂不可用"); sent.push(payload); } });
  try {
    await f.service.register(context, { name: "原名" });
    await assert.rejects(f.service.rename(context, thread, "🙂".repeat(34)), { code: "NAME_TOO_LONG" });
    await assert.rejects(f.service.rename(context, thread, "新名", { key: "rename-1" }));
    const version = (await f.service.query(context, thread)).nameUpdatedAt as number;
    rejectSend = false;
    await f.make().rename(context, thread, "新名", { key: "rename-1" });
    assert.equal(sent[0].data.name_updated_at, version);
    await f.service.inboundRename(context, thread, "迟到旧名", version - 1);
    assert.equal((await f.service.query(context, thread)).name, "新名");
    const before = await f.service.store.read();
    await assert.rejects(f.service.rename(context, thread, "无效更新", { guard: () => { throw new Error("Owner 已变更"); } }));
    assert.deepEqual(await f.service.store.read(), before);
    await writeFile(f.service.store.databasePath, "损坏的存储");
    await assert.rejects(f.service.options(context, {}), { code: "THREAD_STORE_CORRUPT" });
    assert.equal(await readFile(f.service.store.databasePath, "utf8"), "损坏的存储");
  } finally { await f.close(); }
});

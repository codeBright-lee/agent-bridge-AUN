import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";
import { AunThreadService, type ThreadPort } from "../src-ts/plugins/aun/thread-service";
import { mainTopicId, type ThreadHistoryMessage } from "../src-ts/plugins/aun/thread-types";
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
  assert.deepEqual(threadTextArgv("ec thread rename current '整理话题'"), ["rename", "current", "整理话题"]);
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
    assert.equal(JSON.parse(await readFile(path, "utf8")).schemaVersion, 1);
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
    const before = await readFile(f.path, "utf8");
    await assert.rejects(f.service.rename(context, thread, "无效更新", { guard: () => { throw new Error("Owner 已变更"); } }));
    assert.equal(await readFile(f.path, "utf8"), before);
    await writeFile(f.path, "损坏的存储");
    await assert.rejects(f.service.options(context, {}), { code: "THREAD_STORE_CORRUPT" });
    assert.equal(await readFile(f.path, "utf8"), "损坏的存储");
  } finally { await f.close(); }
});

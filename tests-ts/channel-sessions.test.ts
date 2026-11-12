import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs, { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import type { SessionControlRequest } from "../src-ts/agent";
import { ChannelSessions, channelSourceKey } from "../src-ts/channel-sessions";

const message = (text: string, extra: Record<string, unknown> = {}) => ({
  channel: "aun", recipientId: "local.agentid.cn", peerId: "peer.agentid.cn", text, reply: async () => undefined, ...extra,
});

test("新会话首轮标记跨重启保留，收到真实后端 ID 后用于续聊", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-first-turn-"));
  try {
    let sessions = new ChannelSessions(root);
    const calls: Array<[string, boolean | undefined]> = [];
    const call = async (id: string, first?: boolean) => {
      calls.push([id, first]);
      return { text: "回复", sessionId: first ? "backend-new" : id };
    };
    await sessions.run(message("首次"), "dsh", call);
    assert.equal(calls[0][1], true);
    await sessions.run(message("/new"), "dsh", call, async r => ({ text: "已新建", sessionId: r.sessionId }));
    sessions = new ChannelSessions(root);
    await sessions.run(message("新会话首条"), "dsh", call);
    await sessions.run(message("继续"), "dsh", call);
    assert.equal(calls[1][1], true);
    assert.deepEqual(calls[2], ["backend-new", false]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("活动绑定与逻辑会话目录分离，/new 保留旧逻辑会话并返回成功轮次元数据", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-directory-"));
  try {
    const sessions = new ChannelSessions(root);
    await sessions.run(message("/new 任意标记"), "agent", async () => { throw new Error("不应调用"); }, async () => ({ text: "已创建", sessionId: "backend-one" }));
    const firstId = (await sessions.current(message("/new"), "agent")).logicalSessionId;
    assert.match(firstId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(firstId, "任意标记");
    const turn = await sessions.run(message("问题", { messageId: "request-1" }), "agent", async (sessionId, newSession) => {
      assert.equal(sessionId, "backend-one");
      assert.equal(newSession, true);
      return { text: "回答", sessionId: "backend-one" };
    });
    assert.equal(turn.source, JSON.stringify(["aun", "local.agentid.cn", "", "peer.agentid.cn", ""]));
    assert.equal(turn.logicalSessionId, firstId);
    assert.equal(turn.agentPlugin, "agent");
    assert.equal(turn.request?.text, "问题");
    assert.equal(turn.request?.messageId, "request-1");
    assert.deepEqual(turn.response, { text: "回答", sessionId: "backend-one" });
    assert.equal(turn.sessionId, "backend-one");

    const second = await sessions.run(message("/new"), "agent", async () => { throw new Error("不应调用"); }, async () => ({ text: "已创建", sessionId: "backend-two" }));
    const secondId = (await sessions.current(message("/new"), "agent")).logicalSessionId;
    assert.notEqual(secondId, firstId);
    assert.equal(second.logicalSessionId, undefined);
    const directory = await sessions.list();
    assert.deepEqual(directory.map(item => item.logicalSessionId).sort(), [firstId, secondId].sort());
    const stored = JSON.parse(await readFile(join(root, "channel-sessions.json"), "utf8"));
    assert.equal(stored.active[JSON.stringify(["aun", "local.agentid.cn", "", "peer.agentid.cn", ""])], secondId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("current 创建稳定身份而不调用 Agent，来源所有维度与插件均隔离", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-current-"));
  try {
    const sessions = new ChannelSessions(root);
    const base = message("/sessions list");
    const first = await sessions.current(base, "agent");
    assert.equal(first.source, channelSourceKey(base));
    assert.equal(first.newSession, true);
    assert.notEqual(first.logicalSessionId, first.sessionId);
    assert.deepEqual(await sessions.current(base, "agent"), first);
    const restarted = new ChannelSessions(root);
    assert.deepEqual(await restarted.current(base, "agent"), first);
    const entries = [first];
    for (const extra of [{ peerId: "other.agentid.cn" }, { recipientId: "other-local.agentid.cn" }, { threadId: "topic" }, { channel: "feishu" }, { channel: "feishu", chatId: "group" }, { channel: "feishu", peerId: "other-user" }]) {
      entries.push(await restarted.current(message("消息", extra), "agent"));
    }
    const otherPlugin = await restarted.current(base, "other-agent");
    assert.notEqual(otherPlugin.logicalSessionId, first.logicalSessionId);
    assert.equal(otherPlugin.agentPlugin, "other-agent");
    await restarted.run(base, "other-agent", async () => ({ text: "其他插件回复" }));
    entries.push(await restarted.current(base, "other-agent"));
    assert.equal(new Set(entries.map(entry => entry.logicalSessionId)).size, entries.length);
    assert.equal(new Set(entries.map(entry => entry.sessionId)).size, entries.length);
    assert.equal((await restarted.list()).length, entries.length);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("个人助理目录按来源和插件隔离，名称与切换结果跨重启保留", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-commands-"));
  try {
    let sessions = new ChannelSessions(root);
    const create = async (name: string, id: string, extra = {}) => {
      await sessions.run(message(`/new ${name}`, extra), "personal-assistant", async () => { throw new Error("不应调用模型"); }, async () => ({ text: "已新建", sessionId: id }));
      return sessions.current(message("", extra), "personal-assistant");
    };
    const first = await create("第一个", "backend-one");
    const second = await create("第二个", "backend-two");
    const other = await create("其他来源", "backend-other", { peerId: "other" });
    await sessions.run(message("其他插件"), "other-plugin", async () => ({ text: "完成", sessionId: "backend-plugin" }));
    await (sessions as any).command(message(`/switch ${second.logicalSessionId}`), "personal-assistant");
    const listed = await (sessions as any).command(message("/list"), "personal-assistant");
    assert.match(listed.text, /\d+[.)].*第二个.*当前/);
    assert.match(listed.text, new RegExp(first.logicalSessionId));
    assert.match(listed.text, new RegExp(second.logicalSessionId));
    assert.match(listed.text, /当前/);
    assert.doesNotMatch(listed.text, /其他来源|backend-plugin|other-plugin/);
    for (const id of [other.logicalSessionId, (await sessions.list()).find(entry => entry.agentPlugin === "other-plugin")!.logicalSessionId]) {
      assert.match((await (sessions as any).command(message(`/switch ${id}`), "personal-assistant")).text, /不属于|不存在/);
    }
    const firstNumber = listed.text.split("\n").find((line: string) => line.includes(first.logicalSessionId))!.match(/^(\d+)\./)![1];
    assert.match((await (sessions as any).command(message(`/switch ${firstNumber}`), "personal-assistant")).text, /已切换/);
    assert.equal((await sessions.current(message(""), "personal-assistant")).logicalSessionId, first.logicalSessionId);
    assert.match((await (sessions as any).command(message("/rename 改后的名字"), "personal-assistant")).text, /改后的名字/);
    await sessions.run(message("继续"), "personal-assistant", async id => {
      assert.equal(id, "backend-one");
      return { text: "完成" };
    });
    sessions = new ChannelSessions(root);
    assert.match((await (sessions as any).command(message("/current"), "personal-assistant")).text, /改后的名字/);
    assert.equal((await sessions.current(message(""), "personal-assistant") as any).name, "改后的名字");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("编号必须来自同来源最近列表，五分钟过期或目录变化后要求重新列举", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-command-snapshot-"));
  let clock: ReturnType<typeof mock.method> | undefined;
  try {
    const sessions = new ChannelSessions(root);
    await sessions.current(message(""), "personal-assistant");
    const command = (text: string, extra = {}) => (sessions as any).command(message(text, extra), "personal-assistant");
    assert.match((await command("/switch 1")).text, /先.*\/list/);
    await command("/list");
    assert.match((await command("/switch 0")).text, /编号|用法/);
    assert.match((await command("/switch 99")).text, /编号.*无效|超出/);
    assert.match((await command("/switch 1", { peerId: "other" })).text, /先.*\/list/);
    const now = Date.now();
    clock = mock.method(Date, "now", () => now + 300_001);
    assert.match((await command("/switch 1")).text, /过期/);
    clock.mock.restore();
    await command("/list");
    await command("/name 目录变更");
    assert.match((await command("/switch 1")).text, /目录.*变化|重新.*\/list/);
    await command("/list");
    await sessions.current(message("", { peerId: "other" }), "personal-assistant");
    assert.match((await command("/switch 1")).text, /已切换/);
  } finally { clock?.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("目录命令校验名称、参数与话题限制，普通文本和附件不触发命令", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-command-validation-"));
  try {
    const sessions = new ChannelSessions(root);
    const command = (text: string, extra = {}) => (sessions as any).command(message(text, extra), "personal-assistant");
    for (const text of ["/name", "/rename", `/name ${"字".repeat(81)}`, "/name 控制\u0001字符"]) {
      assert.match((await command(text)).text, /名称|用法/);
    }
    for (const text of ["/list extra", "/switch", "/delete", "/current extra", "/status extra", "/history 0", "/history 51", "/history x", "/help extra"]) {
      assert.match((await command(text)).text, /用法|1.*50/);
    }
    for (const text of ["/list", "/switch 1", "/name 新名称", "/rename 新名称", "/delete 1"]) {
      assert.match((await command(text, { threadId: "topic" })).text, /话题.*不支持|仅支持普通私聊/);
    }
    for (const text of ["/current", "/status", "/history", "/help"]) {
      assert.doesNotMatch((await command(text, { threadId: "topic" })).text, /话题.*不支持/);
    }
    for (const text of ["普通文字", "/listening", "正文 /list", "/new", "/stop", "/cancel", "/list\n正文", "/name 两行\n名称"]) {
      assert.equal(await command(text), undefined);
    }
    assert.equal(await command("/list", { attachments: [{ kind: "file", data: new Uint8Array(), contentType: "text/plain", filename: "文件.txt" }] }), undefined);
    const help = await command("/help");
    for (const name of ["stop", "cancel", "new", "list", "switch", "name", "rename", "current", "status", "history", "delete", "help"]) assert.ok(help.text.includes(`/${name}`));
    assert.match(help.text, /来源|Peer/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("新建名称校验失败不调用控制接口，合法名称续聊后仍持久化", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-name-"));
  try {
    const sessions = new ChannelSessions(root);
    const control = async () => { throw new Error("非法名称不应创建会话"); };
    for (const name of ["字".repeat(81), "控制\u0001字符"]) {
      assert.match((await sessions.run(message(`/new ${name}`), "personal-assistant", async () => { throw new Error("不应调用模型"); }, control)).text, /名称/);
    }
    await sessions.run(message("/new 合法名称"), "personal-assistant", async () => { throw new Error("不应调用模型"); }, async () => ({ text: "已新建", sessionId: "backend" }));
    await sessions.run(message("继续"), "personal-assistant", async () => ({ text: "完成" }));
    assert.equal((await new ChannelSessions(root).current(message(""), "personal-assistant") as any).name, "合法名称");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("状态附加模型信息，历史控制仅接收当前后端会话与合法条数", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-command-control-"));
  try {
    const sessions = new ChannelSessions(root);
    const initial = await sessions.command(message("/status"), "personal-assistant", async () => ({ text: "模型来源：openai" }));
    assert.match(initial!.text, /当前没有个人助理会话/);
    assert.match(initial!.text, /模型来源：openai/);
    await sessions.run(message("普通任务"), "personal-assistant", async () => ({ text: "完成", sessionId: "backend-current" }));
    const current = await sessions.current(message(""), "personal-assistant");
    const requests: SessionControlRequest[] = [];
    const control = async (request: SessionControlRequest) => { requests.push(request); return { text: "模型信息与保留历史" }; };
    const status = await (sessions as any).command(message("/status"), "personal-assistant", control, { busy: true });
    assert.match(status.text, new RegExp(current.logicalSessionId));
    assert.match(status.text, /执行中|正在执行/);
    assert.match(status.text, /模型信息/);
    await (sessions as any).command(message("/history"), "personal-assistant", control);
    await (sessions as any).command(message("/history 50"), "personal-assistant", control);
    assert.deepEqual(requests, [
      { operation: "status", sessionId: "backend-current" },
      { operation: "history", sessionId: "backend-current", limit: 10 },
      { operation: "history", sessionId: "backend-current", limit: 50 },
    ]);
    const failed = await (sessions as any).command(message("/history"), "personal-assistant", async () => { throw new Error("本地历史读取失败"); });
    assert.match(failed.text, /本地历史读取失败/);
    assert.match((await (sessions as any).command(message("/history"), "personal-assistant")).text, /不支持|尚未|不可用/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("删除仅允许非当前同来源会话，历史或落盘失败时绑定保留以便重试", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-command-delete-"));
  let failure: ReturnType<typeof mock.method> | undefined;
  try {
    const sessions = new ChannelSessions(root);
    const first = await sessions.current(message(""), "personal-assistant");
    await sessions.run(message("/new"), "personal-assistant", async () => { throw new Error("不应调用模型"); }, async () => ({ text: "已创建", sessionId: "current" }));
    const current = await sessions.current(message(""), "personal-assistant");
    const calls: string[] = [];
    const options = { deleteSession: async (entry: { logicalSessionId: string }) => { calls.push(entry.logicalSessionId); } };
    assert.match((await (sessions as any).command(message(`/delete ${current.logicalSessionId}`), "personal-assistant", undefined, options)).text, /当前.*先.*\/new|先.*\/switch/);
    assert.deepEqual(calls, []);
    const failed = await (sessions as any).command(message(`/delete ${first.logicalSessionId}`), "personal-assistant", undefined, { deleteSession: async () => { throw new Error("历史删除失败"); } });
    assert.match(failed.text, /历史删除失败/);
    assert.match(failed.text, /保留|重试/);
    assert.equal((await sessions.list()).length, 2);
    failure = mock.method(fsSync, "renameSync", () => { throw new Error("绑定保存失败"); });
    const writeFailed = await (sessions as any).command(message(`/delete ${first.logicalSessionId}`), "personal-assistant", undefined, options);
    assert.match(writeFailed.text, /绑定保存失败/);
    assert.equal((await sessions.list()).length, 2);
    failure.mock.restore();
    const deleted = await (sessions as any).command(message(`/delete ${first.logicalSessionId}`), "personal-assistant", undefined, options);
    assert.match(deleted.text, /已删除/);
    assert.deepEqual(calls, [first.logicalSessionId, first.logicalSessionId]);
    assert.deepEqual((await new ChannelSessions(root).list()).map(entry => entry.logicalSessionId), [current.logicalSessionId]);
    assert.match((await (sessions as any).command(message(`/switch ${first.logicalSessionId}`), "personal-assistant")).text, /不存在|不属于/);
  } finally { failure?.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("忙时目录变更明确要求先停止，查询仍可立即完成", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-command-busy-"));
  try {
    const sessions = new ChannelSessions(root);
    for (const text of ["/switch 1", "/name 名称", "/delete 1"]) {
      assert.match((await (sessions as any).command(message(text), "personal-assistant", undefined, { busy: true })).text, /\/stop/);
    }
    assert.match((await (sessions as any).command(message("/status"), "personal-assistant", undefined, { busy: true })).text, /执行中|正在执行/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("取消立即释放执行状态，旧结果迟到也不能覆盖新任务绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-abort-late-"));
  let release!: () => void;
  try {
    const sessions = new ChannelSessions(root);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const old = new Promise<{ text: string; sessionId: string }>(resolve => { release = () => resolve({ text: "旧结果", sessionId: "old-backend" }); });
    const cancellation = new AbortController();
    const running = (sessions.run as any)(message("旧任务"), "personal-assistant", async () => { entered(); return old; }, undefined, cancellation.signal);
    await started;
    cancellation.abort(new Error("已取消旧任务"));
    const rejected = assert.rejects(running, /已取消旧任务/);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(sessions.isBusy(channelSourceKey(message(""))), false);
    await rejected;
    assert.equal(sessions.isBusy(channelSourceKey(message(""))), false);
    await sessions.run(message("新任务"), "personal-assistant", async () => ({ text: "新结果", sessionId: "new-backend" }));
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal((await sessions.current(message(""), "personal-assistant")).sessionId, "new-backend");
    assert.equal((await sessions.list()).length, 1);
  } finally { release?.(); await rm(root, { recursive: true, force: true }); }
});

test("排队或调用前取消不会调用 Agent，也不会写入绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-abort-queued-"));
  let release!: () => void;
  try {
    const sessions = new ChannelSessions(root);
    const cancellation = new AbortController();
    cancellation.abort(new Error("预取消"));
    await assert.rejects((sessions.run as any)(message("不执行"), "personal-assistant", async () => { throw new Error("不应调用"); }, undefined, cancellation.signal), /预取消/);
    assert.deepEqual(await sessions.list(), []);
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = sessions.run(message("正在运行"), "personal-assistant", async () => { await gate; return { text: "已完成", sessionId: "first" }; });
    const queuedCancellation = new AbortController();
    let called = false;
    const queued = (sessions.run as any)(message("队列任务"), "personal-assistant", async () => { called = true; return { text: "不应执行" }; }, undefined, queuedCancellation.signal);
    queuedCancellation.abort(new Error("取消队列任务"));
    await assert.rejects(queued, /取消队列任务/);
    release(); await first;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(called, false);
    assert.equal((await sessions.list()).length, 1);
  } finally { release?.(); await rm(root, { recursive: true, force: true }); }
});

test("current 创建绑定期间取消会立即返回且不能提交迟到绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-current-abort-"));
  let release!: () => void;
  let pending: Promise<string> | undefined;
  let failure: ReturnType<typeof mock.method> | undefined;
  try {
    const sessions = new ChannelSessions(root);
    await sessions.list();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = fs.writeFile;
    failure = mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      await original(...args);
      entered();
      await gate;
    });
    const cancellation = new AbortController();
    pending = (sessions.current as any)(message("创建身份"), "personal-assistant", cancellation.signal).then(() => "创建完成", (error: Error) => error.message);
    await started;
    cancellation.abort(new Error("取消创建身份"));
    assert.equal(await Promise.race([pending, new Promise<string>(resolve => setImmediate(() => resolve("仍在等待")))]), "取消创建身份");
    release();
    await pending;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(await sessions.list(), []);
    assert.deepEqual(await new ChannelSessions(root).list(), []);
  } finally { release?.(); await pending; failure?.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("切换正在提交时新任务等待目录落盘后使用目标会话", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-switch-submit-"));
  let release!: () => void;
  let switching: Promise<unknown> | undefined;
  let running: Promise<unknown> | undefined;
  let failure: ReturnType<typeof mock.method> | undefined;
  try {
    const sessions = new ChannelSessions(root);
    await sessions.run(message("旧任务"), "personal-assistant", async () => ({ text: "完成", sessionId: "target-backend" }));
    const target = await sessions.current(message(""), "personal-assistant");
    await sessions.run(message("/new"), "personal-assistant", async () => { throw new Error("不应调用"); }, async () => ({ text: "已新建", sessionId: "old-backend" }));
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = fs.writeFile;
    failure = mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      await original(...args);
      entered();
      await gate;
    });
    switching = sessions.command(message(`/switch ${target.logicalSessionId}`), "personal-assistant");
    await started;
    let routed = "";
    running = sessions.run(message("新任务"), "personal-assistant", async id => { routed = id; return { text: "完成" }; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(routed, "");
    release();
    await switching;
    await running;
    assert.equal(routed, "target-backend");
    assert.equal((await sessions.current(message(""), "personal-assistant")).logicalSessionId, target.logicalSessionId);
  } finally { release?.(); await switching; await running; failure?.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("取消排队的 current 不会让后续写入越过仍在提交的目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-current-queued-abort-"));
  let release!: () => void;
  let first: Promise<unknown> | undefined;
  let last: Promise<unknown> | undefined;
  let failure: ReturnType<typeof mock.method> | undefined;
  try {
    const sessions = new ChannelSessions(root);
    await sessions.list();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = fs.writeFile;
    let writes = 0;
    failure = mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      writes++;
      await original(...args);
      entered();
      await gate;
    });
    first = sessions.current(message("首个"), "personal-assistant");
    await started;
    const cancellation = new AbortController();
    const cancelled = sessions.current(message("取消", { peerId: "cancelled" }), "personal-assistant", cancellation.signal);
    const rejected = assert.rejects(cancelled, /取消排队身份/);
    await new Promise<void>(resolve => setImmediate(resolve));
    cancellation.abort(new Error("取消排队身份"));
    await rejected;
    last = sessions.current(message("最后", { peerId: "last" }), "personal-assistant");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(writes, 1);
    release();
    await first;
    await last;
    assert.equal((await sessions.list()).length, 2);
  } finally { release?.(); await first; await last; failure?.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("并发 current 只创建一个身份，写入失败可重试且不发布未落盘绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-current-write-"));
  try {
    const sessions = new ChannelSessions(root);
    await sessions.list();
    await mkdir(join(root, "channel-sessions.json"));
    await assert.rejects(sessions.current(message("管理命令"), "agent"), /EISDIR/);
    assert.deepEqual(await sessions.list(), []);
    await rm(join(root, "channel-sessions.json"), { recursive: true });
    const entries = await Promise.all(Array.from({ length: 4 }, () => sessions.current(message("管理命令"), "agent")));
    assert.equal(new Set(entries.map(entry => entry.logicalSessionId)).size, 1);
    assert.equal((await sessions.list()).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("失败轮次不产生成功元数据且保留首次待创建绑定，控制回复没有归档元数据", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-completion-"));
  try {
    const sessions = new ChannelSessions(root);
    const current = await sessions.current(message("问题"), "agent");
    await assert.rejects(sessions.run(message("问题"), "agent", async () => { throw new Error("Agent失败"); }), /Agent失败/);
    assert.deepEqual(await sessions.current(message("问题"), "agent"), current);
    for (const text of ["/help", "/clear", "/new", "/status"]) {
      const result = await sessions.run(message(text), "agent", async () => { throw new Error("不应调用"); });
      assert.equal(result.source, undefined);
      assert.equal(result.response, undefined);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("逻辑会话 ID 在 Agent 调用前可见且续用，调用失败不保存新绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-logical-callback-"));
  try {
    const sessions = new ChannelSessions(root);
    let firstId = "";
    await sessions.run(message("首次"), "agent", async (_sessionId, _newSession, logicalSessionId) => {
      assert.match(logicalSessionId!, /^[0-9a-f-]{36}$/i);
      firstId = logicalSessionId!;
      return { text: "完成" };
    });
    await sessions.run(message("继续"), "agent", async (_sessionId, _newSession, logicalSessionId) => {
      assert.equal(logicalSessionId, firstId);
      return { text: "继续完成" };
    });

    const other = message("另一个话题", { threadId: "topic-2" });
    let failedId = "";
    await assert.rejects(sessions.run(other, "agent", async (_sessionId, _newSession, logicalSessionId) => {
      failedId = logicalSessionId!;
      assert.notEqual(failedId, firstId);
      throw new Error("Agent失败");
    }), /Agent失败/);
    assert.equal((await sessions.current(other, "agent")).logicalSessionId === failedId, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("切换插件的普通调用失败时保留原活动会话和后端续聊目标", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-plugin-failure-"));
  try {
    const sessions = new ChannelSessions(root);
    const first = await sessions.run(message("原会话"), "agent-a", async () => ({ text: "原回复", sessionId: "backend-old" }));
    const before = await sessions.list();
    await assert.rejects(sessions.run(message("切换"), "agent-b", async (id, newSession) => {
      assert.notEqual(id, "backend-old");
      assert.equal(newSession, true);
      throw new Error("新插件失败");
    }), /新插件失败/);
    assert.deepEqual(await sessions.list(), before);
    const current = await new ChannelSessions(root).current(message("管理命令"), "agent-a");
    assert.equal(current.logicalSessionId, first.logicalSessionId);
    assert.equal(current.sessionId, "backend-old");
    const resumed = await sessions.run(message("继续"), "agent-a", async (id, newSession) => {
      assert.equal(id, "backend-old");
      assert.equal(newSession, false);
      return { text: "继续回复" };
    });
    assert.equal(resumed.logicalSessionId, first.logicalSessionId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("旧文件迁移失败后同实例可在磁盘恢复后重试", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-migration-retry-"));
  let failure: ReturnType<typeof mock.method> | undefined;
  try {
    const source = channelSourceKey(message("继续"));
    await writeFile(join(root, "channel-sessions.json"), JSON.stringify({ [source]: { source, agentPlugin: "agent", sessionId: "backend-old", updatedAt: "2026-10-20T00:00:00.000Z" } }));
    failure = mock.method(fsSync, "renameSync", () => { throw Object.assign(new Error("迁移写入失败"), { code: "EACCES" }); });
    const sessions = new ChannelSessions(root);
    await assert.rejects(sessions.current(message("继续"), "agent"), /迁移写入失败/);
    failure.mock.restore();
    const current = await sessions.current(message("继续"), "agent");
    assert.equal(current.sessionId, "backend-old");
    assert.equal((await sessions.list()).length, 1);
    assert.equal(JSON.parse(await readFile(join(root, "channel-sessions.json"), "utf8")).version, 1);
  } finally { failure?.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("目录限制为 0700，迁移与后续原子写入将既存文件收紧到 0600", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-permissions-"));
  try {
    const directory = join(root, "private");
    const sessions = new ChannelSessions(directory);
    await sessions.current(message("管理命令"), "agent");
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    const file = join(directory, "channel-sessions.json");
    await chmod(file, 0o666);
    await sessions.run(message("消息"), "agent", async () => ({ text: "回复" }));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const source = channelSourceKey(message("管理命令"));
    await writeFile(file, JSON.stringify({ [source]: { source, agentPlugin: "agent", sessionId: "backend-old", updatedAt: "2026-10-20T00:00:00.000Z" } }));
    await chmod(file, 0o666);
    await new ChannelSessions(directory).list();
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(directory), ["channel-sessions.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("不同实例写入不共享临时文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-temporary-"));
  try {
    const first = new ChannelSessions(root);
    const second = new ChannelSessions(root);
    await Promise.all([first.list(), second.list()]);
    await Promise.all([first.current(message("甲"), "agent"), second.current(message("乙"), "agent")]);
    const stored = JSON.parse(await readFile(join(root, "channel-sessions.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.ok((await readdir(root)).every(name => name === "channel-sessions.json"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("旧版 channel-sessions.json 可读且加载时补逻辑会话 ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-legacy-file-"));
  try {
    const source = JSON.stringify(["aun", "local.agentid.cn", "", "peer.agentid.cn", ""]);
    await writeFile(join(root, "channel-sessions.json"), JSON.stringify({ [source]: { source, agentPlugin: "agent", sessionId: "backend-old", updatedAt: "2026-10-20T00:00:00.000Z" } }));
    const sessions = new ChannelSessions(root);
    const active = await sessions.current(message("继续"), "agent");
    assert.equal(active.sessionId, "backend-old");
    assert.match(active.logicalSessionId, /^[0-9a-f-]{36}$/i);
    let seen = "";
    const turn = await sessions.run(message("继续"), "agent", async id => { seen = id; return { text: "完成", sessionId: "backend-next" }; });
    assert.equal(seen, "backend-old");
    assert.equal(turn.logicalSessionId, active.logicalSessionId);
    assert.equal(turn.response?.sessionId, "backend-next");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("/new 创建新会话且后续消息使用新绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-"));
  try {
    const sessions = new ChannelSessions(root);
    const calls: string[] = [];
    const control: SessionControlRequest[] = [];
    const first = await sessions.run(message("你好"), "agent", async (sessionId) => {
      calls.push(sessionId);
      return { text: "旧回复", sessionId: "old-session" };
    });
    assert.equal(first.sessionId, "old-session");
    const created = await sessions.run(message("/new 新任务"), "agent", async () => {
      throw new Error("普通消息不应处理 /new");
    }, async (request) => {
      control.push(request);
      return { text: "已创建新会话", sessionId: "new-session" };
    });
    assert.deepEqual(control, [{ operation: "new", sessionId: control[0].sessionId, name: "新任务" }]);
    assert.equal(created.sessionId, "new-session");
    await sessions.run(message("继续"), "agent", async (sessionId) => {
      calls.push(sessionId);
      return { text: "新回复" };
    });
    assert.deepEqual(calls, [calls[0], "new-session"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("历史切换成功后保存新的活动绑定并保留原会话", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-switch-"));
  try {
    const sessions = new ChannelSessions(root);
    await sessions.run(message("旧消息"), "agent", async () => ({ text: "旧回复", sessionId: "old-session" }));
    let activated = "";
    const switched = await (sessions as any).switchTo(message("/session switch 1"), "agent", async (sessionId: string) => {
      activated = sessionId;
      return { text: "切换成功并显示历史", sessionId };
    });
    assert.match(switched.text, /切换成功/);
    let routed = "";
    await sessions.run(message("续聊"), "agent", async sessionId => { routed = sessionId; return { text: "新回复" }; });
    assert.equal(routed, activated);
    assert.equal((await sessions.list()).length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("/new 控制失败不改变活动绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-failure-"));
  try {
    const sessions = new ChannelSessions(root);
    await sessions.run(message("你好"), "agent", async () => ({ text: "旧", sessionId: "old-session" }));
    await assert.rejects(
      sessions.run(message("/new"), "agent", async () => ({ text: "不应调用" }), async () => { throw new Error("创建失败"); }),
      /创建失败/,
    );
    let session = "";
    await sessions.run(message("继续"), "agent", async (sessionId) => { session = sessionId; return { text: "旧" }; });
    assert.equal(session, "old-session");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("来源忙时立即拒绝 /new，且话题中拒绝 /new", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-busy-"));
  try {
    const sessions = new ChannelSessions(root);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const running = sessions.run(message("长任务"), "agent", async () => { await gate; return { text: "完成", sessionId: "old" }; });
    assert.equal(sessions.isBusy(channelSourceKey(message("长任务"))), true);
    await assert.rejects(sessions.run(message("/new"), "agent", async () => ({ text: "不应调用" }), async () => ({ text: "不应调用", sessionId: "new" })), /忙|执行/);
    release();
    await running;
    assert.equal(sessions.isBusy(channelSourceKey(message("长任务"))), false);
    const topic = await sessions.run(message("/new", { threadId: "topic-1" }), "agent", async () => ({ text: "不应调用" }), async () => ({ text: "不应调用", sessionId: "new" }));
    assert.match(topic.text, /话题.*不支持.*\/new/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("普通文本与 /newspaper 不触发会话控制", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-exact-"));
  try {
    const sessions = new ChannelSessions(root);
    let controls = 0;
    const calls: string[] = [];
    for (const text of ["/newspaper", "正文引用 /new", "/new\n正文", "```\n/new\n```", "/new/path"]) {
      await sessions.run(message(text), "agent", async (sessionId) => { calls.push(sessionId); return { text: "回复" }; }, async () => { controls++; return { text: "不应调用", sessionId: "new" }; });
    }
    assert.equal(controls, 0);
    assert.equal(calls.length, 5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("旧插件不支持 /new 时明确回复且保留旧绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-legacy-"));
  try {
    const sessions = new ChannelSessions(root);
    await sessions.run(message("你好"), "agent", async () => ({ text: "旧", sessionId: "old" }));
    const before = await sessions.list();
    const reply = await sessions.run(message("/new"), "agent", async () => { throw new Error("命令不得发送给模型"); });
    assert.match(reply.text, /不支持.*新建会话/);
    assert.deepEqual(await sessions.list(), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("/new 控制未返回会话标识时拒绝成功且不改绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-invalid-"));
  try {
    const sessions = new ChannelSessions(root);
    await sessions.run(message("你好"), "agent", async () => ({ text: "旧", sessionId: "old" }));
    await assert.rejects(sessions.run(message("/new"), "agent", async () => { throw new Error("不应调用"); }, async () => ({ text: "已创建" })), /会话标识/);
    assert.equal((await sessions.list())[0].sessionId, "old");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("/new 拒绝非字符串或空白会话标识并保留旧绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-new-invalid-type-"));
  try {
    const sessions = new ChannelSessions(root);
    await sessions.run(message("你好"), "agent", async () => ({ text: "旧", sessionId: "old" }));
    for (const sessionId of [123, "   "] as any[]) {
      await assert.rejects(sessions.run(message("/new"), "agent", async () => ({ text: "不应调用" }), async () => ({ text: "已创建", sessionId })), /会话标识/);
      assert.equal((await sessions.list())[0].sessionId, "old");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("已知但未支持的会话命令不交给 Agent，/clear 提示改用 /new", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-unsupported-"));
  try {
    const sessions = new ChannelSessions(root);
    const unsupported = ["/s", "/session foo", "/slist", "/name x", "/rename x", "/del x", "/status", "/stop", "/pause", "/resume", "/compact", "/fork", "/rewind", "/rw", "/repair", "/renew"];
    for (const text of unsupported) {
      const result = await sessions.run(message(text), "agent", async () => { throw new Error("会话命令不得发送给模型"); });
      assert.match(result.text, /暂不支持/);
    }
    const clear = await sessions.run(message("/clear"), "agent", async () => { throw new Error("/clear 不得发送给模型"); });
    assert.match(clear.text, /\/new/);
    const clearArgs = await sessions.run(message("/clear all"), "agent", async () => { throw new Error("带参数的 /clear 不得发送给模型"); });
    assert.match(clearArgs.text, /\/new/);
    const ordinary = await sessions.run(message("/unknown text"), "agent", async () => ({ text: "普通消息" }));
    assert.equal(ordinary.text, "普通消息");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("/help 返回会话命令说明及当前插件能力", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-help-"));
  try {
    const sessions = new ChannelSessions(root);
    const call = async () => { throw new Error("/help 不得发送给模型"); };
    const supported = await sessions.run(message("/help"), "agent", call, async () => ({ text: "", sessionId: "new" }));
    assert.match(supported.text, /\/new \[名称\]/);
    assert.match(supported.text, /话题.*不支持/);
    assert.match(supported.text, /其他.*不支持/);
    const unsupported = await sessions.run(message("/help"), "agent", call);
    assert.match(unsupported.text, /不支持.*新建会话/);
    assert.deepEqual(await sessions.list(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

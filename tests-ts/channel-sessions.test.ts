import assert from "node:assert/strict";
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
    assert.deepEqual(await restarted.current(base, "other-agent"), first);
    await restarted.run(base, "other-agent", async () => ({ text: "其他插件回复" }));
    entries.push(await restarted.current(base, "other-agent"));
    assert.equal(new Set(entries.map(entry => entry.logicalSessionId)).size, entries.length);
    assert.equal(new Set(entries.map(entry => entry.sessionId)).size, entries.length);
    assert.equal((await restarted.list()).length, entries.length);
  } finally { await rm(root, { recursive: true, force: true }); }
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
    failure = mock.method(fs, "rename", async () => { throw Object.assign(new Error("迁移写入失败"), { code: "EACCES" }); });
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

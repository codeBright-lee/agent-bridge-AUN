import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionControlRequest } from "../src-ts/agent";
import { ChannelSessions } from "../src-ts/channel-sessions";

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
    await assert.rejects(sessions.run(message("/new"), "agent", async () => ({ text: "不应调用" }), async () => ({ text: "不应调用", sessionId: "new" })), /忙|执行/);
    release();
    await running;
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

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv/dist/2020";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { DshChromePlugin } from "../src-ts/plugins/dsh-chrome";
import type { PluginAbilityInvocation } from "../src-ts/plugin";

async function fixture(desktop = false) {
  let active = "session-user", created = 0;
  const sessions = [{ id: active, title: "原通道任务", active: true }, { id: "session-old", title: "已有任务", active: false }];
  const blank = new Set<string>();
  const sent: Array<{ id: string; task: string; attachmentOutput?: boolean }> = [];
  let gate: Promise<void> | undefined;
  const dataDir = await mkdtemp(join(tmpdir(), "dsh-task-ability-"));
  const client = {
    connect: async () => undefined, connected: () => true, close() {}, activeSession: async () => active,
    createSession: async (forceNew = false) => {
      if (!forceNew && blank.has(active)) return active;
      if (forceNew && blank.has(active)) throw new Error("DSH 当前空白会话已绑定其他通道");
      active = `session-new-${++created}`; blank.add(active); sessions.push({ id: active, title: "新任务", active: false }); return active;
    },
    activateSession: async (id: string) => { if (!sessions.some(s => s.id === id)) throw new Error("任务不存在，未发送消息"); active = id; },
    listSessions: async () => sessions.map(s => ({ ...s, active: s.id === active })),
    readSessionHistory: async (id: string) => { if (id !== active) throw new Error("网页只读当前任务"); return [{ role: "user" as const, text: "历史问题" }, { role: "assistant" as const, text: "历史回复" }]; },
    complete: async (request: { task: string; attachmentOutput?: boolean }) => { blank.delete(active); sent.push({ id: active, task: request.task, attachmentOutput: request.attachmentOutput }); await gate; return { text: "实际回复", sessionId: active }; },
  };
  const plugin = desktop ? new DshPlugin({ client }) : new DshChromePlugin({ client });
  await plugin.activate({ config: {}, dataDir });
  return {
    plugin, client, sessions, sent, active: () => active, block: (value: Promise<void> | undefined) => { gate = value; },
    call: async (path: string, params: unknown = {}, callerAid: string | null = "peer.agentid.cn", providerAid = "dsh.agentid.cn", signal = new AbortController().signal, uploadAttachments?: PluginAbilityInvocation["uploadAttachments"]) => {
      const ability = plugin.abilities.find(a => a.definition.path === `agent/task/${path}`);
      assert.ok(ability, `缺少 ${path} 能力`);
      const context = { providerAid, callerAid: callerAid ?? undefined, path: ability.definition.path, signal, uploadAttachments } as PluginAbilityInvocation;
      const result = await ability.handler(params, context);
      const ajv = new Ajv({ strict: false });
      assert.equal(ajv.validate(ability.definition.result_schema, result), true, ajv.errorsText());
      return result as any;
    },
    close: async () => { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); },
  };
}

test("DSH 两种插件注册任务管理契约，最近任务和正文查询不发送也不切换", async () => {
  for (const desktop of [false, true]) {
    const f = await fixture(desktop);
    try {
      assert.deepEqual(f.plugin.abilities.map(a => a.definition.path), ["agent/status/readiness", "agent/task/run", "agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", ...(desktop ? ["agent/document/generate"] : [])]);
      const recent = await f.call("recent", { limit: 1 });
      assert.equal(recent.sessions.length, 1);
      assert.equal(recent.sessions[0].title, "原通道任务");
      assert.equal(recent.complete, false);
      assert.equal(recent.scope, "sidebar");
      if (desktop) f.plugin.sessionHistory = { scope: "persisted", mode: "all", limitation: "本机历史", listSessions: async () => ({ supported: false, reason: "不用" }), readSession: async () => ({ supported: true, session: { id: "session-user", title: "持久化任务" }, turns: [{ role: "assistant", text: "真实落盘回复" }], complete: true, missingReasons: [], readAt: new Date().toISOString() }) };
      const read = await f.call("read", { sessionId: "session-user", limit: 1 });
      assert.equal(read.turns[0].text, desktop ? "真实落盘回复" : "历史问题");
      if (!desktop) {
        assert.ok(read.nextCursor);
        const second = await f.call("read", { sessionId: "session-user", cursor: read.nextCursor });
        assert.equal(second.turns[0].text, "历史回复");
        f.client.readSessionHistory = async () => [{ role: "user", text: "已变化" }];
        await assert.rejects(f.call("read", { sessionId: "session-user", cursor: read.nextCursor }), /游标|变化/);
      }
      assert.equal(f.active(), "session-user");
      assert.equal(f.sent.length, 0);
    } finally { await f.close(); }
  }
});

test("任务选择按认证 Peer 与 Provider 隔离，切换新建后只继续各自任务", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "session-old" });
    assert.equal(f.sent.length, 0);
    const continued = await f.call("run", { task: "继续已有任务" });
    assert.equal(continued.sessionId, "session-old");
    await f.call("run", { task: "其他 Peer" }, "other.agentid.cn");
    await f.call("run", { task: "另一 Provider" }, "peer.agentid.cn", "other-provider.agentid.cn");
    await f.call("run", { task: "原 Peer 再来" });
    const created = await f.call("new");
    await f.call("run", { task: "继续新建任务" });
    assert.deepEqual(f.sent.map(s => s.id), ["session-old", "session-new-1", "session-new-2", "session-old", created.sessionId]);
    f.sessions.splice(f.sessions.findIndex(s => s.id === created.sessionId), 1);
    await assert.rejects(f.call("run", { task: "目标消失不能新建兜底" }), /不存在/);
    assert.equal(f.sent.length, 5);
  } finally { await f.close(); }
});

test("空白任务已被远程 Peer 选择时不被另一 Peer 静默复用", async () => {
  const f = await fixture();
  try {
    const created = await f.call("new");
    assert.equal(f.active(), created.sessionId);
    await assert.rejects(f.call("run", { task: "不能接管空白任务" }, "other.agentid.cn"), /空白会话已绑定/);
    await assert.rejects(f.call("new", {}, "other.agentid.cn"), /空白会话已绑定/);
    await assert.rejects(f.plugin.handle({ task: "普通通道也不能接管空白任务" }), /空白会话已绑定/);
    assert.equal(f.sent.length, 0);
    assert.equal(f.active(), created.sessionId);
  } finally { await f.close(); }
});

test("远程新建不能把当前已有空白页冒充新任务", async () => {
  const f = await fixture();
  try {
    const current = await f.client.createSession();
    await assert.rejects(f.call("new"), /空白会话已绑定/);
    assert.equal(f.active(), current);
    assert.equal(f.sent.length, 0);
    assert.equal((await f.call("run", { task: "独立入口可使用未绑定空白页" })).sessionId, current);
  } finally { await f.close(); }
});

test("续聊激活期间取消不发送，远程执行期间持久化历史入口保持忙碌", async () => {
  const f = await fixture(true);
  try {
    await f.call("switch", { sessionId: "session-old" });
    await f.client.activateSession("session-user");
    const controller = new AbortController();
    const activate = f.client.activateSession;
    f.client.activateSession = async id => { await activate(id); controller.abort(new Error("取消激活")); };
    await assert.rejects(f.call("run", { task: "不应发出" }, "peer.agentid.cn", "dsh.agentid.cn", controller.signal), /取消/);
    assert.equal(f.sent.length, 0);
    f.client.activateSession = activate;
    let release!: () => void;
    f.block(new Promise<void>(resolve => { release = resolve; }));
    const running = f.call("run", { task: "占用历史读取" });
    while (!f.sent.length) await new Promise(resolve => setImmediate(resolve));
    const read = await f.plugin.sessionHistory!.readSession({ sessionId: "session-old", limit: 1 });
    assert.equal(read.supported, false);
    if (!read.supported) assert.match(read.reason, /正在处理任务/);
    release(); await running;
  } finally { await f.close(); }
});

test("任务能力拒绝未知字段和越界，旧宿主只能运行独立任务", async () => {
  const f = await fixture();
  try {
    for (const [path, params] of [["recent", { limit: 51 }], ["recent", { limit: 0 }], ["read", { sessionId: "session-user", limit: 101 }], ["read", { sessionId: "session-user", cursor: "x".repeat(4097) }], ["switch", { sessionId: " " }], ["switch", { sessionId: "session-old", callerAid: "forged.agentid.cn" }], ["new", { task: "不能发送" }]] as const) await assert.rejects(f.call(path, params), /参数|标识|游标/);
    for (const path of ["switch", "new"]) await assert.rejects(f.call(path, path === "switch" ? { sessionId: "session-old" } : {}, null), /身份|升级/);
    await f.call("run", { task: "旧宿主独立任务" }, null);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].id, "session-new-1");
    f.client.readSessionHistory = async () => [{ role: "user", text: "x".repeat(60_001) }];
    await assert.rejects(f.call("read", { sessionId: "session-new-1" }), /60,000|60000/);
  } finally { await f.close(); }
});

test("DSH 未选择任务时仍逐次隔离，任务文本校验和附件上传继续生效", async () => {
  const f = await fixture();
  try {
    await f.call("run", { task: "最近任务" });
    await f.call("run", { task: "切换会话：不能作为快捷命令" });
    assert.notEqual(f.sent[0].id, f.sent[1].id);
    for (const value of [{}, { task: " " }, { task: "任务", sessionId: "session-user" }, { task: "x".repeat(20_001) }]) await assert.rejects(f.call("run", value), /任务参数/);
    f.client.complete = async () => ({ text: "实际附件", attachments: [{ kind: "file", data: Buffer.from("a"), filename: "报告.txt", contentType: "text/plain" }] } as any);
    await assert.rejects(f.call("run", { task: "产生附件" }), /附件上传/);
    const reference = { owner_aid: "dsh.agentid.cn", object_key: "shared/report.txt", filename: "报告.txt", content_type: "text/plain", size_bytes: 1, sha256: "a".repeat(64) };
    const result = await f.call("run", { task: "产生附件" }, "peer.agentid.cn", "dsh.agentid.cn", new AbortController().signal, async items => { assert.equal(items[0].filename, "报告.txt"); return [reference]; });
    assert.deepEqual(result.attachments, [reference]);
  } finally { await f.close(); }
});

test("DSH 桌面任务启用持久化附件读取，网页任务保留现有文本传输", async () => {
  for (const desktop of [false, true]) {
    const f = await fixture(desktop);
    try {
      await f.call("run", { task: "查询天气" });
      assert.equal(f.sent[0].attachmentOutput, desktop);
    } finally { await f.close(); }
  }
});

test("DSH 插件重载后清除远程选择", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "session-old" });
    await f.plugin.deactivate("reload");
    await f.plugin.activate({ config: {} });
    await f.call("run", { task: "重载后独立新任务" });
    assert.equal(f.sent[0].id, "session-new-1");
  } finally { await f.close(); }
});

test("排队取消不切换桌面，远程管理不改普通聊天通道的选择", async () => {
  const f = await fixture(true);
  let finish!: () => void;
  try {
    await f.plugin.handle({ sessionId: "session-user", task: "普通通道建立绑定" });
    await f.call("switch", { sessionId: "session-old" });
    await f.plugin.handle({ sessionId: "session-user", task: "普通通道仍继续原任务" });
    assert.equal(f.sent.at(-1)?.id, "session-user");
    f.block(new Promise<void>(resolve => { finish = resolve; }));
    const running = f.call("run", { task: "占用队列" });
    while (f.sent.at(-1)?.task !== "占用队列") await new Promise(resolve => setImmediate(resolve));
    const controller = new AbortController();
    const queued = f.call("switch", { sessionId: "session-user" }, "other.agentid.cn", "dsh.agentid.cn", controller.signal);
    controller.abort(new Error("取消排队"));
    finish(); await running;
    await assert.rejects(queued, /取消排队/);
    assert.equal(f.active(), "session-old");
  } finally { finish?.(); await f.close(); }
});

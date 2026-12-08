import assert from "node:assert/strict";
import test from "node:test";
import { AgentTaskAbilities, type TaskAbilityAdapter } from "../src-ts/plugins/agent-task-abilities";
import type { PluginAbilityInvocation } from "../src-ts/plugin";

function fixture() {
  let created = 0;
  const sent: string[] = [];
  const adapter: TaskAbilityAdapter = {
    execute: async (_context, _action, work) => work(),
    scope: () => "current",
    recent: async () => ({ supported: true, sessions: [{ id: "old", title: "已有任务" }], complete: false, missingReasons: ["仅当前目录"], readAt: "2026-11-10T00:00:00Z" }),
    read: async ({ sessionId }) => ({ supported: true, session: { id: sessionId, title: sessionId }, turns: [{ role: "assistant", text: "历史回复" }], complete: true, missingReasons: [], readAt: "2026-11-10T00:00:00Z" }),
    select: async id => ({ sessionId: id ?? `new-${++created}`, title: "任务" }),
    run: async (_request, id) => { const sessionId = id ?? `new-${++created}`; sent.push(sessionId); return { text: "回复", sessionId }; },
  };
  const tasks = new AgentTaskAbilities(adapter);
  const call = (action: string, value: unknown = {}, callerAid: string | null = "peer", providerAid = "provider", signal = new AbortController().signal) => {
    const ability = tasks.abilities.find(a => a.definition.path === `agent/task/${action}`)!;
    return ability.handler(value, { callerAid: callerAid ?? undefined, providerAid, signal, path: ability.definition.path } as PluginAbilityInvocation) as Promise<any>;
  };
  return { adapter, tasks, call, sent };
}

test("通用任务能力隔离 Provider/Peer，重载清除选择，无选择执行始终新建", async () => {
  const f = fixture();
  await f.call("switch", { sessionId: "old" });
  assert.equal((await f.call("run", { task: "继续" })).sessionId, "old");
  await f.call("run", { task: "另一 Peer" }, "other");
  await f.call("run", { task: "另一 Provider" }, "peer", "other");
  const next = await f.call("new");
  assert.equal((await f.call("run", { task: "新任务续聊" })).sessionId, next.sessionId);
  f.tasks.reset();
  await f.call("run", { task: "重载之后" });
  assert.deepEqual(f.sent, ["old", "new-1", "new-2", "new-3", "new-4"]);
});

test("通用任务能力拒绝伪造参数、无认证选择和预取消，正文保持只读", async () => {
  const f = fixture();
  await assert.rejects(f.call("switch", { sessionId: "old", callerAid: "fake" }), /参数/);
  await assert.rejects(f.call("new", {}, null), /调用者/);
  await assert.rejects(f.call("recent", { limit: 51 }), /分页/);
  await assert.rejects(f.call("read", { sessionId: "\n" }), /标识/);
  await assert.rejects(f.call("run", { task: "a", sessionId: "fake" }), /参数/);
  const signal = AbortSignal.abort(new Error("已取消"));
  await assert.rejects(f.call("run", { task: "a" }, "peer", "provider", signal), /已取消/);
  const result = await f.call("read", { sessionId: "old" });
  assert.equal(result.scope, "current");
  assert.equal(result.turns[0].text, "历史回复");
  assert.equal(f.sent.length, 0);
});

test("通用任务能力保留 unsupported 原因、正文上限和新任务句柄落地", async () => {
  const f = fixture();
  f.adapter.recent = async () => ({ supported: false, reason: "当前传输不支持历史" });
  await assert.rejects(f.call("recent"), /当前传输不支持历史/);
  f.adapter.read = async () => ({ supported: true, session: { id: "old", title: "任务" }, turns: [{ role: "assistant", text: "文".repeat(60001) }], complete: true, missingReasons: [], readAt: "现在" });
  await assert.rejects(f.call("read", { sessionId: "old" }), /60,000/);
  f.adapter.run = async (_request, id) => ({ text: "回复", sessionId: id === "new-1" ? "native-1" : id! });
  await f.call("new");
  assert.equal((await f.call("run", { task: "首次" })).sessionId, "native-1");
  assert.equal((await f.call("run", { task: "续聊" })).sessionId, "native-1");
});

test("通用任务能力拒绝切换身份不匹配，并保留原选择", async () => {
  const f = fixture();
  await f.call("switch", { sessionId: "old" });
  f.adapter.select = async () => ({ sessionId: "another-task", title: "其它任务" });
  await assert.rejects(f.call("switch", { sessionId: "requested-task" }), /身份不一致/);
  assert.equal((await f.call("run", { task: "继续原任务" })).sessionId, "old");
});

test("通用任务能力拒绝返回其它任务的正文", async () => {
  const f = fixture();
  f.adapter.read = async () => ({ supported: true, session: { id: "another-task", title: "其它任务" }, turns: [{ role: "assistant", text: "其它任务正文" }], complete: true, missingReasons: [], readAt: "现在" });
  await assert.rejects(f.call("read", { sessionId: "old" }), /正文身份与请求不一致/);
});

test("重载时在途选择不能重新写回，排队旧操作不能在新实例执行", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.adapter.select = async () => { await gate; return { sessionId: "old", title: "旧任务" }; };
  const selecting = f.call("switch", { sessionId: "old" });
  f.tasks.reset();
  release();
  await assert.rejects(selecting, /重载/);
  assert.equal((await f.call("run", { task: "新实例" })).sessionId, "new-1");
  let started = false;
  f.adapter.execute = async (_context, _action, work) => { await Promise.resolve(); return work(); };
  f.adapter.select = async () => { started = true; return { sessionId: "old", title: "旧任务" }; };
  const queued = f.call("switch", { sessionId: "old" });
  f.tasks.reset();
  await assert.rejects(queued, /重载/);
  assert.equal(started, false);
});


test("通用任务包装保留宿主执行对象供原生会话绑定核验", async () => {
  const f = fixture();
  const aunExecution = Object.freeze({ providerAid: "desktop.agentid.cn", callerAid: "peer.agentid.cn", requestId: "adapter-call" });
  let forwarded: any;
  let invocation: any;
  f.adapter.run = async (request, _id, context) => { forwarded = request; invocation = context; return { text: "完成", sessionId: "native-session" }; };
  const ability = f.tasks.abilities.find(item => item.definition.path === "agent/task/run")!;
  await ability.handler({ task: "调用" }, { ...aunExecution, aunExecution, path: ability.definition.path, signal: new AbortController().signal } as any);
  assert.equal(forwarded.aunExecution, aunExecution);
  assert.equal(invocation.aunExecution, aunExecution);
});

import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRequest, AunExecutionContext } from "../src-ts/agent";
import type { PluginAbilityInvocation } from "../src-ts/plugin";
import { WorkbuddySubmissionNotStartedError, type WorkbuddyClient } from "../src-ts/plugins/workbuddy/cdp-client";
import type { WorkbuddyCollaborationCallbacks } from "../src-ts/plugins/workbuddy/collaboration-tools";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";

async function fixture() {
  let nativeId: string | undefined = "old-session";
  let callbacks: WorkbuddyCollaborationCallbacks | undefined;
  const events: Array<{ name: string; id?: string; execution?: AunExecutionContext; input?: unknown }> = [];
  const client: WorkbuddyClient = {
    connect: async () => undefined, close: () => { events.push({ name: "close" }); }, connected: () => true, direct: async () => "旧入口",
    conversationId: async () => nativeId, createTask: async () => { nativeId = undefined; events.push({ name: "create" }); },
    createCollaborationTask: async () => { nativeId = "native-created"; events.push({ name: "native-create" }); return nativeId; },
    setCollaborationTools: async value => { callbacks = value; events.push({ name: value ? "start" : "stop" }); },
    complete: async (request: AgentRequest) => {
      events.push({ name: "send", id: nativeId, execution: request.aunExecution });
      if (!nativeId) nativeId = "legacy-created";
      await callbacks?.onSession({ nativeSessionId: nativeId, sourceInstanceId: "renderer-a" });
      return { text: "结果" };
    },
  };
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config: { transport: "cdp", dailyPoints: false }, logger: { info() {}, warn() {}, error() {} }, desktopCollaboration: {
    bind: async (id, execution) => { events.push({ name: "bind", id, execution }); },
    execute: async (evidence, input) => { events.push({ name: "execute", id: evidence.nativeSessionId, input }); return { ok: true }; },
    invalidate: id => { events.push({ name: "invalidate", id }); },
  } });
  return { plugin, client, events, callbacks: () => callbacks };
}

test("WorkBuddy 将原生回调接到宿主专用端口，停用先注销再关闭", async () => {
  const f = await fixture();
  assert.ok(f.callbacks());
  await f.callbacks()!.onSession({ nativeSessionId: "local-ui", sourceInstanceId: "renderer-a" });
  await f.callbacks()!.onTool({ nativeSessionId: "local-ui", sourceInstanceId: "renderer-a", toolCallId: "tool-a" }, { action: "self" }, new AbortController().signal);
  assert.deepEqual(f.events.filter(item => item.name === "bind"), [{ name: "bind", id: "local-ui", execution: undefined }]);
  assert.deepEqual(f.events.find(item => item.name === "execute")!.input, { action: "self" });
  await f.plugin.deactivate("reload");
  assert.ok(f.events.findIndex(item => item.name === "stop") < f.events.findIndex(item => item.name === "close"));
});

test("WorkBuddy 新协作任务先取得真实会话，再绑定原始入站上下文并发送", async () => {
  const f = await fixture();
  const execution = { providerAid: "workbuddy.agentid.cn", callerAid: "caller.agentid.cn", requestId: "request-a", chain: { version: 1, rootRequestId: "root-a", parentRequestId: "parent-a", ancestors: ["caller.agentid.cn"], deadlineAt: Date.now() + 60000, maxDepth: 3 } } as AunExecutionContext;
  await f.plugin.handle({ task: "处理协作任务", sessionId: "logical-session", aunExecution: execution });
  const binding = f.events.find(item => item.name === "bind" && item.execution);
  assert.equal(binding?.id, "native-created");
  assert.equal(binding?.execution, execution);
  assert.ok(f.events.indexOf(binding!) < f.events.findIndex(item => item.name === "send"));
  assert.equal(f.events.some(item => item.name === "create"), false);
  await f.plugin.deactivate("reload");
});

test("WorkBuddy 原生话题先 new 后 run 时，新建阶段没有入站执行上下文也取得真实会话", async () => {
  const f = await fixture();
  f.client.listConversations = async () => [];
  f.client.activateConversation = async () => { throw new Error("不应切换其他任务"); };
  f.client.historyAvailability = async () => ({ conversationId: await f.client.conversationId!(), waiting: false });
  f.client.blankTaskToken = async () => "blank-token";
  const context: PluginAbilityInvocation = { providerAid: "workbuddy.agentid.cn", callerAid: "bridge.agentid.cn", path: "agent/task/new", signal: new AbortController().signal };
  const execution = { providerAid: context.providerAid, callerAid: context.callerAid!, requestId: "request-first-run" } as AunExecutionContext;
  try {
    const created = await f.plugin.abilities.find(item => item.definition.path === context.path)!.handler({}, context) as { sessionId: string };
    assert.equal(f.events.some(item => item.name === "send"), false, "新建任务不能发送正文");
    assert.equal(f.events.some(item => item.name === "bind"), false, "新建阶段不提前授予入站执行上下文");
    const result = await f.plugin.abilities.find(item => item.definition.path === "agent/task/run")!.handler({ task: "首轮消息" }, { ...context, path: "agent/task/run", aunExecution: execution }) as { sessionId: string; text: string };
    assert.equal(created.sessionId, "native-created");
    assert.equal(result.sessionId, created.sessionId);
    assert.equal(result.text, "结果");
    assert.equal(f.events.filter(item => item.name === "native-create").length, 1);
    assert.equal(f.events.some(item => item.name === "create"), false, "原生协作可用时不留下空白临时任务");
    const bound = f.events.findIndex(item => item.name === "bind" && item.execution === execution);
    const sent = f.events.filter(item => item.name === "send");
    assert.ok(bound >= 0 && bound < f.events.indexOf(sent[0]), "首轮发送前绑定本轮真实入站上下文");
    assert.equal(sent.length, 1, "首轮仅发送一次");
    assert.equal(sent[0].id, created.sessionId);
    assert.equal(sent[0].execution, execution);
  } finally { await f.plugin.deactivate("reload"); }
});

test("WorkBuddy 入站请求在发送前断线，重连后投递原会话且不撤下协作桥", async () => {
  const f = await fixture();
  let connected = true;
  let attempts = 0;
  const execution = { providerAid: "workbuddy.agentid.cn", callerAid: "caller.agentid.cn", requestId: "queued-a" } as AunExecutionContext;
  f.client.connected = f.client.collaborationAvailable = () => connected;
  f.client.connect = async () => { connected = true; f.events.push({ name: "reconnect" }); };
  f.client.close = () => { connected = false; };
  f.client.activateConversation = async () => assert.fail("恢复后仍在原会话，无需切换");
  const send = f.client.complete!;
  f.client.complete = async (request, expert, newTask, nativeId) => {
    assert.equal(request.aunExecution, execution);
    assert.equal(nativeId, "native-created");
    if (++attempts === 1) throw new WorkbuddySubmissionNotStartedError("填入正文", new Error("CDP 中断"));
    return send(request, expert, newTask, nativeId);
  };
  try {
    assert.equal((await f.plugin.handle({ task: "队列中的消息", sessionId: "logical-a", aunExecution: execution })).text, "结果");
    assert.equal(attempts, 2);
    assert.deepEqual(f.events.map(event => event.name).filter(name => ["native-create", "reconnect", "send", "stop"].includes(name)), ["native-create", "reconnect", "send"]);
  } finally { await f.plugin.deactivate("reload"); }
});

test("WorkBuddy 原生桥不可用时旧无链任务保留入口且撤下工具，带链任务拒绝发送", async () => {
  const f = await fixture();
  f.client.collaborationAvailable = () => false;
  const execution = { providerAid: "workbuddy.agentid.cn", callerAid: "caller.agentid.cn", requestId: "old-a" } as AunExecutionContext;
  await f.plugin.handle({ task: "旧任务", sessionId: "old-logical", aunExecution: execution });
  assert.equal(f.events.some(item => item.name === "create"), true);
  assert.equal(f.events.some(item => item.name === "native-create"), false);
  assert.equal(f.events.some(item => item.name === "bind"), false);
  assert.ok(f.events.findIndex(item => item.name === "stop") < f.events.findIndex(item => item.name === "send"));
  const count = f.events.filter(item => item.name === "send").length;
  const chain = { version: 1, rootRequestId: "root-a", parentRequestId: "parent-a", ancestors: ["caller.agentid.cn"], deadlineAt: Date.now() + 60000, maxDepth: 3 } as const;
  await assert.rejects(f.plugin.handle({ task: "新协作", sessionId: "chain-logical", aunExecution: { ...execution, chain } as unknown as AunExecutionContext }), /不支持.*协作/);
  assert.equal(f.events.filter(item => item.name === "send").length, count);
  await f.plugin.deactivate("reload");
});

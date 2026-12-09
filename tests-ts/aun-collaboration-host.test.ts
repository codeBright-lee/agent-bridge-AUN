import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getEventListeners } from "node:events";
import { createContext, runInContext } from "node:vm";
import { PluginManager } from "../src-ts/plugin-manager";
import { deriveCollaborationChain } from "../src-ts/plugins/aun/collaboration-context";
import type { PluginContext } from "../src-ts/plugin";
import { AunPlugin } from "../src-ts/plugins/aun";
import { AunPeerMessagingStore } from "../src-ts/plugins/aun/peer-messaging";
import { CollaborationContextStore } from "../src-ts/plugins/aun/collaboration-context";
import { createTaskAbility } from "../src-ts/plugins/agent-task-ability";
import { WorkbuddyCollaborationTools, type WorkbuddyCollaborationCallbacks } from "../src-ts/plugins/workbuddy/collaboration-tools";

const selfAid = "desktop.agentid.cn", managerAid = "manager.agentid.cn", callerAid = "caller.agentid.cn";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mab-collaboration-host-")), key = `host-${randomUUID()}`;
  const state: any = { contexts: {}, bindings: [{ pluginId: "workbuddy", selfAid, managerAid, bindingVersion: "one" }], snapshots: [] };
  (globalThis as any)[key] = state;
  for (const id of ["aun", "workbuddy", "qwenwork", "personal-assistant"]) {
    const dir = join(root, "plugins", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type: id === "aun" ? "channel" : "agent", version: "1.0.0", apiVersion: "1", entry: "index.js", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
    await writeFile(join(dir, "index.js"), `const state=globalThis[${JSON.stringify(key)}]; module.exports={activate:async context=>{state.contexts[${JSON.stringify(id)}]=context},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'}),${id === "aun" ? `aunCollaboration:{bindings:async id=>state.bindings.filter(binding=>binding.pluginId===id),execute:async(snapshot,input,readContext,signal)=>{state.snapshots.push(snapshot);if(state.execute)return state.execute(snapshot,input,readContext,signal);return readContext()}}` : ""}};`);
  }
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  await manager.discover();
  for (const id of ["aun", "workbuddy", "qwenwork", "personal-assistant"]) await manager.start(id);
  return { manager, state, root, context: (id = "workbuddy") => state.contexts[id] as PluginContext,
    async close() { for (const id of ["personal-assistant", "qwenwork", "workbuddy", "aun"]) await manager.stop(id); await manager.logs.flush(); delete (globalThis as any)[key]; await rm(root, { recursive: true, force: true }); } };
}
const evidence = { nativeSessionId: "native-one", toolCallId: "tool-one" };

async function workbuddyBridge(callbacks: WorkbuddyCollaborationCallbacks) {
  const calls: Array<{ command: string; args: any[] }> = [], pending = new Set<Promise<void>>();
  let beforeSend!: (input: { conversationId: string }) => Promise<unknown>;
  let adapter!: WorkbuddyCollaborationTools, serial = 0;
  const runtimes = new Map<string, any>();
  const sandbox: any = { setTimeout, clearTimeout, crypto: { randomUUID: () => `native-${++serial}` } };
  sandbox.window = sandbox;
  sandbox.wb = { conversations: { get: async (id: string) => {
    if (!runtimes.has(id)) {
      const tools = new Map<string, Map<string, any>>();
      runtimes.set(id, { info: { id, transport: "local" }, async registerClientTools(providerId: string, definitions: any[]) {
        const wireId = `renderer-existing:${providerId}`;
        await sandbox.__wbInvoke("wb:conversations:registerClientTools", undefined, id, wireId, definitions.map(({ execute, ...definition }) => definition));
        tools.set(wireId, new Map(definitions.map((tool: any) => [tool.id, tool])));
      }, async unregisterClientTools(providerId: string) {
        const wireId = `renderer-existing:${providerId}`;
        await sandbox.__wbInvoke("wb:conversations:unregisterClientTools", undefined, id, wireId);
        tools.delete(wireId);
      }, tools });
    }
    return runtimes.get(id);
  }, extensions: { sendPolicies: { register(policy: any) { beforeSend = policy.beforeSend; return () => undefined; } } } } };
  sandbox.__wbInvoke = async (command: string, _metadata: unknown, ...args: any[]) => {
    calls.push({ command, args });
    if (command === "wb:conversations:get") return { info: { id: args[0], transport: "local" }, sourceInstanceId: "instance-one" };
  };
  const context = createContext(sandbox);
  adapter = new WorkbuddyCollaborationTools(async (method, params: any = {}) => {
    if (method === "Runtime.enable") await adapter.event("Runtime.executionContextCreated", { context: { id: 17, auxData: { isDefault: true, frameId: "main" } } });
    if (method === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "main" } } } };
    if (method === "Runtime.addBinding") sandbox[params.name] = (payload: string) => {
      const work = adapter.event("Runtime.bindingCalled", { name: params.name, executionContextId: 17, payload });
      pending.add(work); void work.finally(() => pending.delete(work));
    };
    if (method === "Runtime.evaluate") return { result: { result: { value: await runInContext(params.expression, context) } } };
    return { result: {} };
  }, callbacks);
  await adapter.start();
  return { adapter, calls, beforeSend: (id: string) => beforeSend({ conversationId: id }),
    event: (payload: any) => {
      const runtime = runtimes.get(payload.conversationId), tool = runtime?.tools.get(payload.providerId)?.get(payload.toolId);
      if (!tool) return;
      const work = Promise.resolve(tool.execute(payload.input, { conversationId: payload.conversationId,
        toolCallId: payload.toolCallId ?? payload.context?.toolCallId, timeout: payload.timeout ?? payload.context?.timeout }))
        .then((result: unknown) => { calls.push({ command: "wb:clientTools:complete", args: [{ requestId: payload.requestId, result }] }); });
      pending.add(work); void work.finally(() => pending.delete(work));
    },
    flush: async () => { for (let index = 0; index < 10; index++) { await Promise.resolve(); await Promise.all([...pending]); } },
  };
}

test("宿主仅向两个桌面注入协作端口，未绑定和身份歧义均不派发", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration;
    assert.ok(port);
    assert.ok(f.context("qwenwork").desktopCollaboration);
    assert.equal(f.context("aun").desktopCollaboration, undefined);
    assert.equal(f.context("personal-assistant").desktopCollaboration, undefined);
    await assert.rejects(port.execute(evidence, { action: "self" }));
    f.state.bindings.push({ ...f.state.bindings[0], selfAid: "second.agentid.cn" });
    await assert.rejects(port.bind(evidence.nativeSessionId), /多个|歧义/);
    assert.equal(f.state.snapshots.length, 0);
    f.state.bindings.pop();
    await port.bind(evidence.nativeSessionId);
    const result: any = await port.execute(evidence, { action: "self" });
    assert.equal(result.selfAid, selfAid);
    assert.equal(result.managerAid, managerAid);
  } finally { await f.close(); }
});

test("AUN缺席或停用明确标记协作未配置，旧桌面聊天仍可调用", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    await f.manager.stop("aun");
    await assert.rejects(port.bind(evidence.nativeSessionId), { code: "COLLABORATION_NOT_CONFIGURED" });
    assert.equal((await f.manager.handle("workbuddy", { task: "普通本地聊天", sessionId: "local-chat" })).text, "完成");
    const plugins = (f.manager as any).plugins as Map<string, unknown>, loaded = plugins.get("aun");
    plugins.delete("aun");
    try { await assert.rejects(port.bind(evidence.nativeSessionId), { code: "COLLABORATION_NOT_CONFIGURED" }); }
    finally { plugins.set("aun", loaded); }
  } finally { await f.close(); }
});

test("入站执行只接受宿主引用，固定Provider身份和父链且普通绑定不能清除父链", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    const chain = deriveCollaborationChain({ selfAid: callerAid, targetAid: selfAid, requestId: "incoming" });
    const input = { providerAid: selfAid, callerAid, requestId: "incoming", chain };
    await assert.rejects(port.bind(evidence.nativeSessionId, input as any), /上下文/);
    const execution = f.context("aun").issueAunExecutionContext!("workbuddy", input);
    await port.bind(evidence.nativeSessionId, execution);
    await port.bind(evidence.nativeSessionId);
    const result: any = await port.execute(evidence, { action: "self" });
    assert.equal(result.selfAid, selfAid);
    assert.deepEqual(result.parent, { requestId: "incoming", chain });
    (f.manager as any).issuedAunExecutions.get(execution).active = false;
    await assert.rejects(port.execute(evidence, { action: "discover" }), /结束|查询/);
    const restored: any = await port.execute(evidence, { action: "result", requestId: "old-request" });
    assert.equal(restored.scopeId, result.scopeId);
    const second = f.context("aun").issueAunExecutionContext!("workbuddy", { ...input, requestId: "incoming-two" });
    await port.bind(evidence.nativeSessionId, second);
    const other: any = await port.execute(evidence, { action: "self" });
    assert.notEqual(other.scopeId, result.scopeId);
  } finally { await f.close(); }
});

test("协作调用前后实时检查绑定、管理员和AUN实例，旧工具不可续接", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    await port.bind(evidence.nativeSessionId);
    f.state.execute = async (_snapshot: unknown, _input: unknown, readContext: () => unknown) => {
      f.state.bindings[0].bindingVersion = "two";
      return readContext();
    };
    const response: any = await port.execute(evidence, { action: "self" });
    assert.equal(response.ok, false);
    assert.equal(response.data.code, "COLLABORATION_CONTEXT_EXPIRED");
    f.state.execute = undefined;
    await assert.rejects(port.execute(evidence, { action: "self" }));
    port.invalidate(evidence.nativeSessionId);
    await assert.rejects(port.bind(evidence.nativeSessionId), /变化/);
    const next = { ...evidence, nativeSessionId: "native-two" };
    await port.bind(next.nativeSessionId);
    f.state.bindings[0].managerAid = "other-manager.agentid.cn";
    await assert.rejects(port.execute(next, { action: "self" }));
    const third = { ...evidence, nativeSessionId: "native-three" };
    await port.bind(third.nativeSessionId);
    await f.manager.stop("aun"); await f.manager.start("aun");
    await assert.rejects(port.execute(third, { action: "self" }));
  } finally { await f.close(); }
});

test("撤销会话立即取消在途工具，停止桌面后旧端口失效", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    await port.bind(evidence.nativeSessionId);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.state.execute = async (_snapshot: unknown, _input: unknown, _readContext: unknown, signal: AbortSignal) => {
      entered();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const pending = port.execute(evidence, { action: "catalog" });
    await started;
    port.invalidate(evidence.nativeSessionId);
    await assert.rejects(pending);
    f.state.execute = undefined;
    await f.manager.stop("workbuddy");
    await assert.rejects(port.bind(evidence.nativeSessionId));
  } finally { await f.close(); }
});

test("桌面重新加载从可信快照恢复原父scope，只允许查询原账本", async () => {
  const f = await fixture();
  try {
    const chain = deriveCollaborationChain({ selfAid: callerAid, targetAid: selfAid, requestId: "persisted-incoming" });
    const execution = f.context("aun").issueAunExecutionContext!("workbuddy", { providerAid: selfAid, callerAid, requestId: "persisted-incoming", chain });
    await f.context().desktopCollaboration!.bind(evidence.nativeSessionId, execution);
    const before: any = await f.context().desktopCollaboration!.execute(evidence, { action: "self" });
    await f.manager.stop("workbuddy"); await f.manager.start("workbuddy");
    const port = f.context().desktopCollaboration!;
    await port.bind(evidence.nativeSessionId);
    await assert.rejects(port.execute(evidence, { action: "call" }), /结束|查询/);
    const after: any = await port.execute(evidence, { action: "result", requestId: "original-call" });
    assert.equal(after.scopeId, before.scopeId);
    assert.deepEqual(after.parent, before.parent);
  } finally { await f.close(); }
});

test("同原生会话的普通入站任务按请求隔离，重载后仅恢复查询", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    const issue = (requestId: string) => f.context("aun").issueAunExecutionContext!("workbuddy", { providerAid: selfAid, callerAid, requestId });
    await port.bind(evidence.nativeSessionId, issue("plain-one"));
    const first: any = await port.execute(evidence, { action: "self" });
    await port.bind(evidence.nativeSessionId, issue("plain-two"));
    const second: any = await port.execute(evidence, { action: "self" });
    assert.notEqual(first.scopeId, second.scopeId);
    assert.equal(second.parent, undefined);
    await f.manager.stop("workbuddy"); await f.manager.start("workbuddy");
    const restored = f.context().desktopCollaboration!;
    await restored.bind(evidence.nativeSessionId);
    await assert.rejects(restored.execute(evidence, { action: "discover" }), /结束|查询/);
    assert.equal((await restored.execute(evidence, { action: "result", requestId: "old-call" }) as any).scopeId, second.scopeId);
  } finally { await f.close(); }
});

test("同绑定连接重建使旧工具失效，重新核验仍恢复同一请求范围", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    f.state.bindings[0].runtimeVersion = "connection-one";
    await port.bind(evidence.nativeSessionId);
    const first: any = await port.execute(evidence, { action: "self" });
    f.state.bindings[0].runtimeVersion = "connection-two";
    await assert.rejects(port.execute(evidence, { action: "self" }));
    await port.bind(evidence.nativeSessionId);
    assert.equal((await port.execute(evidence, { action: "self" }) as any).scopeId, first.scopeId);
  } finally { await f.close(); }
});

test("CDP断连撤销运行句柄后仍保留原父链，恢复不得变成新根任务", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    const chain = deriveCollaborationChain({ selfAid: callerAid, targetAid: selfAid, requestId: "disconnected-parent" });
    const execution = f.context("aun").issueAunExecutionContext!("workbuddy", { providerAid: selfAid, callerAid, requestId: "disconnected-parent", chain });
    await port.bind(evidence.nativeSessionId, execution);
    const before: any = await port.execute(evidence, { action: "self" });
    port.invalidate();
    await assert.rejects(port.execute(evidence, { action: "self" }));
    await port.bind(evidence.nativeSessionId);
    await assert.rejects(port.execute(evidence, { action: "call" }), /查询/);
    const result: any = await port.execute(evidence, { action: "result", requestId: "old-call" });
    assert.equal(result.scopeId, before.scopeId);
    assert.deepEqual(result.parent, before.parent);
  } finally { await f.close(); }
});

test("协作账本损坏仅关闭协作端口，旧桌面任务仍可运行", async () => {
  const f = await fixture();
  try {
    await f.manager.stop("workbuddy");
    await writeFile(join(f.root, "state", "workbuddy", "desktop-collaboration.json"), "受控损坏账本");
    await f.manager.start("workbuddy");
    assert.equal(f.manager.get("workbuddy")?.record.status, "ready");
    await assert.rejects(f.context().desktopCollaboration!.bind(evidence.nativeSessionId), /账本不可用/);
    assert.equal((await f.manager.handle("workbuddy", { task: "既有任务", sessionId: "old-session" })).text, "完成");
  } finally { await f.close(); }
});

test("同桌面另一AID的协作业务忙碌拒绝，只读工具查询不占用桌面", async () => {
  const f = await fixture();
  let release!: () => void;
  try {
    const secondAid = "second.agentid.cn", aun = f.context("aun");
    const originalConfig = f.manager.config.bind(f.manager);
    f.manager.config = async id => id === "aun" ? { bindings: { [selfAid]: "workbuddy", [secondAid]: "workbuddy" } } : originalConfig(id);
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    (f.manager.get("workbuddy")!.instance as any).abilities = [createTaskAbility(async () => { entered(); await gate; return { text: "完成" }; })];
    const issue = (providerAid: string, requestId: string) => aun.issueAunExecutionContext!("workbuddy", { providerAid, callerAid, requestId,
      chain: deriveCollaborationChain({ selfAid: callerAid, targetAid: providerAid, requestId }) });
    const first = issue(selfAid, "busy-first");
    const running = aun.callPluginAbility!("workbuddy", "agent/task/run", { task: "受控等待" }, { providerAid: selfAid, callerAid, aunExecution: first });
    await started;
    await f.context().desktopCollaboration!.bind(evidence.nativeSessionId, first);
    assert.equal((await f.context().desktopCollaboration!.execute(evidence, { action: "self" }) as any).selfAid, selfAid);
    const second = issue(secondAid, "busy-second");
    await assert.rejects(aun.callPluginAbility!("workbuddy", "agent/task/run", { task: "另一个身份" }, { providerAid: secondAid, callerAid, aunExecution: second }), { code: "desktop_busy" });
    release(); await running;
    const third = issue(secondAid, "busy-third");
    assert.deepEqual(await aun.callPluginAbility!("workbuddy", "agent/task/run", { task: "等待完成后" }, { providerAid: secondAid, callerAid, aunExecution: third }), { text: "完成" });
  } finally { release?.(); await f.close(); }
});

test("本地原生会话等待出站call期间占用桌面，另一AID入站忙碌拒绝且结束后释放", async () => {
  const f = await fixture();
  let release!: () => void;
  try {
    const secondAid = "second.agentid.cn", aun = f.context("aun"), port = f.context().desktopCollaboration!;
    const originalConfig = f.manager.config.bind(f.manager);
    f.manager.config = async id => id === "aun" ? { bindings: { [selfAid]: "workbuddy", [secondAid]: "workbuddy" } } : originalConfig(id);
    (f.manager.get("workbuddy")!.instance as any).abilities = [createTaskAbility(async () => ({ text: "完成" }))];
    await port.bind(evidence.nativeSessionId);
    assert.equal((await port.execute(evidence, { action: "self" }) as any).selfAid, selfAid);
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.state.execute = async (snapshot: unknown, input: any) => { if (input.action === "call") { entered(); await gate; } return snapshot; };
    const outbound = port.execute(evidence, { action: "call" });
    await started;
    const invoke = (requestId: string) => {
      const execution = aun.issueAunExecutionContext!("workbuddy", { providerAid: secondAid, callerAid, requestId,
        chain: deriveCollaborationChain({ selfAid: callerAid, targetAid: secondAid, requestId }) });
      return aun.callPluginAbility!("workbuddy", "agent/task/run", { task: "另一个身份" }, { providerAid: secondAid, callerAid, aunExecution: execution });
    };
    await assert.rejects(invoke("local-wait-busy"), { code: "desktop_busy" });
    release(); await outbound;
    assert.deepEqual(await invoke("local-wait-released"), { text: "完成" });
  } finally { release?.(); await f.close(); }
});

test("真实宿主与WorkBuddy桥取消后保留原请求且等待实际结束才释放桌面", async t => {
  for (const cause of ["原生超时", "父链期限"] as const) await t.test(cause, async t => {
    const f = await fixture();
    let release!: () => void, bridge: Awaited<ReturnType<typeof workbuddyBridge>> | undefined;
    try {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const secondAid = "second.agentid.cn", aun = f.context("aun"), port = f.context().desktopCollaboration!;
      const originalConfig = f.manager.config.bind(f.manager);
      f.manager.config = async id => id === "aun" ? { bindings: { [selfAid]: "workbuddy", [secondAid]: "workbuddy" } } : originalConfig(id);
      (f.manager.get("workbuddy")!.instance as any).abilities = [createTaskAbility(async () => ({ text: "完成" }))];
      const chain = deriveCollaborationChain({ selfAid: callerAid, targetAid: selfAid, requestId: "deadline-parent" });
      chain.deadlineAt = Date.now() + 2_000;
      const execution = cause === "父链期限" ? aun.issueAunExecutionContext!("workbuddy", { providerAid: selfAid, callerAid, requestId: "deadline-parent", chain }) : undefined;
      bridge = await workbuddyBridge({ onSession: current => port.bind(current.nativeSessionId, execution), onTool: (current, input, signal) => port.execute(current, input, signal), onInvalidate: id => port.invalidate(id) });
      await bridge.beforeSend(evidence.nativeSessionId);
      let entered!: () => void, cancelled!: () => void, signal!: AbortSignal, executions = 0;
      const started = new Promise<void>(resolve => { entered = resolve; }), aborted = new Promise<void>(resolve => { cancelled = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; }), requestId = "business-deadline-original", sent = cause === "原生超时" ? true : null;
      f.state.execute = async (_snapshot: unknown, _input: unknown, _readContext: unknown, current: AbortSignal) => {
        executions++; signal = current; current.addEventListener("abort", () => cancelled(), { once: true }); entered();
        await gate;
        return { ok: false, message: "业务可能已执行，请查询原请求", data: { request_id: requestId, sent, may_have_executed: true, result: { secret: "旧业务结果" }, next_action: { action: "result", requestId, resend_allowed: false } }, attachments: [{ data: new Uint8Array([1]) }] };
      };
      const providerId = bridge.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
      bridge.event({ requestId: "native-call", conversationId: evidence.nativeSessionId, providerId, toolId: "aun_call", input: { providerAid: "remote.agentid.cn", abilityPath: "agent/task/run", discoveryId: "discovery-one", params: { task: "受控调用" } }, context: { conversationId: evidence.nativeSessionId, toolCallId: evidence.toolCallId, timeout: cause === "原生超时" ? 5_000 : 30_000 } });
      await started;
      t.mock.timers.tick(4_000);
      await aborted;
      assert.equal(signal.aborted, true);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(bridge.calls.filter(call => call.command === "wb:clientTools:complete").length, 0);
      assert.equal(f.manager.get("aun")!.tasks!.size, 1);
      const invoke = (requestId: string) => {
        const incoming = aun.issueAunExecutionContext!("workbuddy", { providerAid: secondAid, callerAid, requestId,
          chain: deriveCollaborationChain({ selfAid: callerAid, targetAid: secondAid, requestId }) });
        return aun.callPluginAbility!("workbuddy", "agent/task/run", { task: "另一个身份" }, { providerAid: secondAid, callerAid, aunExecution: incoming });
      };
      await assert.rejects(invoke("cancel-still-busy"), { code: "desktop_busy" });
      release(); await bridge.flush();
      const completed = bridge.calls.find(call => call.command === "wb:clientTools:complete")!.args[0];
      assert.equal(completed.requestId, "native-call");
      assert.equal(completed.result.status, "success");
      const output = completed.result.output;
      assert.equal(output.ok, false);
      assert.equal(output.data.request_id, requestId);
      assert.equal(output.data.sent, sent);
      assert.equal(output.data.may_have_executed, true);
      assert.deepEqual({ ...output.data.next_action }, { action: "result", requestId, resend_allowed: false });
      assert.equal(output.data.result, undefined);
      assert.equal(output.attachments, undefined);
      assert.equal(executions, 1);
      assert.equal(f.manager.get("aun")!.tasks!.size, 0);
      assert.deepEqual(await invoke("cancel-now-released"), { text: "完成" });
    } finally { release?.(); await bridge?.adapter.stop(); await f.close(); }
  });
});

test("宿主撤销会话或AUN生命周期后仍收束原号且隐藏失效数据", async t => {
  for (const cause of ["会话撤销", "AUN取消"] as const) await t.test(cause, async () => {
    const f = await fixture();
    let release!: () => void;
    try {
      const port = f.context().desktopCollaboration!;
      await port.bind(evidence.nativeSessionId);
      let entered!: () => void, signal!: AbortSignal;
      const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
      f.state.execute = async (_snapshot: unknown, _input: unknown, _readContext: unknown, current: AbortSignal) => {
        signal = current; entered(); await gate;
        return { ok: true, message: "不应交付", data: { request_id: "cancelled-original", sent: true, result: "失效业务正文" }, attachments: [{ data: new Uint8Array([1]) }] };
      };
      const pending = port.execute(evidence, { action: "call" });
      await started;
      if (cause === "会话撤销") port.invalidate(evidence.nativeSessionId);
      else f.manager.get("aun")!.cancellation!.abort(new Error("AUN 生命周期已取消"));
      assert.equal(signal.aborted, true);
      assert.equal(f.manager.get("aun")!.tasks!.size, 1);
      release();
      const response: any = await pending;
      assert.equal(response.ok, false);
      assert.equal(response.data.request_id, "cancelled-original");
      assert.equal(response.data.sent, true);
      assert.equal(response.data.result, undefined);
      assert.equal(response.attachments, undefined);
      assert.equal(f.manager.get("aun")!.tasks!.size, 0);
    } finally { release?.(); await f.close(); }
  });
});

test("普通聊天取消仍立即结束宿主等待", async () => {
  const f = await fixture();
  let release!: () => void;
  try {
    let entered!: () => void, signal!: AbortSignal;
    const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    f.manager.get("workbuddy")!.instance!.handle = async request => { signal = request.signal!; entered(); await gate; return { text: "迟到结果" }; };
    const upstream = new AbortController(), pending = f.manager.handle("workbuddy", { task: "普通聊天", signal: upstream.signal });
    await started;
    upstream.abort(new Error("普通任务已取消"));
    await assert.rejects(pending, /普通任务已取消/);
    assert.equal(signal.aborted, true);
    assert.equal(f.manager.get("workbuddy")!.tasks!.size, 0);
  } finally { release?.(); await f.close(); }
});

async function aunFixture() {
  const root = await mkdtemp(join(tmpdir(), "mab-collaboration-port-"));
  const plugin = new AunPlugin(), state = plugin as any, sends: any[] = [];
  const messages = await AunPeerMessagingStore.open(join(root, "messages.json"));
  let hook: (() => void) | undefined;
  const client = { call: async (method: string, params: any) => {
    assert.equal(method, "message.send"); assert.equal(params.encrypt, true);
    sends.push(params); hook?.();
    await messages.accept(selfAid, { from: managerAid, to: selfAid, encrypted: true, payload: { type: "text", request_id: params.payload.request_id, thread_id: params.payload.thread_id,
      text: JSON.stringify({ bridgeAid: managerAid, agents: [{ id: "qwenwork", aids: ["qwen.agentid.cn"], callable: true }] }) } });
    return { status: "delivered" };
  } };
  state.acceptingMessages = true; state.context = { dataDir: root, logger: { warn() {} } }; state.store = {};
  state.peerMessages = messages; state.clients.set(selfAid, { client }); state.clients.set(managerAid, { client: {} });
  state.bindings = { [selfAid]: "workbuddy", [managerAid]: "manager" };
  state.bindingTimes = { [selfAid]: "one", [managerAid]: "one" };
  const owners: any = { [selfAid]: "desktop-owner.agentid.cn", [managerAid]: "manager-owner.agentid.cn" };
  state.threadOwner = async (aid: string) => owners[aid] ?? "";
  const binding = (await plugin.aunCollaboration.bindings("workbuddy"))[0], instance = {};
  const contexts = new CollaborationContextStore(() => [{ ...binding, instance }]);
  const handle = contexts.issue(instance, { pluginId: "workbuddy", ...evidence });
  return { plugin, state, sends, binding, owners, readContext: () => contexts.read(handle), setHook(value: () => void) { hook = value; },
    async close() { await rm(root, { recursive: true, force: true }); } };
}

test("AUN协作端口允许不同Owner沿原目录授权查询，保留PA消息限制", async () => {
  const f = await aunFixture();
  try {
    assert.equal(f.binding.managerAid, managerAid);
    const response: any = await f.plugin.aunCollaboration.execute(f.readContext(), { action: "catalog" }, f.readContext);
    assert.equal(response.ok, true);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0].to, managerAid);
    assert.equal(f.sends[0].payload.text, "/ablist --json");
    await assert.rejects(f.plugin.aunPeerMessaging.send({ selfAid, peerAid: managerAid, payload: { type: "text", text: "只读目录" } }), /个人助理/);
  } finally { await f.close(); }
});

test("AUN端口在读写前后重核Owner与连接，不交付旧绑定结果", async () => {
  const f = await aunFixture();
  try {
    const originalRuntime = f.binding.runtimeVersion;
    const connection = f.state.clients.get(selfAid);
    f.state.clients.set(selfAid, { client: connection.client });
    const changed = (await f.plugin.aunCollaboration.bindings("workbuddy"))[0];
    assert.equal(changed.bindingVersion, f.binding.bindingVersion);
    assert.notEqual(changed.runtimeVersion, originalRuntime);
    f.setHook(() => { f.owners[selfAid] = "changed-owner.agentid.cn"; });
    const response: any = await f.plugin.aunCollaboration.execute(f.readContext(), { action: "catalog" }, f.readContext);
    assert.equal(response.ok, false);
    assert.equal(response.data.request_id, f.sends[0].payload.request_id);
    assert.notEqual(response.data.sent, false);
    assert.deepEqual(response.data.next_action, { action: "result", requestId: response.data.request_id, resend_allowed: false });
    assert.equal(response.data.agents, undefined);
    assert.equal(response.data.result, undefined);
    assert.equal(f.sends.length, 1);
    await assert.rejects(f.plugin.aunCollaboration.execute(f.readContext(), { action: "self" }, f.readContext));
  } finally { await f.close(); }
});

test("宿主末尾上下文核验失败保留已发送requestId并隐藏业务结果", async () => {
  const f = await fixture();
  try {
    const port = f.context().desktopCollaboration!;
    const execution = f.context("aun").issueAunExecutionContext!("workbuddy", { providerAid: selfAid, callerAid, requestId: "outer-parent",
      chain: deriveCollaborationChain({ selfAid: callerAid, targetAid: selfAid, requestId: "outer-parent" }) });
    await port.bind(evidence.nativeSessionId, execution);
    const requestId = "sent-before-rebind";
    let executions = 0;
    f.state.execute = async () => {
      executions++;
      f.state.bindings[0].bindingVersion = "after-send";
      return { ok: true, message: "不应返回", data: { request_id: requestId, sent: true, may_have_executed: true, result: { secret: "业务结果" }, agents: [{ id: "private" }], next_action: { action: "result", requestId, resend_allowed: false } }, attachments: [{ data: new Uint8Array([1]) }] };
    };
    const response: any = await port.execute(evidence, { action: "call" });
    assert.equal(executions, 1);
    assert.equal(response.ok, false);
    assert.equal(response.data.request_id, requestId);
    assert.equal(response.data.sent, true);
    assert.equal(response.data.may_have_executed, true);
    assert.deepEqual(response.data.next_action, { action: "result", requestId, resend_allowed: false });
    assert.equal(response.data.result, undefined);
    assert.equal(response.data.agents, undefined);
    assert.equal(response.attachments, undefined);
    f.state.execute = undefined;
    f.state.bindings[0].bindingVersion = "one";
    port.invalidate(evidence.nativeSessionId);
    await port.bind(evidence.nativeSessionId);
    await assert.rejects(port.execute(evidence, { action: "call" }), /查询/);
    const restored: any = await port.execute(evidence, { action: "result", requestId });
    assert.equal(restored.scopeId !== undefined, true);
    assert.equal(executions, 1);
  } finally { await f.close(); }
});

test("宿主和AUN两层失效仍保留实际发送原号，可信恢复只查询原scope且不重发", async () => {
  const f = await fixture(), aun = await aunFixture();
  try {
    let scopeId: string | undefined;
    const actual = aun.plugin.aunCollaboration;
    (f.manager.get("aun")!.instance as any).aunCollaboration = {
      bindings: (id: string) => actual.bindings(id),
      execute: (snapshot: any, ...args: any[]) => {
        if (scopeId) assert.equal(snapshot.scopeId, scopeId); else scopeId = snapshot.scopeId;
        return actual.execute(snapshot, args[0], args[1], args[2]);
      },
    };
    const port = f.context().desktopCollaboration!;
    const execution = f.context("aun").issueAunExecutionContext!("workbuddy", { providerAid: selfAid, callerAid, requestId: "real-send-parent",
      chain: deriveCollaborationChain({ selfAid: callerAid, targetAid: selfAid, requestId: "real-send-parent" }) });
    await port.bind(evidence.nativeSessionId, execution);
    const owner = aun.owners[selfAid];
    aun.setHook(() => { aun.owners[selfAid] = "changed-owner.agentid.cn"; });
    const response: any = await port.execute(evidence, { action: "catalog" });
    assert.equal(aun.sends.length, 1);
    assert.equal(response.ok, false);
    assert.equal(response.data.request_id, aun.sends[0].payload.request_id);
    assert.notEqual(response.data.sent, false);
    assert.equal(response.data.may_have_executed, true);
    assert.deepEqual(response.data.next_action, { action: "result", requestId: response.data.request_id, resend_allowed: false });
    assert.equal(response.data.agents, undefined);
    assert.equal(response.data.result, undefined);
    assert.equal(response.attachments, undefined);
    aun.owners[selfAid] = owner;
    port.invalidate(evidence.nativeSessionId);
    await port.bind(evidence.nativeSessionId);
    await assert.rejects(port.execute(evidence, { action: "call" }), /查询/);
    const restored: any = await port.execute(evidence, { action: "result", requestId: response.data.request_id });
    assert.equal(restored.data.request_id, response.data.request_id);
    assert.equal(aun.sends.length, 1);
  } finally { await f.close(); await aun.close(); }
});

test("未配置身份只关闭协作，身份歧义和Owner失效不降级成未配置", async () => {
  const f = await aunFixture();
  try {
    delete f.state.bindings[selfAid];
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), { code: "COLLABORATION_NOT_CONFIGURED" });
    f.state.bindings[selfAid] = "workbuddy";
    delete f.state.bindings[managerAid];
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), { code: "COLLABORATION_NOT_CONFIGURED" });
    f.state.bindings[managerAid] = "manager";
    f.state.clients.set("other-manager.agentid.cn", { client: {} }); f.state.bindings["other-manager.agentid.cn"] = "manager";
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), error => (error as any).code !== "COLLABORATION_NOT_CONFIGURED");
  } finally { await f.close(); }
});

test("已配置身份的消息账本或连接故障不可降级为未配置", async () => {
  const f = await aunFixture();
  try {
    const unavailable = (error: unknown) => error instanceof Error && (error as { code?: string }).code !== "COLLABORATION_NOT_CONFIGURED";
    const messages = f.state.peerMessages, store = f.state.store;
    f.state.peerMessages = undefined;
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), unavailable);
    f.state.peerMessages = messages;
    f.state.store = undefined;
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), unavailable);
    f.state.store = store;
    f.state.acceptingMessages = false;
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), unavailable);
    f.state.acceptingMessages = true;
    const desktop = f.state.clients.get(selfAid), manager = f.state.clients.get(managerAid);
    f.state.clients.delete(selfAid);
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), unavailable);
    f.state.clients.set(selfAid, desktop);
    f.state.clients.delete(managerAid);
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), unavailable);
    f.state.clients.set(managerAid, manager);
    f.state.bindings["disconnected.agentid.cn"] = "workbuddy";
    await assert.rejects(f.plugin.aunCollaboration.bindings("workbuddy"), unavailable);
  } finally { await f.close(); }
});


test("宿主桌面查询完成后释放整链 deadline 计时器和上游监听", async t => {
  const f = await fixture();
  const originalSet = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let created = 0;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const timer = originalSet(callback, ms, ...args); if (ms && ms >= 600_000 - 10_000 && ms <= 600_000) { timers.add(timer); created++; } return timer;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); originalClear(timer); }) as typeof clearTimeout);
  try {
    const chain = deriveCollaborationChain({ selfAid: callerAid, targetAid: selfAid, requestId: "desktop-deadline" });
    const execution = f.context("aun").issueAunExecutionContext!("workbuddy", { providerAid: selfAid, callerAid, requestId: "desktop-deadline", chain });
    await f.context().desktopCollaboration!.bind(evidence.nativeSessionId, execution);
    const upstream = new AbortController();
    const before = getEventListeners(upstream.signal, "abort").length;
    await f.context().desktopCollaboration!.execute(evidence, { action: "self" }, upstream.signal);
    assert.ok(created > 0, "必须实际创建过截止计时器");
    assert.equal(timers.size, 0);
    assert.equal(getEventListeners(upstream.signal, "abort").length, before);
    assert.equal(upstream.signal.aborted, false);
  } finally { for (const timer of timers) originalClear(timer); await f.close(); }
});

test("离线桌面的 Ability 目录保持可发现，读取目录不唤醒桌面", async () => {
  const f = await fixture();
  try {
    await f.manager.saveConfig("aun", { bindings: { [selfAid]: "workbuddy" } });
    const desktop = f.manager.get("workbuddy")!.instance!;
    desktop.health = async () => ({ status: "degraded", message: "桌面已退出" });
    (desktop as any).abilities = [createTaskAbility(async () => ({ text: "完成", sessionId: "native" }))];
    const abilities = await f.context("aun").listPluginAbilities!("workbuddy", selfAid);
    assert.ok(abilities.some(item => item.path === "agent/task/run"));
    assert.equal(f.manager.get("workbuddy")!.instance, desktop);
  } finally { await f.close(); }
});

import assert from "node:assert/strict";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WorkbuddyCollaborationTools, type WorkbuddyCollaborationCallbacks } from "../src-ts/plugins/workbuddy/collaboration-tools";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

async function fixture(callbacks: Partial<WorkbuddyCollaborationCallbacks> = {}, options: { cwd?: string; artifactVisible?: boolean; registerFails?: boolean; getConversation?: (id: string, value: any) => unknown; beforeRegister?: () => Promise<void>; nativeError?: (command: string, args: any[]) => { message: string; code?: string } | undefined } = {}) {
  const calls: Array<{ command: string; args: any[] }> = [], protocol: Array<{ method: string; params: any }> = [];
  const sessions: string[] = [], tools: any[] = [], invalidated: Array<string | undefined> = [];
  let beforeSend: (input: { conversationId: string }) => Promise<unknown>;
  let nativeEvent: ((event: string, payload: unknown) => void) | undefined;
  let sourceInstanceId = "instance-a", transport = "local", returnedId: string | undefined;
  let policyDisposed = 0, eventDisposed = 0;
  const artifacts = new Map<string, any[]>();
  const runtimes = new Map<string, any>(), nativePending = new Set<string>(), completed = new Map<string, any>(), routerBindings = new Map<string, string>();
  const sandbox: any = { console, setTimeout, clearTimeout, crypto: { randomUUID: () => `native-${++serial}` } };
  let serial = 0;
  sandbox.window = sandbox;
  const proxyInvoke = async (command: string, ...args: any[]) => {
    const result = await sandbox.__wbInvoke(command, undefined, ...args);
    if (result?.__wbError === true) throw Object.assign(new Error(result.message), { name: "WBError", ...(result.code !== undefined ? { code: result.code } : {}) });
    return result;
  };
  const conversation = (id: string) => {
    if (!runtimes.has(id)) {
      const providers = new Map<string, Map<string, any>>();
      const runtime = { info: { id, transport }, providers,
        async registerClientTools(providerId: string, definitions: any[]) {
          const wireId = `renderer-existing:${providerId}`;
          assert.equal(providers.has(wireId), false);
          await options.beforeRegister?.();
          await proxyInvoke("wb:conversations:registerClientTools", id, wireId, definitions.map(({ execute, ...definition }) => definition));
          providers.set(wireId, new Map(definitions.map(item => [item.id, item])));
        },
        async unregisterClientTools(providerId: string) {
          const wireId = `renderer-existing:${providerId}`;
          await proxyInvoke("wb:conversations:unregisterClientTools", id, wireId);
          providers.delete(wireId);
        },
      };
      runtimes.set(id, runtime);
    }
    return runtimes.get(id);
  };
  sandbox.wb = { conversations: { get: async (id: string) => options.getConversation ? options.getConversation(id, conversation(id)) : conversation(id), extensions: { sendPolicies: { register(policy: any) { beforeSend = policy.beforeSend; return () => { policyDisposed++; }; } } } } };
  sandbox.__wbEventBridge = (handler: typeof nativeEvent) => { nativeEvent = handler; return () => { eventDisposed++; }; };
  sandbox.__wbInvoke = async (command: string, _metadata: unknown, ...args: any[]) => {
    calls.push({ command, args });
    const error = options.nativeError?.(command, args);
    if (error) return { __wbError: true, ...error };
    const bindingKey = JSON.stringify(args.slice(0, 2));
    if (command === "wb:conversations:registerClientTools") {
      const owner = routerBindings.get(bindingKey);
      if (owner && owner !== "current-renderer") return { __wbError: true, message: "client tool binding belongs to another renderer" };
      routerBindings.set(bindingKey, "current-renderer");
    }
    // 原生主进程对不存在的绑定和其他 renderer 的绑定返回相同无 code 错误。
    if (command === "wb:conversations:unregisterClientTools") {
      if (routerBindings.get(bindingKey) !== "current-renderer") return { __wbError: true, message: "client tool binding is not owned by this renderer" };
      routerBindings.delete(bindingKey);
    }
    if (command === "wb:clientTools:complete" && nativePending.delete(args[0].requestId)) completed.set(args[0].requestId, args[0].result);
    if (command === "wb:conversations:get") return { info: { id: returnedId ?? args[0], transport, cwd: options.cwd }, sourceInstanceId };
    if (command === "localDocs:registerMediaArtifact") {
      if (options.registerFails) return { success: false };
      const { sessionId, filePath } = args[0];
      if (options.artifactVisible !== false) artifacts.set(sessionId, [...artifacts.get(sessionId) ?? [], { type: "media", uri: pathToFileURL(filePath).href, size: (await readFile(filePath)).length }]);
      return { success: true };
    }
    if (command === "wb:artifacts:getSessionArtifacts") return artifacts.get(args[0]) ?? [];
  };
  const context = createContext(sandbox);
  let adapter!: WorkbuddyCollaborationTools;
  const pending = new Set<Promise<void>>();
  const cdp = async (method: string, params: any = {}) => {
    protocol.push({ method, params });
    if (method === "Runtime.enable") adapter.event("Runtime.executionContextCreated", { context: { id: 17, auxData: { isDefault: true, frameId: "main" } } });
    if (method === "Page.getFrameTree") return { result: { frameTree: { frame: { id: "main" } } } };
    if (method === "Runtime.addBinding") sandbox[params.name] = (payload: string) => {
      const work = adapter.event("Runtime.bindingCalled", { name: params.name, executionContextId: 17, payload });
      pending.add(work); void work.finally(() => pending.delete(work));
    };
    if (method === "Runtime.evaluate") {
      try { return { result: { result: { value: await runInContext(params.expression, context) } } }; }
      catch (error) { return { result: { exceptionDetails: { text: String(error) } } }; }
    }
    return { result: {} };
  };
  adapter = new WorkbuddyCollaborationTools(cdp, {
    onSession: async evidence => { sessions.push(evidence.nativeSessionId); },
    onTool: async (evidence, input, signal) => { tools.push({ evidence, input, signal }); return { ok: true, message: "成功", data: { value: "原生结果" } }; },
    onInvalidate: id => { invalidated.push(id); }, ...callbacks,
  });
  await adapter.start();
  const flush = async () => { for (let index = 0; index < 10; index++) { await Promise.resolve(); await Promise.all([...pending]); } };
  return { adapter, calls, protocol, sessions, tools, invalidated, beforeSend: (id: string) => beforeSend!({ conversationId: id }),
    event: (payload: any) => {
      if (completed.has(payload.requestId) || nativePending.has(payload.requestId)) return;
      nativePending.add(payload.requestId);
      // 真实 SDK 对同会话内未登记的 provider 也会立即完成错误，主进程只接受首次完成。
      const tool = conversation(payload.conversationId).providers.get(payload.providerId)?.get(payload.toolId);
      const work = (tool ? Promise.resolve().then(() => tool.execute(payload.input, { conversationId: payload.conversationId, toolCallId: payload.toolCallId ?? payload.context?.toolCallId, timeout: payload.timeout ?? payload.context?.timeout }))
        : Promise.resolve({ status: "error", error: { code: "CLIENT_TOOL_NOT_FOUND" } }))
        .catch(error => ({ status: "error", error: { code: "CLIENT_TOOL_EXECUTION_FAILED", message: String(error) } }))
        .then(result => sandbox.__wbInvoke("wb:clientTools:complete", undefined, { requestId: payload.requestId, result }));
      void work;
      nativeEvent?.("wb:conversation:clientToolInvoke", payload);
    }, flush, completed, conversation, routerBindings,
    dispose: () => sandbox.__agentBridgeWorkbuddyCollaboration?.dispose(),
    snapshot: (source: string, mode = "local", id?: string) => { sourceInstanceId = source; transport = mode; returnedId = id; },
    disposed: () => ({ policyDisposed, eventDisposed }),
  };
}

test("WorkBuddy 复用既有原生 runtime 注册及完成，模型不会被未登记错误抢先覆盖", async () => {
  const f = await fixture();
  try {
    const existing = f.conversation("conversation-a");
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "race-a", conversationId: "conversation-a", providerId, toolId: "aun_self", input: {}, context: { conversationId: "conversation-a", toolCallId: "tool-a", timeout: 1000 } });
    await f.flush();
    assert.equal(f.conversation("conversation-a"), existing);
    assert.equal(f.tools.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(f.completed.get("race-a"))), { status: "success", output: { ok: true, message: "成功", data: { value: "原生结果" } } });
    assert.equal(f.calls.filter(call => call.command === "wb:clientTools:complete").length, 1);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 首次未配置协作身份时普通聊天不注销不存在的绑定", async () => {
  const f = await fixture({ onSession: async () => { throw Object.assign(new Error("尚未配置协作身份"), { code: "COLLABORATION_NOT_CONFIGURED" }); } });
  try {
    assert.equal(await f.beforeSend("conversation-a"), true);
    assert.equal(f.calls.some(call => call.command.endsWith("ClientTools")), false);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 在正文提交前完成协作预检，原会话的发送只消费一次预检", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.adapter.prepareSubmission("conversation-a"))?.ready, true);
    assert.deepEqual(f.sessions, ["conversation-a"]);
    assert.equal(await f.beforeSend("conversation-a"), true);
    assert.deepEqual(f.sessions, ["conversation-a"]);
    assert.equal(await f.beforeSend("conversation-a"), true);
    assert.deepEqual(f.sessions, ["conversation-a", "conversation-a"]);
    await f.adapter.prepareSubmission("conversation-a");
    f.snapshot("instance-b");
    assert.equal(await f.beforeSend("conversation-a"), true);
    assert.equal(f.sessions.length, 4, "预检后的实例变化要求重新关联");
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 停用后重启及新会话只注册本次 provider，不盲注销历史绑定", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.beforeSend("conversation-a"), true);
    await f.adapter.stop();
    await f.adapter.start();
    assert.equal(await f.beforeSend("conversation-a"), true);
    assert.equal(await f.beforeSend("conversation-b"), true);
    assert.equal(f.calls.filter(call => call.command === "wb:conversations:unregisterClientTools").length, 1);
    assert.equal(f.routerBindings.size, 2);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 原生注册失败保留实际错误且不注销未登记项", async () => {
  const f = await fixture({}, { nativeError: command => command === "wb:conversations:registerClientTools" ? { message: "原生注册连接失败", code: "E_TIMEOUT" } : undefined });
  try {
    const result: any = await f.beforeSend("conversation-a");
    assert.equal(result.allow, false);
    assert.match(result.message, /原生注册连接失败/);
    assert.equal(f.calls.some(call => call.command === "wb:conversations:unregisterClientTools"), false);
    assert.equal(f.routerBindings.size, 0);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 原生注销连接故障会报告并保留本方登记项供重试", async () => {
  let fail = true;
  const f = await fixture({}, { nativeError: command => fail && command === "wb:conversations:unregisterClientTools" ? { message: "原生注销连接失败", code: "E_TIMEOUT" } : undefined });
  try {
    await f.beforeSend("conversation-a");
    await assert.rejects(f.dispose(), /原生注销连接失败/);
    assert.equal(f.routerBindings.size, 1);
    fail = false;
    await f.dispose();
    assert.equal(f.routerBindings.size, 0);
  } finally { fail = false; await f.adapter.stop(); }
});

test("WorkBuddy 跨 renderer 注销错误没有 code 也不能被当成缺失绑定吞掉", async () => {
  const f = await fixture();
  try {
    await f.beforeSend("conversation-a");
    const registration = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!;
    const key = JSON.stringify(registration.args.slice(0, 2));
    f.routerBindings.set(key, "other-renderer");
    await assert.rejects(f.dispose(), (error: any) => error.name === "WBError" && error.code === undefined && /not owned/.test(error.message));
    assert.equal(f.routerBindings.get(key), "other-renderer");
    f.routerBindings.set(key, "current-renderer");
    await f.dispose();
    assert.equal(f.routerBindings.size, 0);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 官方会话获取失败或返回其他身份时阻止发送和工具注册", async () => {
  for (const getConversation of [() => undefined, () => { throw new Error("原生会话读取失败"); }, () => ({ info: { id: "conversation-b", transport: "local" } })]) {
    const f = await fixture({}, { getConversation });
    try {
      assert.equal((await f.beforeSend("conversation-a") as any).allow, false);
      assert.equal(f.sessions.length, 0);
      assert.equal(f.calls.some(call => call.command === "wb:conversations:registerClientTools"), false);
    } finally { await f.adapter.stop(); }
  }
});

test("WorkBuddy 官方会话获取期间实例变化时拒绝绑定旧实例", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({}, { getConversation: (_id, value) => { f.snapshot("instance-b"); return value; } });
  try {
    assert.equal((await f.beforeSend("conversation-a") as any).allow, false);
    assert.equal(f.sessions.length, 0);
    assert.equal(f.calls.some(call => call.command === "wb:conversations:registerClientTools"), false);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 官方执行闭包只接受原生上下文且同一 toolCallId 只执行一次", async () => {
  const f = await fixture();
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    const tool = f.conversation("conversation-a").providers.get(providerId).get("aun_self");
    const invalid = await tool.execute({}, { conversationId: "conversation-b", toolCallId: "wrong-a" });
    assert.equal(invalid.status, "error");
    assert.equal(f.tools.length, 0);
    const request = { conversationId: "conversation-a", providerId, toolId: "aun_self", input: {}, toolCallId: "official-a", context: { conversationId: "other-session", toolCallId: "other-tool" } };
    f.event({ ...request, requestId: "native-a" }); f.event({ ...request, requestId: "native-b" });
    await f.flush();
    assert.equal(f.tools.length, 1);
    assert.deepEqual(f.tools[0].evidence, { nativeSessionId: "conversation-a", sourceInstanceId: "instance-a", toolCallId: "official-a" });
    assert.deepEqual(f.completed.get("native-a"), f.completed.get("native-b"));
    assert.equal(f.completed.get("native-a").status, "success");
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 停用等待中的原生工具时保留查询原号且迟到结果不会二次完成", async () => {
  let signal: AbortSignal | undefined, finish!: () => void;
  const f = await fixture({ onTool: async (_evidence, _input, current) => {
    signal = current; await new Promise<void>(resolve => { finish = resolve; });
    return { ok: true, message: "迟到正文", data: { request_id: "original-a", result: { text: "迟到正文" } } };
  } });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "native-a", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "original-a" }, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
    for (let index = 0; index < 30 && !signal; index++) await Promise.resolve();
    assert.ok(signal);
    await f.adapter.stop();
    assert.equal(signal.aborted, true);
    const result = f.completed.get("native-a");
    assert.equal(result.output.data.request_id, "original-a");
    assert.equal(result.output.data.sent, null);
    assert.equal(result.output.data.may_have_executed, true);
    assert.deepEqual(JSON.parse(JSON.stringify(result.output.data.next_action)), { action: "result", requestId: "original-a", resend_allowed: false });
    finish(); await f.flush();
    assert.equal(f.calls.filter(call => call.command === "wb:clientTools:complete").length, 1);
    assert.doesNotMatch(JSON.stringify(result), /迟到正文/);
  } finally { finish?.(); await f.adapter.stop(); }
});

test("WorkBuddy 停用会等待未完成的官方注册并主动注销本次 provider", async () => {
  let release!: () => void, entered!: () => void;
  const registering = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({}, { beforeRegister: async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); } });
  const send = f.beforeSend("conversation-a");
  await registering;
  const stop = f.adapter.stop();
  for (let index = 0; index < 10; index++) await Promise.resolve();
  release();
  await stop;
  assert.equal((await send as any).allow, false);
  assert.equal(f.conversation("conversation-a").providers.size, 0);
  assert.equal(f.calls.filter(call => call.command === "wb:conversations:registerClientTools").length, 1);
  assert.equal(f.calls.filter(call => call.command === "wb:conversations:unregisterClientTools").length, 1);
});

test("WorkBuddy 官方注册期间实例变化时立即撤销刚登记的工具", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({}, { beforeRegister: async () => { f.snapshot("instance-b"); } });
  try {
    assert.equal((await f.beforeSend("conversation-a") as any).allow, false);
    assert.equal(f.conversation("conversation-a").providers.size, 0);
    assert.equal(f.calls.filter(call => call.command === "wb:conversations:unregisterClientTools").length, 1);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 只在真实 beforeSend 注册协作工具，同会话复用且实例变化重新绑定", async () => {
  const f = await fixture();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.beforeSend("conversation-a"), true);
  await f.beforeSend("conversation-a");
  assert.deepEqual(f.sessions, ["conversation-a", "conversation-a"]);
  const registrations = f.calls.filter(call => call.command === "wb:conversations:registerClientTools");
  assert.equal(registrations.length, 1);
  assert.deepEqual(Array.from(registrations[0].args[2], (item: any) => item.id), ["aun_self", "aun_catalog", "aun_discover", "aun_devices", "aun_call", "aun_result",
    "aun_friends", "aun_friend_invite", "aun_friend_status", "aun_friend_approve", "aun_friend_reject", "aun_message"]);
  f.snapshot("instance-b");
  await f.beforeSend("conversation-a");
  assert.deepEqual(f.sessions, ["conversation-a", "conversation-a", "conversation-a"]);
  assert.ok(f.invalidated.includes("conversation-a"));
  await f.adapter.stop();
});

test("WorkBuddy 快照身份或本地关联校验失败阻止发送，保留中文错误", async () => {
  for (const [transport, returnedId] of [["remote", undefined], ["local", "different"]]) {
    const f = await fixture(); f.snapshot("instance-a", transport, returnedId);
    assert.match(JSON.stringify(await f.beforeSend("conversation-a")), /allow.*false/);
    assert.equal(f.sessions.length, 0);
    assert.equal(f.calls.some(call => call.command === "wb:conversations:registerClientTools"), false);
    await f.adapter.stop();
  }
  const f = await fixture({ onSession: async () => { throw new Error("身份绑定不唯一"); } });
  const result: any = await f.beforeSend("conversation-a");
  assert.equal(result.allow, false);
  assert.match(result.message, /身份绑定不唯一/);
  await f.adapter.stop();
});

test("WorkBuddy 原生工具结果只完成原请求，重复请求和其他 provider 不派发", async () => {
  const f = await fixture(); await f.beforeSend("conversation-a");
  const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
  let otherCalls = 0;
  await f.conversation("conversation-a").registerClientTools("user-tools", [{ id: "aun_self", execute: async () => { otherCalls++; return { status: "success", output: "用户工具结果" }; } }]);
  const request = { requestId: "request-a", conversationId: "conversation-a", providerId, toolId: "aun_self", input: {}, context: { conversationId: "conversation-a", toolCallId: "tool-a", timeout: 1000 } };
  f.event(request); f.event(request); f.event({ ...request, requestId: "other", providerId: "renderer-existing:user-tools" });
  await f.flush();
  assert.equal(f.tools.length, 1);
  assert.deepEqual(f.tools[0].evidence, { nativeSessionId: "conversation-a", sourceInstanceId: "instance-a", toolCallId: "tool-a" });
  assert.deepEqual(f.tools[0].input, { action: "self" });
  const completed = f.calls.filter(call => call.command === "wb:clientTools:complete" && call.args[0].requestId === "request-a");
  assert.equal(completed.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(completed[0].args[0])), { requestId: "request-a", result: { status: "success", output: { ok: true, message: "成功", data: { value: "原生结果" } } } });
  await f.adapter.stop();
  assert.equal(otherCalls, 1);
  assert.deepEqual(f.completed.get("other"), { status: "success", output: "用户工具结果" });
  assert.equal(f.conversation("conversation-a").providers.has("renderer-existing:user-tools"), true);
  assert.equal(f.calls.some(call => call.command === "wb:conversations:unregisterClientTools" && call.args[1] === "renderer-existing:user-tools"), false);
});

for (const scenario of ["正文", "目录", "附件", "会话编号", "非本地会话"] as const) test(`WorkBuddy ${scenario}返回前原会话失效时撤销上下文并剥离旧内容`, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "workbuddy-stale-result-"));
  let f!: Awaited<ReturnType<typeof fixture>>, executions = 0;
  f = await fixture({ onTool: async () => {
    executions++;
    f.snapshot(scenario === "会话编号" || scenario === "非本地会话" ? "instance-a" : "instance-b", scenario === "非本地会话" ? "remote" : "local", scenario === "会话编号" ? "conversation-b" : undefined);
    return { ok: true, message: "仅原实例可见消息", data: { request_id: "original-one", sent: true, provider_aid: "peer.agentid.cn", result: { text: "仅原实例可见正文" }, agents: [{ aid: "仅原实例可见目录" }] },
      ...(scenario === "附件" ? { attachments: [{ kind: "file", filename: "原实例附件.txt", contentType: "text/plain", data: new Uint8Array([7, 8]) }] } : {}) };
  } }, { cwd });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    const request = { requestId: "native-one", conversationId: "conversation-a", providerId, toolId: scenario === "目录" ? "aun_catalog" : "aun_result", input: scenario === "目录" ? {} : { requestId: "original-one" }, context: { conversationId: "conversation-a", toolCallId: "tool-one" } };
    f.event(request);
    await f.flush();
    const completed = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0];
    assert.equal(completed.requestId, "native-one");
    assert.equal(completed.result.output.ok, false);
    assert.deepEqual(JSON.parse(JSON.stringify(completed.result.output.data)), { code: "COLLABORATION_CONTEXT_EXPIRED", sent: true, may_have_executed: true,
      request_id: "original-one", next_action: { action: "result", requestId: "original-one", resend_allowed: false } });
    assert.doesNotMatch(JSON.stringify(completed), /仅原实例|peer\.agentid\.cn|原实例附件|delivered_attachments/);
    assert.ok(f.invalidated.includes("conversation-a"));
    assert.equal(f.calls.some(call => call.command === "localDocs:registerMediaArtifact"), false);
    assert.deepEqual(await readdir(cwd), []);
    f.snapshot("instance-a");
    f.event({ ...request, requestId: "native-two" });
    await f.flush();
    assert.equal(executions, 1);
  } finally { await f.adapter.stop(); await rm(cwd, { recursive: true, force: true }); }
});

test("WorkBuddy 宿主在取消后返回成功内容时仅保留原请求未知状态", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  const f = await fixture({ onTool: async (_evidence, _input, current) => {
    signal = current;
    await new Promise<void>(resolve => current.addEventListener("abort", () => resolve(), { once: true }));
    return { ok: true, message: "取消后的旧消息", data: { request_id: "cancelled-one", result: { text: "取消后的旧正文" }, agents: [{ aid: "旧目录" }] } };
  } });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "native-cancelled", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "cancelled-one" }, context: { conversationId: "conversation-a", toolCallId: "tool-one", timeout: 5000 } });
    for (let index = 0; index < 20 && !signal; index++) await Promise.resolve();
    assert.ok(signal);
    t.mock.timers.tick(4000);
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.ok, false);
    assert.deepEqual(JSON.parse(JSON.stringify(output.data)), { code: "COLLABORATION_CONTEXT_EXPIRED", sent: null, may_have_executed: true,
      request_id: "cancelled-one", next_action: { action: "result", requestId: "cancelled-one", resend_allowed: false } });
    assert.doesNotMatch(JSON.stringify(output), /取消后的旧|旧目录/);
    assert.ok(f.invalidated.includes("conversation-a"));
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 宿主抛错前原实例失效时剥离错误正文并保留查询原号", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({ onTool: async () => { f.snapshot("instance-b"); throw new Error("仅原实例可见错误正文"); } });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "native-error", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "original-one" }, context: { conversationId: "conversation-a", toolCallId: "tool-one" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.data.code, "COLLABORATION_CONTEXT_EXPIRED");
    assert.equal(output.data.request_id, "original-one");
    assert.equal(output.data.sent, null);
    assert.doesNotMatch(JSON.stringify(output), /仅原实例/);
    assert.ok(f.invalidated.includes("conversation-a"));
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 失效响应未带原请求号时保留输入中已核验的查询原号", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({ onTool: async () => { f.snapshot("instance-b"); return { ok: true, message: "旧正文", data: {} }; } });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "native-result", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "original-one" }, context: { conversationId: "conversation-a", toolCallId: "tool-one" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.data.request_id, "original-one");
    assert.equal(output.data.sent, null);
    assert.deepEqual(JSON.parse(JSON.stringify(output.data.next_action)), { action: "result", requestId: "original-one", resend_allowed: false });
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 已进入宿主但无安全原号时不误报未发送并禁止重发", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({ onTool: async () => { f.snapshot("instance-b"); return { ok: true, message: "旧正文", data: {} }; } });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "native-catalog", conversationId: "conversation-a", providerId, toolId: "aun_catalog", input: {}, context: { conversationId: "conversation-a", toolCallId: "tool-one" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.deepEqual(JSON.parse(JSON.stringify(output.data)), { code: "COLLABORATION_CONTEXT_EXPIRED", sent: null, may_have_executed: true, next_action: { action: "stop", resend_allowed: false } });
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 丢弃其他执行上下文及旧代次，停用注销原生工具与监听", async () => {
  const f = await fixture(); await f.beforeSend("conversation-a");
  const name = f.protocol.find(call => call.method === "Runtime.addBinding")!.params.name;
  await f.adapter.event("Runtime.bindingCalled", { name, executionContextId: 99, payload: "{}" });
  await f.adapter.stop();
  await f.adapter.event("Runtime.bindingCalled", { name, executionContextId: 17, payload: "{}" });
  assert.equal(f.tools.length, 0);
  assert.deepEqual(f.disposed(), { policyDisposed: 1, eventDisposed: 0 });
  assert.equal(f.calls.filter(call => call.command === "wb:conversations:unregisterClientTools").length, 1);
});

test("WorkBuddy 页面重载撤销旧会话并重新注入，进行中的工具被取消", async () => {
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const f = await fixture({ onTool: async (_evidence, _input, current) => { signal = current; await new Promise<void>(resolve => { finish = resolve; }); return "完成"; } });
  await f.beforeSend("conversation-a");
  const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
  f.event({ requestId: "pending-a", conversationId: "conversation-a", providerId, toolId: "aun_self", input: {}, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
  for (let index = 0; index < 20 && !signal; index++) await Promise.resolve();
  assert.ok(signal);
  await f.adapter.event("Runtime.executionContextsCleared", {});
  assert.equal(signal.aborted, true);
  finish(); await f.flush();
  assert.equal(f.calls.filter(call => call.command === "wb:clientTools:complete").length, 0);
  await f.adapter.event("Runtime.executionContextCreated", { context: { id: 18, auxData: { isDefault: true, frameId: "main" } } });
  assert.equal(f.protocol.filter(call => call.method === "Runtime.addBinding").length, 2);
  await f.adapter.stop();
});

test("WorkBuddy 工具参数失败回写原生错误，不进入宿主业务", async () => {
  const f = await fixture(); await f.beforeSend("conversation-a");
  const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
  f.event({ requestId: "invalid-a", conversationId: "conversation-a", providerId, toolId: "aun_self", input: { unrelated: true }, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
  await f.flush();
  assert.equal(f.tools.length, 0);
  const completed = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0];
  assert.equal(completed.requestId, "invalid-a");
  assert.equal(completed.result.status, "error");
  assert.equal(completed.result.error.code, "COLLABORATION_ARGUMENT_INVALID");
  await f.adapter.stop();
});

test("WorkBuddy 超时后保留宿主返回的原请求号和执行不确定状态", async () => {
  const f = await fixture({ onTool: async (_evidence, _input, signal) => {
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    assert.equal(signal.aborted, true);
    return { ok: false, message: "业务可能已执行，请查询原请求，勿重新派发", data: { request_id: "business-timeout", may_have_executed: true,
      next_action: { action: "result", requestId: "business-timeout", resend_allowed: false } } };
  } });
  await f.beforeSend("conversation-a");
  const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
  f.event({ requestId: "timeout-a", conversationId: "conversation-a", providerId, toolId: "aun_self", input: {}, context: { conversationId: "conversation-a", toolCallId: "tool-a", timeout: 5 } });
  await f.flush();
  const completed = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0];
  assert.equal(completed.requestId, "timeout-a");
  assert.equal(completed.result.status, "success");
  assert.equal(completed.result.output.ok, false);
  assert.equal(completed.result.output.data.request_id, "business-timeout");
  assert.equal(completed.result.output.data.may_have_executed, true);
  assert.equal(completed.result.output.data.next_action.resend_allowed, false);
  await f.adapter.stop();
});

test("WorkBuddy 在原生工具窗口关闭前一秒取消宿主等待", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  const f = await fixture({ onTool: async (_evidence, _input, current) => {
    signal = current;
    await new Promise<void>(resolve => current.addEventListener("abort", () => resolve(), { once: true }));
    return { ok: false, message: "请查询原请求", data: { request_id: "business-a", may_have_executed: true } };
  } });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "timeout-a", conversationId: "conversation-a", providerId, toolId: "aun_self", input: {}, context: { conversationId: "conversation-a", toolCallId: "tool-a", timeout: 5000 } });
    for (let index = 0; index < 20 && !signal; index++) await Promise.resolve();
    assert.ok(signal);
    t.mock.timers.tick(3999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    await f.flush();
    assert.equal(f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output.data.request_id, "business-a");
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 原请求查询缩短等待以预留原生回包窗口", async () => {
  const f = await fixture();
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "result-a", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "business-a", waitSeconds: 30 }, context: { conversationId: "conversation-a", toolCallId: "tool-a", timeout: 5000 } });
    await f.flush();
    assert.deepEqual(f.tools[0].input, { action: "result", requestId: "business-a", waitSeconds: 3 });
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 原请求查询异常时保留已核验编号并禁止重新派发", async () => {
  const f = await fixture({ onTool: async () => { throw new Error("查询连接中断"); } });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "result-a", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "business-a" }, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.ok, false);
    assert.equal(output.data.request_id, "business-a");
    assert.equal(output.data.may_have_executed, true);
    assert.equal(output.data.next_action.resend_allowed, false);
  } finally { await f.adapter.stop(); }
});

test("WorkBuddy 宿主业务抛错后明确执行状态未知且禁止重新派发", async () => {
  const f = await fixture({ onTool: async () => { throw new Error("宿主连接中断"); } });
  await f.beforeSend("conversation-a");
  const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
  f.event({ requestId: "failed-a", conversationId: "conversation-a", providerId, toolId: "aun_self", input: {}, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
  await f.flush();
  const result = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result;
  assert.equal(result.status, "error");
  assert.match(result.error.message, /宿主连接中断.*may_have_executed=true.*勿重新派发/);
  await f.adapter.stop();
});

test("WorkBuddy 附件字节完整落入原会话工作区，登记回读后仅交付元数据", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "workbuddy-delivery-"));
  const bytes = new Uint8Array([7, 8, 0, 255]);
  const f = await fixture({ onTool: async () => ({ ok: true, message: "已获得结果", data: { request_id: "business-a", provider_aid: "provider-a", result: { text: "文件已生成" } },
    attachments: [{ kind: "file", filename: "结果.txt", contentType: "application/octet-stream", data: bytes }] }) }, { cwd });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "attachment-a", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "business-a" }, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.data.request_id, "business-a");
    assert.equal(output.ok, true);
    assert.equal(output.data.attachment_delivery, "delivered");
    const metadata = output.data.delivered_attachments[0];
    assert.equal(metadata.native_session_id, "conversation-a");
    assert.equal(metadata.source_instance_id, "instance-a");
    assert.equal(metadata.request_id, "business-a");
    assert.equal(metadata.provider_aid, "provider-a");
    assert.equal(metadata.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(metadata.size, bytes.length);
    const file = fileURLToPath(metadata.uri);
    assert.ok(file.startsWith(cwd + sep));
    assert.deepEqual(await readFile(file), Buffer.from(bytes));
    assert.equal(f.calls.find(call => call.command === "localDocs:registerMediaArtifact")!.args[0].sessionId, "conversation-a");
    assert.equal(f.calls.find(call => call.command === "wb:artifacts:getSessionArtifacts")!.args[0], "conversation-a");
    assert.equal(Object.hasOwn(output, "attachments"), false);
    assert.equal(JSON.stringify(output).includes(Buffer.from(bytes).toString("base64")), false);
  } finally { await f.adapter.stop(); await rm(cwd, { recursive: true, force: true }); }
});

test("WorkBuddy 附件登记假成功但原会话无产物时明确失败并保留原请求", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "workbuddy-delivery-"));
  const f = await fixture({ onTool: async () => ({ ok: true, message: "已获得结果", data: { request_id: "business-a", provider_aid: "provider-a" },
    attachments: [{ kind: "file", filename: "结果.txt", contentType: "text/plain", data: new Uint8Array([7, 8]) }] }) }, { cwd, artifactVisible: false });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "attachment-a", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "business-a" }, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.ok, false);
    assert.equal(output.data.attachment_delivery, "failed");
    assert.equal(output.data.request_id, "business-a");
    assert.equal(output.data.next_action.requestId, "business-a");
    assert.equal(output.data.next_action.resend_allowed, false);
    assert.equal((await readdir(cwd)).length, 1);
  } finally { await f.adapter.stop(); await rm(cwd, { recursive: true, force: true }); }
});

test("WorkBuddy 附件登记明确失败时清理本次文件并保留原请求", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "workbuddy-delivery-"));
  const f = await fixture({ onTool: async () => ({ ok: true, message: "已获得结果", data: { request_id: "business-a", provider_aid: "provider-a" },
    attachments: [{ kind: "file", filename: "结果.txt", contentType: "text/plain", data: new Uint8Array([7, 8]) }] }) }, { cwd, registerFails: true });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "attachment-a", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "business-a" }, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.ok, false);
    assert.equal(output.data.attachment_delivery, "failed");
    assert.deepEqual(await readdir(cwd), []);
  } finally { await f.adapter.stop(); await rm(cwd, { recursive: true, force: true }); }
});

test("WorkBuddy 附件交付前会话实例变化时不落盘也不登记", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "workbuddy-delivery-"));
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({ onTool: async () => { f.snapshot("instance-b"); return { ok: true, message: "已获得结果", data: { request_id: "business-a", provider_aid: "provider-a" },
    attachments: [{ kind: "file", filename: "结果.txt", contentType: "text/plain", data: new Uint8Array([7, 8]) }] }; } }, { cwd });
  try {
    await f.beforeSend("conversation-a");
    const providerId = f.calls.find(call => call.command === "wb:conversations:registerClientTools")!.args[1];
    f.event({ requestId: "attachment-a", conversationId: "conversation-a", providerId, toolId: "aun_result", input: { requestId: "business-a" }, context: { conversationId: "conversation-a", toolCallId: "tool-a" } });
    await f.flush();
    const output = f.calls.find(call => call.command === "wb:clientTools:complete")!.args[0].result.output;
    assert.equal(output.ok, false);
    assert.equal(output.data.code, "COLLABORATION_CONTEXT_EXPIRED");
    assert.equal(output.data.attachment_delivery, undefined);
    assert.equal(f.calls.some(call => call.command === "localDocs:registerMediaArtifact"), false);
    assert.deepEqual(await readdir(cwd), []);
  } finally { await f.adapter.stop(); await rm(cwd, { recursive: true, force: true }); }
});

test("WorkBuddy CDP 将事件转交协作桥，主动关闭撤销旧连接", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const events: any[] = [];
  let invalidated = false;
  client.collaboration = { event: async (...args: any[]) => { events.push(args); }, disconnected: () => { invalidated = true; } };
  client.onMessage(JSON.stringify({ method: "Runtime.executionContextsCleared", params: {} }));
  await Promise.resolve();
  assert.deepEqual(events, [["Runtime.executionContextsCleared", {}]]);
  client.close();
  assert.equal(invalidated, true);
});

test("WorkBuddy 未配置协作身份时注销工具并允许普通本地发送", async () => {
  let enabled = true;
  const f = await fixture({ onSession: async () => { if (!enabled) throw Object.assign(new Error("尚未配置协作身份"), { code: "COLLABORATION_NOT_CONFIGURED" }); } });
  await f.beforeSend("conversation-a");
  enabled = false;
  f.snapshot("instance-b");
  assert.equal(await f.beforeSend("conversation-a"), true);
  assert.equal(f.calls.filter(call => call.command === "wb:conversations:unregisterClientTools").length, 1);
  const count = f.calls.filter(call => call.command === "wb:conversations:registerClientTools").length;
  assert.equal(count, 1);
  await f.adapter.stop();
});

test("WorkBuddy 原生创建协作会话核对调用方 ID 与本地快照后精确激活", async () => {
  const client = new WorkbuddyCdpClient() as any;
  const invokes: Array<{ command: string; input: any }> = [], creates: any[] = [], navigations: string[] = [];
  let activeId = "old-session", expectedId = "";
  client.historyAvailability = async () => ({ generating: false, waiting: false });
  client.evaluate = async (expression: string) => runInContext(expression, createContext({ globalThis: { wb: { conversations: { create: async (input: any) => {
    creates.push(input); expectedId = input.conversationId; return { info: { id: expectedId } };
  }, get currentId() { return activeId; } }, navigation: { goto: async (path: string) => { navigations.push(path); activeId = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1)); } } }, __wbInvoke: async (command: string, _metadata: unknown, input: any) => {
    invokes.push({ command, input });
    return { info: { id: input, transport: "local" }, sourceInstanceId: "instance-a" };
  } }, document: { querySelector: () => null, querySelectorAll: () => [] } }));
  client.waitFor = async (expression: string) => { assert.match(expression, /currentId/); assert.match(expression, new RegExp(expectedId)); return true; };
  client.activateConversation = async () => assert.fail("原生当前会话不能依赖未渲染的侧栏条目");
  client.conversationId = async () => activeId;
  assert.equal(await client.createCollaborationTask(), expectedId);
  assert.deepEqual(invokes.map(item => item.command), ["wb:conversations:get"]);
  assert.deepEqual(navigations, [`/conversation/${expectedId}`]);
  assert.deepEqual(JSON.parse(JSON.stringify(creates[0])), { conversationId: expectedId, origin: "desktop", kind: "task", transport: "local" });
});

test("WorkBuddy 原生创建返回其他 ID 或当前忙碌时不会激活及发送", async () => {
  const client = new WorkbuddyCdpClient() as any;
  client.historyAvailability = async () => ({ generating: false, waiting: false });
  client.evaluate = async () => ({ id: "wrong-id", snapshot: { id: "wrong-id", transport: "local", sourceInstanceId: "instance-a" } });
  client.activateConversation = async () => assert.fail("身份不符不能激活");
  await assert.rejects(client.createCollaborationTask(), /创建失败/);
  client.historyAvailability = async () => ({ generating: true });
  client.evaluate = async () => assert.fail("忙碌不能创建");
  await assert.rejects(client.createCollaborationTask(), /正在生成/);
});

import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginManager } from "../src-ts/plugin-manager";
import { deriveCollaborationChain } from "../src-ts/plugins/aun/collaboration-context";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { QwenCdpClient, type QwenClient } from "../src-ts/plugins/qwenwork/cdp-client";
import type { DesktopCollaborationPort } from "../src-ts/plugin";

test("千问原生协作接口复用固定身份 scope，并在原生返回后复核", async () => {
  const client = new QwenCdpClient() as any;
  const scope = { identityKey: "身份", identityVersion: 1, activationId: "激活" };
  const requests: any[] = [], checks: unknown[] = [];
  client.taskIdentityScope = async () => scope;
  client.checkTaskIdentityScope = async (value: unknown) => { checks.push(value); };
  client.trpc = async (...args: any[]) => { requests.push(args); return { result: { type: "data", data: { json: [] } } }; };
  assert.equal(typeof client.collaborationRequest, "function");
  assert.deepEqual(await client.collaborationRequest("agent.getAllStreamingStates", "query", {}), { value: [], identityScope: scope });
  assert.deepEqual(requests, [["agent.getAllStreamingStates", "query", { expectedScope: scope }]]);
  assert.deepEqual(checks, [scope, scope]);
});

test("千问协作原生导航查询保留固定身份边界，拒绝扩大文件接口权限", async () => {
  const client = new QwenCdpClient() as any;
  const scope = { identityKey: "身份", identityVersion: 1, activationId: "激活" };
  const input = { subChatId: "sub-a", filePath: "/原任务/需求.md" }, navigation = { success: true, filePath: input.filePath, canonicalFilePath: input.filePath, rootPath: "/原任务" };
  const requests: any[] = [], checks: unknown[] = [];
  client.taskIdentityScope = async () => scope;
  client.checkTaskIdentityScope = async (value: unknown) => { checks.push(value); };
  client.trpc = async (...args: any[]) => { requests.push(args); return { result: { type: "data", data: { json: navigation } } }; };
  assert.deepEqual(await client.collaborationRequest("files.getArtifactNavigation", "query", input), { value: navigation, identityScope: scope });
  assert.deepEqual(requests, [["files.getArtifactNavigation", "query", { ...input, expectedScope: scope }]]);
  assert.deepEqual(checks, [scope, scope]);
  await assert.rejects(client.collaborationRequest("files.getArtifactNavigation", "mutation", input), /不支持此原生接口/);
  await assert.rejects(client.collaborationRequest("files.openWithDefault", "query", input), /不支持此原生接口/);
  assert.equal(requests.length, 1);
});

test("千问可信上下文只绑定已核验子会话，原引用进入宿主，空白页不降级", async () => {
  const client = new QwenCdpClient() as any;
  const bound: any[] = [], execution = { providerAid: "qwen.agentid.cn", requestId: "入站原请求", chain: { version: 1 } };
  client.collaborationHost = { bind: async (...args: any[]) => { bound.push(args); }, invalidate() {} };
  let state = { chatId: "chat-a", subChatId: "sub-a", editor: 1 };
  client.readTaskState = async () => state;
  client.evaluate = async () => true;
  assert.equal(typeof client.prepareCollaborationSession, "function");
  await client.prepareCollaborationSession(state, execution);
  assert.deepEqual(bound, [["sub-a", execution]]);
  assert.equal(bound[0][1], execution);
  state = { ...state, chatId: "", subChatId: "" };
  await assert.rejects(client.prepareCollaborationSession(state, execution), /原生.*标识|原生.*ID/);
  assert.equal(bound.length, 1);
});

test("千问未配置身份不阻断普通路径，有可信入站时保留拒绝", async () => {
  const client = new QwenCdpClient() as any;
  client.collaborationHost = { bind: async () => { throw Object.assign(new Error("尚未配置"), { code: "COLLABORATION_NOT_CONFIGURED" }); }, invalidate() {} };
  client.evaluate = async () => true;
  const state = { chatId: "chat-a", subChatId: "sub-a", editor: 1 };
  assert.equal(typeof client.prepareCollaborationSession, "function");
  await client.prepareCollaborationSession(state);
  await assert.rejects(client.prepareCollaborationSession(state, { requestId: "trusted", chain: { version: 1 } }), /尚未配置/);
});

test("千问插件给完整发送保留入站执行原引用，停用关闭协作", async () => {
  let collaboration: unknown, stopped = 0, sent: any[] = [];
  let configured: DesktopCollaborationPort | undefined;
  const client: QwenClient = {
    connect: async () => undefined, connected: () => true, close() {}, send: async () => undefined, direct: async () => "回复",
    complete: async (...args: any[]) => { sent = args; return { text: "回复", sessionId: "chat-a" }; },
    configureCollaboration: async port => { configured = port; collaboration = port; }, stopCollaboration: async () => { stopped++; },
  };
  const host = { bind: async () => undefined, execute: async () => undefined, invalidate() {} };
  const plugin = new QwenworkPlugin({ client, httpPort: 0 });
  await plugin.activate({ config: {}, dataDir: "", desktopCollaboration: host });
  try {
    const execution = { providerAid: "qwen.agentid.cn", requestId: "原请求" } as any;
    await plugin.handle({ task: "继续入站任务", aunExecution: execution });
    assert.equal(collaboration, host);
    assert.equal(sent[9], execution);
    assert.equal(configured, host);
  } finally { await plugin.deactivate("stop"); }
  assert.equal(stopped, 1);
});

test("千问断线保留旧桥用于下次核验清理", async () => {
  const client = new QwenCdpClient() as any;
  let disconnected = 0, stopped = 0;
  const previous = { disconnected() { disconnected++; }, stop: async () => { stopped++; } };
  client.collaboration = previous;
  client.close();
  assert.equal(disconnected, 1);
  assert.equal(client.collaboration, previous);
  await client.stopCollaboration();
  assert.equal(stopped, 1);
  client.collaboration = previous;
  client.onMessage(JSON.stringify({ method: "Runtime.executionContextsCleared", params: {} }));
  assert.equal(disconnected, 2);
});

test("千问无链管理员空白任务保留旧发送，原生身份确认前协作不得自动成为根任务", async () => {
  const client = new QwenCdpClient() as any;
  const execution = { providerAid: "qwen.agentid.cn", requestId: "管理员原请求" };
  const bound: any[] = [];
  client.collaborationHost = { bind: async (...args: any[]) => { bound.push(args); }, invalidate() {} };
  client.evaluate = async () => true;
  const reservation = await client.prepareCollaborationSession({ chatId: null, subChatId: null }, execution);
  assert.equal(client.collaborationReservations.size, 1);
  assert.equal(bound.length, 0);
  await client.prepareCollaborationSession({ chatId: "native-chat", subChatId: "native-sub" }, execution, reservation);
  assert.equal(client.collaborationReservations.size, 0);
  assert.equal(bound[0][1], execution);
});

function blankCollaborationClient() {
  const client = new QwenCdpClient() as any, bound: any[] = [];
  const blank = { url: "file:///index.html", editor: 1, chatId: null, subChatId: null, input: "", messages: 0, generating: false };
  client.collaborationHost = { bind: async (...args: any[]) => { bound.push(args); }, invalidate() {} };
  client.ensureVisible = client.waitForInputReady = client.waitFor = client.cleanupAttachments = async () => undefined;
  client.readTaskState = async () => blank;
  client.blankTaskToken = async () => "本次空白页";
  client.cdp = async () => undefined;
  client.evaluate = async (expression: string) => expression === "location.href" ? blank.url : expression.includes("JSON.stringify([...document.querySelectorAll") ? "[]" : true;
  return { client, bound, blank, execution: { providerAid: "qwen.agentid.cn", requestId: "管理员本次请求" } };
}

test("千问首轮发送前 ready 失败或取消只释放本次保留，其他会话仍可协作", async () => {
  for (const failure of ["ready", "cancel"]) {
    const f = blankCollaborationClient(), controller = new AbortController(), evaluate = f.client.evaluate;
    f.client.evaluate = async (expression: string) => {
      if (expression.includes("return Boolean(input && !input.innerText.trim()")) {
        if (failure === "ready") return false;
        controller.abort(new Error("本次取消"));
      }
      return evaluate(expression);
    };
    await assert.rejects(f.client.complete("首轮", 0, controller.signal, undefined, undefined, undefined, true, "本次空白页", undefined, f.execution), failure === "ready" ? /未发送内容/ : /本次取消/);
    assert.equal(f.client.collaborationReservations.size, 0);
    await f.client.bindCollaborationToolSession("无关原生子会话");
    assert.deepEqual(f.bound, [["无关原生子会话"]]);
  }
});

test("千问首轮提交结果未知时保留原执行，已核验无关会话不被全局阻断", async () => {
  const f = blankCollaborationClient();
  await f.client.prepareCollaborationSession({ ...f.blank, chatId: "other-chat", subChatId: "other-sub" });
  f.client.waitForAssignedTask = async () => { throw new Error("本轮提交结果未知"); };
  await assert.rejects(f.client.complete("首轮", 0, undefined, undefined, undefined, undefined, true, "本次空白页", undefined, f.execution), /提交结果未知/);
  const [reservation] = f.client.collaborationReservations;
  assert.equal(reservation.execution, f.execution);
  assert.equal(reservation.submitted, true);
  await f.client.bindCollaborationToolSession("other-sub");
  await assert.rejects(f.client.bindCollaborationToolSession("unknown-original-sub"), /首轮.*尚未确认/);
  await assert.rejects(f.client.prepareCollaborationSession({ ...f.blank, chatId: "unknown-original-chat", subChatId: "unknown-original-sub" }), /首轮.*尚未确认/);
  await assert.rejects(f.client.prepareCollaborationSession({ ...f.blank, chatId: "unknown-original-chat", subChatId: "unknown-original-sub" }, { ...f.execution, requestId: "另一无链请求" }), /首轮.*尚未确认/);
  assert.equal(f.bound.some(args => args[0] === "unknown-original-sub"), false);
  assert.equal(f.client.collaborationReservations.size, 1);
});

test("千问协作入站先创建无首条消息的原生任务，精确切换后绑定原执行引用", async () => {
  const client = new QwenCdpClient() as any, execution = { providerAid: "qwen.agentid.cn", requestId: "父请求", chain: { version: 1 } };
  const calls: any[] = [], bound: any[] = [];
  let state = { chatId: "old", subChatId: "old-sub", input: "", generating: false };
  const created = { id: "new-chat", subChats: [{ id: "new-sub", chatId: "new-chat" }] };
  client.collaborationHost = { bind: async (...args: any[]) => { bound.push(args); }, invalidate() {} };
  client.readTaskState = async () => state;
  client.evaluate = async () => true;
  client.collaborationRequest = async (...args: any[]) => { calls.push(args); return { value: args[0] === "projects.getOrCreateDefaultWorkspace" ? { id: "project" } : created }; };
  client.queryHistory = async (_path: string, input: any) => { assert.equal(input.id, created.id); return created; };
  client.activateCreatedCollaborationSession = async (id: string) => { assert.equal(id, created.id); state = { ...state, chatId: "new-chat", subChatId: "new-sub" }; };
  assert.equal(typeof client.createCollaborationSession, "function");
  assert.equal(await client.createCollaborationSession(execution), "new-chat");
  assert.equal(calls.length, 2);
  assert.equal(Object.hasOwn(calls[1][2], "initialMessage"), false);
  assert.deepEqual(calls[1][2], { projectId: "project", name: "AUN 协作任务", useWorktree: false, mode: "agent", chatType: "task" });
  assert.equal(bound[0][1], execution);
  assert.equal(bound[0][0], "new-sub");
});

test("千问协作新建保留用户草稿，创建后切换失败返回原 ID 且不重建", async () => {
  const client = new QwenCdpClient() as any, execution = { chain: { version: 1 } };
  client.collaborationHost = { bind: async () => undefined, invalidate() {} };
  let input = "用户未发送内容", created = 0;
  client.readTaskState = async () => ({ input, generating: false });
  client.collaborationRequest = async (path: string) => ({ value: path === "projects.getOrCreateDefaultWorkspace" ? { id: "project" } : (++created, { id: "created-chat", subChats: [{ id: "created-sub", chatId: "created-chat" }] }) });
  await assert.rejects(client.createCollaborationSession(execution), /未发送内容/);
  assert.equal(created, 0);
  input = "";
  client.queryHistory = async () => ({ id: "created-chat", subChats: [{ id: "created-sub", chatId: "created-chat" }] });
  client.activateCreatedCollaborationSession = async () => { throw new Error("导航拒绝"); };
  await assert.rejects(client.createCollaborationSession(execution), /已创建（created-chat）.*未发送消息/);
  assert.equal(created, 1);
});

test("千问旧 relay 保留普通无链 AUN 任务，剥宿主执行字段并继续拒绝可信链", async () => {
  const root = await mkdtemp(join(tmpdir(), "qwen-relay-host-")), key = `relay-${randomUUID()}`;
  const state: any = { contexts: {}, requests: [] };
  (globalThis as any)[key] = state;
  for (const id of ["aun", "qwenwork", "dsh"]) {
    const directory = join(root, "plugins", id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "plugin.json"), JSON.stringify({ id, type: id === "aun" ? "channel" : "agent", version: "1.0.0", apiVersion: "1", entry: "index.js", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
    await writeFile(join(directory, "index.js"), `const state=globalThis[${JSON.stringify(key)}]; module.exports={attachmentInput:true,activate:async context=>{state.contexts[${JSON.stringify(id)}]=context},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async request=>{state.requests.push(request);return {text:'原中继回复',sessionId:'dsh-session'}}};`);
  }
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const plugin = new QwenworkPlugin({ httpPort: 0 });
  try {
    await manager.discover();
    for (const id of ["aun", "qwenwork", "dsh"]) await manager.start(id);
    await plugin.activate({ config: { relayTarget: "dsh" }, dataDir: "", callPlugin: state.contexts.qwenwork.callPlugin, pluginStatus: () => "ready" });
    manager.get("qwenwork")!.instance!.handle = plugin.handle.bind(plugin);
    assert.equal((await manager.handle("qwenwork", { task: "旧普通任务" })).text, "原中继回复");
    const input = { providerAid: "desktop.agentid.cn", callerAid: "caller.agentid.cn", requestId: "plain-aun-one" };
    const execution = state.contexts.aun.issueAunExecutionContext("qwenwork", input);
    const controller = new AbortController();
    const attachments = [{ kind: "file" as const, filename: "输入.txt", contentType: "text/plain", data: Buffer.from("附件原文") }];
    assert.equal((await manager.handle("qwenwork", { task: "旧普通AUN任务", sessionId: "dsh-session", signal: controller.signal, attachments, aunExecution: execution })).text, "原中继回复");
    const forwarded = state.requests[1];
    assert.equal(Object.hasOwn(forwarded, "aunExecution"), false);
    assert.equal(forwarded.task, "旧普通AUN任务"); assert.equal(forwarded.sessionId, "dsh-session"); assert.equal(forwarded.attachments, attachments);
    const chain = deriveCollaborationChain({ selfAid: input.callerAid, targetAid: input.providerAid, requestId: "chain-aun-one" });
    const chained = state.contexts.aun.issueAunExecutionContext("qwenwork", { ...input, requestId: "chain-aun-one", chain });
    await assert.rejects(manager.handle("qwenwork", { task: "可信链不得走旧relay", aunExecution: chained }), /原生协作会话/);
    await assert.rejects(state.contexts.qwenwork.callPlugin("dsh", { task: "仍禁止宿主上下文转交", aunExecution: execution }), /插件间调用不能传递 AUN 执行上下文/);
    assert.equal(state.requests.length, 2);
  } finally {
    await plugin.deactivate("stop");
    for (const id of ["dsh", "qwenwork", "aun"]) await manager.stop(id);
    await manager.logs.flush(); delete (globalThis as any)[key]; await rm(root, { recursive: true, force: true });
  }
});

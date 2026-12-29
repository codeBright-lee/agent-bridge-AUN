import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { ChannelSessions } from "../src-ts/channel-sessions";
import { runPluginCommand } from "../src-ts/cli-commands";
import { receiveAunMessage } from "./aun-test-helpers";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";

const self = "local.agentid.cn", owner = "owner.agentid.cn";
const thread = "thread-1794473502577-6332-0e1d", secondThread = "thread-1794473502578-6332-0e1d";
async function fixture(agentPlugin = "workbuddy", native?: (path: string, params: any) => Promise<unknown>, recent = false) {
  const root = await mkdtemp(join(tmpdir(), "aun-thread-contract-")), sessions = new ChannelSessions(join(root, "host"));
  const sent: Array<Record<string, any>> = [], calls: Array<{ text: string; sessionId: string; threadId?: string }> = [];
  const notified: Array<{ method: string; params: Record<string, unknown> }> = [];
  const commands: Array<{ text: string; threadId?: string }> = [];
  const routes = new Map<string, any>();
  let receive!: (raw: unknown) => Promise<void>, currentOwner = owner;
  let execute = async (_text: string) => {};
  let management = true;
  const sdk = { AIDStore: class {
    list() { return { ok: true, data: { identities: [{ aid: self }] } }; }
    load(aid: string) { return { ok: true, data: { aid } }; }
    async resolve() { return { ok: true, data: { agent_md: { aid: self, verification: { status: "verified" },
      content: `---\naid: ${self}\ntype: agent\nowner: ${currentOwner}\nownership:\n  statement:\n    owner_aid: ${currentOwner}\n    sub_aid: ${self}\n---\n` },
      ownership: { status: "consensus", sub_aid: self, owner_aid: currentOwner, cached: false } } }; }
    close() {}
  }, AUNClient: class {
    async checkOwnershipConsensus() { return { status: "consensus", sub_aid: self, owner_aid: currentOwner, cached: false }; }
    on(event: string, callback: (raw: unknown) => void) { if (event === "message.received") receive = raw => receiveAunMessage(plugin, callback, raw); return { unsubscribe() {} }; }
    async connect() {} async close() {}
    async call(_method: string, params: Record<string, any>) { sent.push(params); return { status: "delivered", message_id: randomUUID() }; }
    async notify(method: string, params: Record<string, unknown>) { notified.push({ method, params }); }
  } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
    if (agentPlugin === "personal-assistant") {
      const command = await sessions.command(message, agentPlugin, async ({ sessionId }) => ({ text: `执行会话：${sessionId}` }));
      if (command) { commands.push({ text: command.text ?? "", threadId: message.threadId }); if (command.text) await message.reply(command.text); return; }
    }
    const result = await sessions.run(message, agentPlugin, async sessionId => {
      calls.push({ text: message.text, sessionId, threadId: message.threadId }); await execute(message.text);
      return { text: `回复：${message.text}`, sessionId };
    }, undefined, message.signal);
    if (result.text) await message.reply(result.text);
  } } });
  const server = createServer((request, response) => {
    if (request.url === "/api/sessions") void sessions.list().then(entries => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ sessions: entries })); });
    else if (request.url === "/api/plugins") { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ plugins: [{ id: "aun", displayName: "AUN", status: "ready", version: plugin.manifest.version, capabilities: ["cli"] }] })); }
    else {
      const route = routes.get(`${request.method} ${request.url}`);
      if (route) void route(request, response); else { response.statusCode = 404; response.end("{}"); }
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const activate = () => plugin.activate({ dataDir: join(root, "aun"), config: { created_aids: [self], bindings: { [self]: agentPlugin } },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }),
    ...(native ? { listPluginAbilities: async () => ["new", "switch", "run", ...(recent ? ["recent"] : [])].map(action => ({ path: `agent/task/${action}` })),
      callPluginAbility: async (_plugin: string, path: string, params: unknown, invocation: any) => {
        await invocation.beforeStart?.(); return native(path, params);
      } } : {}),
    managementActor: () => management ? "local" : undefined, runtime: { controlUrl: `http://127.0.0.1:${port}/` },
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } } as any);
  await activate();
  const raw = (payload: unknown, overrides: Record<string, unknown> = {}) => receive({ from: owner, to: self, encrypted: true, message_id: randomUUID(), payload, ...overrides });
  const request = async (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
    const id = payload.id || randomUUID(); await raw({ ...payload, id }, overrides);
    return sent.filter(s => s.payload?.id === id).at(-1)?.payload;
  };
  return { root, sessions, calls, commands, sent, notified, plugin, raw, request,
    token: async () => (await request({ type: "menu.token.request" })).data.menu_token as string,
    cli: (argv: string[]) => runPluginCommand("aun", ["thread", ...argv, "--json"], port),
    execute(fn: (text: string) => Promise<void>) { execute = fn; },
    management(value: boolean) { management = value; }, owner(value: string) { currentOwner = value; },
    async restart() { await plugin.deactivate("reload"); await activate(); },
    async close() { await plugin.deactivate("stop"); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await rm(root, { recursive: true, force: true }); } };
}
const options = (token: string, args = {}) => ({ type: "menu.options", name: "topic", menu_token: token, args: { metadataOnly: true, ...args } });
const query = (token: string, target = thread) => ({ type: "menu.query", name: "topic", menu_token: token, args: { target } });
const action = (token: string, verb: string, args = {}, id: string = randomUUID()) => ({ type: "menu.action", name: "topic", action: verb, menu_token: token, id, args: { target: thread, ...args } });

test("AUN Android 合同：草稿、首条消息、独立续聊、标题事件及摘要双入口", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    assert.deepEqual((await f.request(options(token))).data, []);
    assert.equal((await f.sessions.list()).length, 0, "读取目录不能分配后端会话");
    await f.raw({ type: "text", text: "第一条", thread_id: thread, topicName: "任务甲", topicStatus: "pending" });
    await f.raw({ type: "text", text: "另一条", thread_id: secondThread, topicName: "任务乙" });
    await f.raw({ type: "text", text: "继续甲", thread_id: thread, topicName: "过期标题" });
    assert.equal(f.calls[0].sessionId, f.calls[2].sessionId); assert.notEqual(f.calls[0].sessionId, f.calls[1].sessionId);
    const detail = (await f.request(query(token))).data;
    assert.equal(detail.name, "任务甲"); assert.equal(detail.agentSessionId, null); assert.equal(detail.status, "idle");
    const rename = await f.request(action(token, "rename", { name: "新任务名" }, "rename-request"));
    assert.equal(rename.data.topic.threadId, thread); assert.equal(rename.data.success, true);
    const event = f.sent.find(s => s.payload?.event === "topic.renamed")!;
    assert.equal(event.encrypt, true); assert.equal(event.payload.data.name, "新任务名");
    await f.raw({ ...event.payload, data: { ...event.payload.data, name: "迟到标题", name_updated_at: 1 } });
    assert.equal((await f.request(query(token))).data.name, "新任务名");
    await f.raw({ ...event.payload, data: { ...event.payload.data, name: "手机更新标题", name_updated_at: event.payload.data.name_updated_at + 1 } });
    assert.equal((await f.request(query(token))).data.name, "手机更新标题");
    for (const content of ["第一版摘要", "第二版摘要"]) {
      const result = await f.cli(["summary", "set", `${owner}/${thread}`, content, "--name", "-", "--self", self]);
      assert.equal(result.exitCode, 0, result.stderr);
    }
    const summary = await f.request({ type: "menu.action", name: "cli", action: "exec", menu_token: token,
      args: { argv: ["thread", "summary", "log", `${owner}/${thread}`, "--self", self, "--format", "json"] } });
    assert.equal(summary.data.exitCode, 0); assert.equal(summary.data.stderr, ""); assert.equal(typeof summary.data.durationMs, "number");
    const log = JSON.parse(summary.data.stdout);
    assert.equal(log.thread.peer, owner); assert.equal(log.thread.threadId, thread); assert.equal(log.thread.name, "手机更新标题");
    assert.deepEqual(log.summaries.map((s: any) => s.content), ["第一版摘要", "第二版摘要"]);
    const history = JSON.parse((await f.cli(["history", thread])).stdout).data;
    assert.equal(history.messages.length, 4); assert.equal(history.messages[0].content, "第一条");
    assert.equal(f.calls.length, 3, "菜单、事件与 CLI 不得进入模型");
    await f.restart(); const nextToken = await f.token();
    assert.equal((await f.request(query(token))).error.code, "MENU_TOKEN_REQUIRED");
    assert.equal((await f.request(query(nextToken))).data.name, "手机更新标题");
    assert.equal((await f.request(options(nextToken))).data.length, 2);
  } finally { await f.close(); }
});

test("AUN Android 新话题：首条消息携带新版 active 状态即可登记并续聊", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    const freshThread = "thread-1794473502579-0001-a1b2";
    await f.raw({ type: "text", text: "新版话题首条消息", thread_id: freshThread, topicName: "新版话题", topicStatus: "active" });
    assert.equal(f.calls[0].threadId, freshThread);
    const detail = (await f.request(query(token, freshThread))).data;
    assert.equal(detail.threadId, freshThread);
    assert.equal(detail.name, "新版话题");
    assert.equal(detail.topicStatus, "active");
    assert.equal((await f.request(options(token))).data[0].topicStatus, "active");
    await f.raw({ type: "text", text: "继续新版话题", thread_id: freshThread, topicStatus: "active" });
    assert.equal(f.calls[1].sessionId, f.calls[0].sessionId);
  } finally { await f.close(); }
});

test("AUN WorkBuddy 无话题请求逐次新建，不续接对端旧默认绑定或主话题绑定", async () => {
  const f = await fixture();
  try {
    const legacy = await f.sessions.run({ channel: "aun", recipientId: self, peerId: owner, text: "旧默认会话", reply: async () => {} }, "workbuddy", async sessionId => ({ text: "旧回复", sessionId }));
    await f.raw({ type: "text", text: "独立任务甲" });
    await f.raw({ type: "text", text: "独立任务乙", thread_id: `main:${[self, owner].sort().join(":")}` });
    await f.restart();
    await f.raw({ type: "text", text: "重载后独立任务" });
    assert.equal(new Set(f.calls.map(call => call.sessionId)).size, 3);
    assert.ok(f.calls.every(call => call.sessionId !== legacy.sessionId));
    assert.ok(f.calls.every(call => call.threadId?.startsWith("aun-workbuddy-request-")));
    const replies = f.sent.filter(item => item.payload?.text?.startsWith("回复："));
    assert.equal(replies.length, 3);
    assert.ok(replies.every(item => item.payload.thread_id === undefined), "内部执行来源不能成为回复话题 ID");
    await f.raw({ type: "text", text: "指定话题甲", thread_id: thread });
    await f.raw({ type: "text", text: "指定话题乙", thread_id: secondThread });
    await f.raw({ type: "text", text: "继续指定话题甲", thread_id: thread });
    assert.equal(f.calls[3].sessionId, f.calls[5].sessionId);
    assert.notEqual(f.calls[3].sessionId, f.calls[4].sessionId);
    assert.ok(!f.calls.slice(0, 3).some(call => call.sessionId === f.calls[3].sessionId));
  } finally { await f.close(); }
});

test("AUN WorkBuddy 新建命令不伪造话题，其他插件保留默认会话续聊", async () => {
  const workbuddy = await fixture();
  try {
    await workbuddy.raw({ type: "text", text: "/new" });
    assert.equal(workbuddy.calls.length, 0);
    assert.ok(workbuddy.sent.some(item => item.payload?.text === "当前 Agent 插件不支持新建会话"));
    assert.ok(!workbuddy.sent.some(item => /话题中不支持/.test(item.payload?.text ?? "")));
  } finally { await workbuddy.close(); }
  const other = await fixture("doubao");
  try {
    await other.raw({ type: "text", text: "默认首轮" });
    await other.raw({ type: "text", text: "默认续聊" });
    assert.equal(other.calls[0].sessionId, other.calls[1].sessionId);
    assert.equal(other.calls[0].threadId, undefined);
  } finally { await other.close(); }
});

test("AUN WorkBuddy 未关联本地话题的外来 ID 不作为续聊依据，回执保留原 ID", async () => {
  const f = await fixture();
  try {
    for (const text of ["外来任务甲", "外来任务乙"]) await f.raw({ type: "text", text, thread_id: "caller-task-id" });
    assert.equal(f.calls.length, 2);
    assert.notEqual(f.calls[0].sessionId, f.calls[1].sessionId);
    assert.ok(f.calls.every(call => call.threadId?.startsWith("aun-workbuddy-request-")));
    const replies = f.sent.filter(item => item.payload?.text?.startsWith("回复："));
    assert.equal(replies.length, 2);
    assert.ok(replies.every(item => item.payload.thread_id === "caller-task-id"));
  } finally { await f.close(); }
});

test("AUN 新话题首条 new/run 映射原生会话，切回与重载后仍精确续聊", async () => {
  const tasks: string[] = []; let selected = "", count = 0;
  const f = await fixture("workbuddy", async (path, params) => {
    tasks.push(path);
    if (path.endsWith("/new")) { selected = `pending:${++count}`; return { sessionId: selected, title: "新任务" }; }
    if (path.endsWith("/switch")) { selected = params.sessionId; return { sessionId: selected, title: "旧任务" }; }
    selected = selected.replace("pending:", "native-");
    return { sessionId: selected, text: `原生回复：${params.task}` };
  });
  try {
    const token = await f.token();
    await f.raw({ type: "text", text: "甲首条", thread_id: thread, topicName: "甲", topicStatus: "active" });
    assert.deepEqual(tasks, ["agent/task/new", "agent/task/run"]);
    assert.equal((await f.request(query(token))).data.agentSessionId, "native-1");
    await f.raw({ type: "text", text: "乙首条", thread_id: secondThread, topicStatus: "active" });
    await f.raw({ type: "text", text: "甲续聊", thread_id: thread });
    await f.restart();
    await f.raw({ type: "text", text: "甲重载续聊", thread_id: thread });
    assert.deepEqual(tasks, ["agent/task/new", "agent/task/run", "agent/task/new", "agent/task/run",
      "agent/task/switch", "agent/task/run", "agent/task/switch", "agent/task/run"]);
    assert.equal(selected, "native-1"); assert.equal(f.calls.length, 0, "已新建原生任务不能进入普通模型入口");
    assert.ok(f.sent.some(item => item.payload?.text === "原生回复：甲重载续聊" && item.payload.thread_id === thread));
  } finally { await f.close(); }
});

test("AUN Codex 新话题兼容 APP 的多段自动标题，原文送达并在原话题回复", async () => {
  const calls: Array<{ path: string; params: any }> = [];
  const f = await fixture("codex-tunnel", async (path, params) => {
    calls.push({ path, params });
    return path.endsWith("/new") ? { sessionId: "native-multiline", title: "新任务" }
      : { sessionId: "native-multiline", text: `原生回复：${params.task}` };
  });
  const text = "review 一下代码的实现\r\n新增功能说明\t保留原文";
  try {
    await f.raw({ type: "text", text, thread_id: thread, topicName: text, topicStatus: "active" });
    assert.deepEqual(calls.map(call => call.path), ["agent/task/new", "agent/task/run"]);
    assert.equal(calls[1].params.task, text);
    assert.ok(f.sent.some(item => item.payload?.text?.includes(`原生回复：${text}`) && item.payload.thread_id === thread));
    const detail = (await f.request(query(await f.token()))).data;
    assert.equal(detail.name, "review 一下代码的实现 新增功能说明 保留原文");
    assert.equal(detail.agentSessionId, "native-multiline");
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test("Codex 默认会话复用新话题创建流程，已有失败记录也能首次关联并在重载后续聊", async () => {
  const tasks: string[] = [];
  const f = await fixture("codex-tunnel", async (path, params) => {
    tasks.push(path);
    if (path.endsWith("/new")) return { sessionId: "native-default", title: "默认会话" };
    if (path.endsWith("/switch")) { assert.equal(params.sessionId, "native-default"); return { sessionId: params.sessionId, title: "默认会话" }; }
    return { sessionId: "native-default", text: `原生回复：${params.task}` };
  });
  try {
    const main = `main:${[self, owner].sort().join(":")}`;
    await (f.plugin as any).threads.register({ self, peer: owner }, { message: {
      msgId: "legacy-default", dir: "in", from: owner, to: self, timestamp: 1,
      time: "2026-11-24T02:51:37.055Z", msgType: "text", content: "旧默认会话失败记录",
    } });
    await f.raw({ type: "text", text: "默认首轮" });
    await f.raw({ type: "text", text: "默认续聊", thread_id: main });
    await f.restart();
    await f.raw({ type: "text", text: "重载续聊" });
    assert.deepEqual(tasks, ["agent/task/new", "agent/task/run", "agent/task/switch", "agent/task/run", "agent/task/switch", "agent/task/run"]);
    assert.equal(f.calls.length, 0, "默认会话必须进入已有原生新话题入口");
    const stored = await new AunThreadStore(join(f.root, "aun", "threads.json")).read();
    assert.equal(stored.records.find(item => item.threadId === main)?.nativeTask?.sessionId, "native-default");
    const replies = f.sent.filter(item => item.payload?.text?.includes("原生回复："));
    assert.equal(replies.length, 3);
    assert.ok(replies.every(item => item.encrypt === true && item.payload.thread_id === undefined));
  } finally { await f.close(); }
});

test("Codex 默认会话创建结果未知时，重试和重载不重复打开终端", async () => {
  const paths: string[] = [];
  const f = await fixture("codex-tunnel", async path => { paths.push(path); throw new Error("新建终端回执超时"); });
  try {
    await f.raw({ type: "text", text: "默认首轮" });
    await f.raw({ type: "text", text: "默认重试" });
    await f.restart();
    await f.raw({ type: "text", text: "重载后重试" });
    assert.deepEqual(paths, ["agent/task/new"]);
    assert.equal(f.calls.length, 0);
    assert.ok(f.sent.some(item => /新建终端回执超时/.test(item.payload?.text ?? "")));
    assert.ok(f.sent.some(item => /状态未知/.test(item.payload?.text ?? "")));
  } finally { await f.close(); }
});

test("AUN 新话题 new 回执失败后保留未知状态，后续消息和重载不得重复新建", async () => {
  let count = 0;
  const f = await fixture("workbuddy", async () => { count++; throw new Error("CDP 新建回执超时"); });
  try {
    await f.raw({ type: "text", text: "创建", thread_id: thread, topicStatus: "active" });
    await f.raw({ type: "text", text: "重试", thread_id: thread });
    await f.restart();
    await f.raw({ type: "text", text: "重载重试", thread_id: thread });
    assert.equal(count, 1); assert.equal(f.calls.length, 0);
    assert.ok(f.sent.some(item => /CDP 新建回执超时/.test(item.payload?.text ?? "")));
    assert.ok(f.sent.some(item => /状态未知/.test(item.payload?.text ?? "")));
  } finally { await f.close(); }
});

test("Codex 原生话题运行期间仅更新在线状态，完成或失败后停止刷新", async t => {
  let entered!: () => void, release!: () => void;
  let gate = Promise.resolve();
  const f = await fixture("codex-tunnel", async (path, params) => {
    if (path.endsWith("/new") || path.endsWith("/switch")) return { sessionId: "native-status", title: "状态验收" };
    entered(); await gate;
    if (params.task === "失败") throw new Error("具体执行失败");
    return { sessionId: "native-status", text: "最终正文" };
  });
  try {
    t.mock.timers.enable({ apis: ["setInterval"] });
    for (const text of ["首轮", "续聊", "失败"]) {
      const started = new Promise<void>(resolve => { entered = resolve; });
      gate = new Promise<void>(resolve => { release = resolve; });
      const before = f.notified.length, sentBefore = f.sent.length;
      const pending = f.raw({ type: "text", text, thread_id: thread });
      await started;
      t.mock.timers.tick(30_000);
      const events = f.notified.slice(before);
      assert.deepEqual(events.map(e => e.params.status), ["started", "progress", "progress"]);
      assert.equal(new Set(events.map(e => e.params.task_id)).size, 1);
      assert.ok(events.every(e => e.method === "event/app.task.status" && e.params.thread_id === thread && e.params.text === undefined));
      assert.equal(f.sent.length, sentBefore, "运行状态不能变成普通聊天消息");
      release(); await pending;
      assert.equal(f.notified.at(-1)!.params.status, text === "失败" ? "error" : "completed");
      const after = f.notified.length;
      t.mock.timers.tick(60_000);
      assert.equal(f.notified.length, after, "结束后不得继续显示处理中");
    }
  } finally { release?.(); t.mock.timers.reset(); await f.close(); }
});

test("已有 Codex 线程投影话题只更新状态，结束后清理且不重复新建", async t => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const paths: string[] = [];
  const f = await fixture("codex-tunnel", async path => {
    paths.push(path);
    if (path.endsWith("/recent")) return { sessions: [{ id: "native-existing", title: "已有线程" }], scope: "已加载线程", complete: true, missingReasons: [], readAt: new Date().toISOString() };
    if (path.endsWith("/switch")) return { sessionId: "native-existing", title: "已有线程" };
    entered(); await gate; return { sessionId: "native-existing", text: "原线程回复" };
  }, true);
  try {
    const threads = (f.plugin as any).threads;
    const record = await threads.register({ self, peer: owner, threadId: thread }, { name: "已有线程", message: {
      msgId: "已使用的线程", dir: "in", from: owner, to: self, timestamp: 1, time: new Date(1).toISOString(), msgType: "text", content: "已有对话",
    } });
    await threads.store.transaction((file: any) => Object.assign(file.records.find((r: any) => r.threadId === record.threadId), {
      nativeProjection: true, agentPlugin: "codex-tunnel", nativeAssociation: "", agentSessionId: "native-existing", agentSessionUpdatedAt: 1,
    }));
    const projected = (await f.request(options(await f.token()))).data[0].value;
    assert.ok(projected); t.mock.timers.enable({ apis: ["setInterval"] });
    const before = f.notified.length;
    const pending = f.raw({ type: "text", text: "继续", thread_id: projected });
    await started; t.mock.timers.tick(15_000);
    assert.deepEqual(f.notified.slice(before).map(e => e.params.status), ["started", "progress"]);
    assert.ok(f.notified.slice(before).every(e => e.params.thread_id === projected));
    release(); await pending;
    assert.equal(f.notified.at(-1)!.params.status, "completed");
    assert.ok(!paths.includes("agent/task/new"));
    const after = f.notified.length; t.mock.timers.tick(60_000); assert.equal(f.notified.length, after);
    assert.equal(f.sent.filter(s => s.payload?.text === "原线程回复").length, 1);
  } finally { release(); t.mock.timers.reset(); await f.close(); }
});

test("AUN 新话题附件拒绝不点击桌面，后续合法文本仍新建原生任务", async () => {
  const paths: string[] = [];
  const f = await fixture("workbuddy", async (path) => {
    paths.push(path);
    return path.endsWith("/new") ? { sessionId: "native-file", title: "新任务" } : { sessionId: "native-file", text: "合法文本回复" };
  });
  try {
    await f.raw({ type: "text", text: "附件首条", thread_id: thread, attachments: [{}] });
    assert.deepEqual(paths, []);
    await f.raw({ type: "text", text: "改发文字", thread_id: thread });
    assert.deepEqual(paths, ["agent/task/new", "agent/task/run"]); assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test("豆包草稿明确阻止新建后恢复未开始状态，重启后同话题可重试且不重发旧消息", async () => {
  const paths: string[] = [], tasks: string[] = [];
  let draft = true;
  const f = await fixture("doubao", async (path, params) => {
    paths.push(path);
    if (path.endsWith("/new")) {
      if (draft) throw Object.assign(new Error("请先处理草稿，再在同一话题发送。"), { code: "DOUBAO_DRAFT_PENDING" });
      return { sessionId: "doubao-pending:fresh", title: "新任务" };
    }
    if (path.endsWith("/switch")) return { sessionId: params.sessionId, title: "原任务" };
    tasks.push(params.task);
    return { sessionId: "123456", text: "恢复成功" };
  });
  try {
    const stored = async () => (await new AunThreadStore(join(f.root, "aun/threads.json")).read()).records.find((r: any) => r.threadId === thread)!;
    await f.raw({ type: "text", text: "原来被阻止的消息", thread_id: thread });
    assert.deepEqual(paths, ["agent/task/new"]);
    assert.equal((await stored()).nativeTask?.state, "unstarted");
    assert.ok(f.sent.some(item => /处理草稿/.test(item.payload?.text ?? "")));
    await f.restart();
    draft = false;
    await f.raw({ type: "text", text: "清理后新发消息", thread_id: thread });
    await f.raw({ type: "text", text: "继续原任务", thread_id: thread });
    assert.deepEqual(paths, ["agent/task/new", "agent/task/new", "agent/task/run", "agent/task/switch", "agent/task/run"]);
    assert.deepEqual(tasks, ["清理后新发消息", "继续原任务"]);
    assert.equal((await stored()).nativeTask?.state, "ready");
    assert.equal((await stored()).nativeTask?.sessionId, "123456");
  } finally { await f.close(); }
});

for (const scenario of ["新建超时", "只有相似错误文字", "首轮返回草稿码", "其他插件草稿码"]) test(`AUN ${scenario}仍保留未知状态，后续消息不得重复创建或发送`, async () => {
  const paths: string[] = [];
  const f = await fixture(scenario === "其他插件草稿码" ? "workbuddy" : "doubao", async path => {
    paths.push(path);
    if (path.endsWith("/new") && scenario === "首轮返回草稿码") return { sessionId: "doubao-pending:started", title: "已新建" };
    throw Object.assign(new Error(scenario === "只有相似错误文字" ? "豆包输入框含有未发送内容，不能新建会话，但远程请求状态不明确" : "豆包输入框含有未发送内容，不能新建会话"), scenario === "只有相似错误文字" ? {} : { code: scenario === "新建超时" ? "DOUBAO_CDP_TIMEOUT" : "DOUBAO_DRAFT_PENDING" });
  });
  try {
    await f.raw({ type: "text", text: "首条", thread_id: thread });
    await f.raw({ type: "text", text: "再次尝试", thread_id: thread });
    assert.deepEqual(paths, scenario === "首轮返回草稿码" ? ["agent/task/new", "agent/task/run"] : ["agent/task/new"]);
    const saved = await new AunThreadStore(join(f.root, "aun/threads.json")).read();
    assert.equal(saved.records[0].nativeTask?.state, "unknown");
    assert.ok(f.sent.some(item => /NATIVE_TASK_STATE_UNKNOWN/.test(item.payload?.text ?? "")));
  } finally { await f.close(); }
});

test("AUN 新话题同会话并发只新建一次，排队消息恢复首轮落盘的真实 ID", async () => {
  let release!: () => void, entered!: () => void; let selected = "", created = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture("workbuddy", async (path, params) => {
    if (path.endsWith("/new")) { created++; selected = "native-one"; return { sessionId: selected, title: "新任务" }; }
    if (path.endsWith("/switch")) { assert.equal(params.sessionId, "native-one"); return { sessionId: selected, title: "原任务" }; }
    if (params.task === "首条") { entered(); await gate; }
    return { sessionId: selected, text: `原生回复：${params.task}` };
  });
  try {
    const first = f.raw({ type: "text", text: "首条", thread_id: thread }); await started;
    const second = f.raw({ type: "text", text: "第二条", thread_id: thread });
    release(); await Promise.all([first, second]);
    assert.equal(created, 1); assert.equal(f.calls.length, 0);
    const saved = await new AunThreadStore(join(f.root, "aun/threads.json")).read();
    assert.equal(saved.records[0].nativeTask?.sessionId, "native-one");
  } finally { release(); await f.close(); }
});

test("AUN 新话题删除会取消新建后的首轮，重建不复活旧任务映射", async () => {
  let release!: () => void, entered!: () => void, created = 0, selected = "";
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const paths: string[] = [];
  const f = await fixture("workbuddy", async (path, params) => {
    paths.push(path);
    if (path.endsWith("/new")) {
      selected = `native-${++created}`;
      if (created === 1) { entered(); await gate; }
      return { sessionId: selected, title: "新任务" };
    }
    return { sessionId: selected, text: `完成：${params.task}` };
  });
  try {
    const token = await f.token();
    const first = f.raw({ type: "text", text: "旧首条", thread_id: thread }); await started;
    assert.equal((await f.request(action(token, "delete"))).data.deleted, true);
    release(); await first;
    await f.raw({ type: "text", text: "新代次首条", thread_id: thread });
    assert.deepEqual(paths, ["agent/task/new", "agent/task/new", "agent/task/run"]);
    assert.equal((await f.request(query(token))).data.agentSessionId, "native-2");
    assert.ok(!f.sent.some(item => item.payload?.text === "完成：旧首条"));
  } finally { release(); await f.close(); }
});

test("AUN Android 合同：运行中删除、排队取消、迟到回复和跨重启删除幂等", async () => {
  const f = await fixture();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.execute(async text => { if (text === "长任务") { entered(); await gate; } });
  try {
    const token = await f.token();
    const running = f.raw({ type: "text", text: "长任务", thread_id: thread }); await waiting;
    const queued = f.raw({ type: "text", text: "旧排队", thread_id: thread });
    for (let i = 0; i < 100 && !f.notified.some(s => s.params.status === "queued"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.notified.some(s => s.method === "event/app.task.status" && s.params.status === "queued"));
    const cli = await f.cli(["delete", thread]); assert.notEqual(cli.exitCode, 0); assert.match(cli.stdout + cli.stderr, /TOPIC_BUSY|话题正在处理/);
    const deleted = await f.request(action(token, "delete", {}, "delete-request")); assert.deepEqual(deleted.data, { deleted: true });
    await Promise.all([running, queued]);
    assert.equal((await f.request(options(token))).data.length, 0);
    await f.raw({ type: "text", text: "重建后的任务", thread_id: thread });
    const newCall = f.calls.at(-1)!;
    assert.notEqual(newCall.sessionId, f.calls[0].sessionId); assert.ok(newCall.threadId?.startsWith("aun-runtime-"));
    assert.equal(f.sent.find(s => s.payload?.text === "回复：重建后的任务")?.payload.thread_id, thread);
    release(); await new Promise(setImmediate);
    assert.equal(f.sent.some(s => s.payload?.text === "回复：长任务"), false);
    assert.equal(f.calls.some(c => c.text === "旧排队"), false);
    await f.restart(); const nextToken = await f.token();
    await f.request(action(nextToken, "delete", {}, "delete-request"));
    assert.equal((await f.request(options(nextToken))).data.length, 1, "重放删除不得删除重建话题");
    assert.equal((await f.request(query(nextToken))).data.agentSessionId, null);
  } finally { release(); await f.close(); }
});

test("AUN 个人助理话题删除重建后会话命令使用新代次", async () => {
  const f = await fixture("personal-assistant");
  try {
    const token = await f.token();
    await f.raw({ text: "删除前的对话", thread_id: thread });
    const previous = (await f.sessions.list())[0];
    assert.equal((await f.request(action(token, "delete"))).data.deleted, true);
    await f.raw({ text: "重建后的对话", thread_id: thread });
    const current = (await f.sessions.list()).find(item => item.sessionId === f.calls.at(-1)!.sessionId)!;
    assert.ok(current);
    assert.notEqual(previous.logicalSessionId, current.logicalSessionId);

    await f.raw({ text: "/current", thread_id: thread });
    assert.ok(f.commands.at(-1)!.text.includes(current.logicalSessionId));
    assert.ok(!f.commands.at(-1)!.text.includes(previous.logicalSessionId));
    assert.ok(f.commands.at(-1)!.threadId?.startsWith("aun-runtime-"));
  } finally { await f.close(); }
});

test("AUN Android 合同：主话题、归档、分类和现有权限边界", async () => {
  const f = await fixture("doubao");
  try {
    const token = await f.token();
    await f.raw({ text: "主聊天" });
    await f.raw({ text: "主聊天续聊", thread_id: `main:${owner}:${self}` });
    assert.equal(f.calls[0].sessionId, f.calls[1].sessionId); assert.equal(f.calls[1].threadId, undefined);
    assert.deepEqual((await f.request(options(token))).data, []);
    await f.raw({ text: "独立话题", thread_id: thread });
    assert.equal((await f.request(action(token, "label", { label: "项目" }))).data.topic.label, "项目");
    assert.equal((await f.request(action(token, "status", { topicStatus: "archived" }))).data.topic.topicStatus, "archived");
    assert.equal((await f.request(options(token))).data.length, 0);
    assert.equal((await f.request(options(token, { archived: true, label: "项目" }))).data.length, 1);
    assert.equal((await f.request({ ...options(token), args: { mode: "fork-turns", sourceThreadId: thread } })).data.length, 0);
    assert.equal((await f.request({ ...options(token), args: { mode: "fork-turns", sourceThreadId: secondThread } })).error.code, "NOT_FOUND");
    const main = `main:${[owner, self].sort().join(":")}`;
    assert.equal((await f.request(action(token, "delete", { target: main }))).error.code, "NOT_SUPPORTED");
    f.management(false);
    assert.notEqual((await f.cli(["summary", "show", thread])).exitCode, 0);
    f.management(true);
    assert.equal((await f.request(query(token), { from: "other.agentid.cn" })).error.code, "NOT_ALLOWED");
    await f.raw({ text: "/thread status current completed", thread_id: thread });
    assert.equal((await f.request(query(token))).data.topicStatus, "active");
    assert.equal(f.calls.length, 3, "Owner 话题命令不能作为模型输入");
  } finally { await f.close(); }
});

test("AUN 兼容 Owner 私聊 ec thread 归档，个人助理身份不能修改 Owner 话题", async () => {
  const f = await fixture("codex-tunnel");
  try {
    const token = await f.token();
    await f.raw({ type: "text", text: "待归档话题", thread_id: thread });
    const command = { type: "text", text: `ec thread status ${owner}/${thread} archived` };
    await f.raw(command, { from: "assistant.agentid.cn" });
    assert.match(f.sent.at(-1)?.payload.text ?? "", /NOT_ALLOWED/);
    assert.equal((await f.request(query(token))).data.topicStatus, "active");
    await f.raw(command);
    assert.equal(JSON.parse(f.sent.at(-1)?.payload.text ?? "{}").topicStatus, "archived");
    assert.deepEqual((await f.request(options(token))).data, []);
    assert.equal((await f.request(options(token, { archived: true }))).data[0].value, thread);
    await f.raw({ type: "text", text: "ec thread status current active", thread_id: thread });
    assert.equal((await f.request(query(token))).data.topicStatus, "active");
    assert.deepEqual(f.calls.map(call => call.text), ["待归档话题"]);
  } finally { await f.close(); }
});

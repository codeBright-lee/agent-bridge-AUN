import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { ChannelSessions } from "../src-ts/channel-sessions";
import { runPluginCommand } from "../src-ts/cli-commands";
import { receiveAunMessage } from "./aun-test-helpers";

const self = "local.agentid.cn", owner = "owner.agentid.cn";
const thread = "thread-1794473502577-6332-0e1d", secondThread = "thread-1794473502578-6332-0e1d";
async function fixture(agentPlugin = "workbuddy") {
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
    for (const content of ["第一版摘要", "第二版摘要"]) {
      const result = await f.cli(["summary", "set", `${owner}/${thread}`, content, "--name", "-", "--self", self]);
      assert.equal(result.exitCode, 0, result.stderr);
    }
    const summary = await f.request({ type: "menu.action", name: "cli", action: "exec", menu_token: token,
      args: { argv: ["thread", "summary", "log", `${owner}/${thread}`, "--self", self, "--format", "json"] } });
    assert.equal(summary.data.exitCode, 0); assert.equal(summary.data.stderr, ""); assert.equal(typeof summary.data.durationMs, "number");
    const log = JSON.parse(summary.data.stdout);
    assert.equal(log.thread.peer, owner); assert.equal(log.thread.threadId, thread); assert.equal(log.thread.name, "新任务名");
    assert.deepEqual(log.summaries.map((s: any) => s.content), ["第一版摘要", "第二版摘要"]);
    const history = JSON.parse((await f.cli(["history", thread])).stdout).data;
    assert.equal(history.messages.length, 4); assert.equal(history.messages[0].content, "第一条");
    assert.equal(f.calls.length, 3, "菜单、事件与 CLI 不得进入模型");
    await f.restart(); const nextToken = await f.token();
    assert.equal((await f.request(query(token))).error.code, "MENU_TOKEN_REQUIRED");
    assert.equal((await f.request(query(nextToken))).data.name, "新任务名");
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
  const f = await fixture();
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

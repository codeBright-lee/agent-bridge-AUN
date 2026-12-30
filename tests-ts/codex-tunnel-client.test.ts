import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";

const { WebSocketServer } = require("ws");

test("会话列表保留原生状态，空闲和运行中不能混为终端存活", async t => {
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["idle", "busy"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: m.params.threadId,
      status: { type: m.params.threadId === "busy" ? "active" : "idle", activeFlags: ["waitingOnUserInput"] } } } });
  });
  assert.deepEqual((await client.loadedThreads()).map(thread => thread.status?.type), ["idle", "active"]);
});

for (const message of ["thread not loaded: expired", "thread not found: expired"]) test(`列举后退出的无关线程不阻断原会话发送：${message}`, async t => {
  let queued = 0;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["expired", "target"] } });
    if (m.method === "thread/read" && m.params.threadId === "expired") send({ id: m.id, error: { code: -32600, message } });
    else if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "target", status: { type: "idle" } } } });
    if (m.method !== "thread/queue/add") return;
    queued++;
    assert.equal(m.params.threadId, "target");
    send({ method: "item/started", params: { threadId: "target", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
    send({ method: "item/completed", params: { threadId: "target", turnId: "t", item: { type: "agentMessage", id: "a", text: "原会话继续成功" } } });
    send({ method: "turn/completed", params: { threadId: "target", turn: { id: "t", status: "completed" } } });
    send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
  });
  assert.deepEqual((await client.loadedThreads()).map(thread => thread.id), ["target"]);
  assert.equal((await client.startTurn("target", "继续")).text, "原会话继续成功");
  assert.equal(queued, 1);
});

for (const error of [
  { code: -32600, message: "permission denied" },
  { code: -32603, message: "thread store unavailable" },
]) test(`列举线程保留其它读取错误：${error.message}`, async t => {
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["target"] } });
    if (m.method === "thread/read") send({ id: m.id, error });
  });
  await assert.rejects(client.loadedThreads(), { code: `CODEX_RPC_${error.code}` });
});

test("带 Goal 的会话目录读取状态，旧版或单线程失败只标记未确认", async t => {
  const goal = (threadId: string, status: string) => ({ goal: { threadId, objective: "目标", status, tokenBudget: null, tokensUsed: 1, timeUsedSeconds: 2 } });
  const calls: string[] = [];
  const client = await server(t, (m, send) => {
    calls.push(m.method);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["active", "paused", "plain", "old", "failed"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: m.params.threadId, status: { type: "idle" } } } });
    if (m.method !== "thread/goal/get") return;
    if (m.params.threadId === "active") send({ id: m.id, result: goal("active", "active") });
    else if (m.params.threadId === "paused") send({ id: m.id, result: goal("paused", "paused") });
    else if (m.params.threadId === "plain") send({ id: m.id, result: { goal: null } });
    else if (m.params.threadId === "old") send({ id: m.id, error: { code: -32601, message: "Method not found" } });
    else send({ id: m.id, error: { code: -32000, message: "temporary failure" } });
  });
  const withoutGoal = await client.loadedThreads();
  assert.equal(calls.filter(method => method === "thread/goal/get").length, 0);
  const withGoal = await client.loadedThreads(true);
  assert.deepEqual(Object.fromEntries(withGoal.map(thread => [thread.id, thread.goalStatus])), {
    active: "active", paused: "paused", plain: "none", old: "unknown", failed: "unknown",
  });
  assert.equal(withoutGoal.length, withGoal.length);
});

test("运行中退出必须 force，强制退出只中断精确原生 turn", async t => {
  const calls: any[] = [];
  let busy = true;
  const client = await server(t, (m, send) => {
    calls.push(m);
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: m.params.threadId,
      status: { type: busy ? "active" : "idle" }, ...(m.params.includeTurns ? { turns: busy ? [{ id: "exact-turn", status: "inProgress" }] : [] } : {}) } } });
    if (m.method === "turn/interrupt") { busy = false; send({ id: m.id, result: {} }); }
  });
  await assert.rejects(client.stopThread("thread-exit", false), /CODEX_BUSY/);
  assert.equal(calls.some(call => call.method === "turn/interrupt"), false);
  assert.equal(calls.some(call => call.params?.includeTurns), false);
  await client.stopThread("thread-exit", true);
  assert.deepEqual(calls.find(call => call.method === "turn/interrupt").params, { threadId: "thread-exit", turnId: "exact-turn" });
  assert.equal(calls.some(call => ["thread/archive", "thread/resume", "thread/start"].includes(call.method)), false);
});
test("空闲会话退出兼容不支持历史读取的 Codex", async t => {
  const client = await server(t, (m, send) => {
    if (m.method !== "thread/read") return;
    if (m.params.includeTurns) send({ id: m.id, error: { code: -32601, message: "list_turns is not supported yet" } });
    else send({ id: m.id, result: { thread: { id: m.params.threadId, status: { type: "idle" } } } });
  });
  await client.stopThread("idle-thread", false);
  await client.stopThread("idle-thread", true);
});
async function server(t: any, handler: (message: any, send: (data: unknown) => void, socket: any) => void) {
  const dir = await mkdtemp(join(tmpdir(), "ct-"));
  const path = process.platform === "win32" ? `\\\\.\\pipe\\codex-test-${Date.now()}` : join(dir, "socket");
  const http = createServer(); const ws = new WebSocketServer({ server: http });
  const clients = new Set<any>();
  ws.on("connection", (socket: any) => {
    clients.add(socket);
    socket.on("message", (data: Buffer) => {
      const message = JSON.parse(data.toString());
      let responded = false;
      const send = (value: any) => { if (value.id === message.id) responded = true; socket.send(JSON.stringify(value)); };
      if (message.method === "initialize") send({ id: message.id, result: { userAgent: "test/0.170.0" } });
      else handler(message, send, socket);
      if (message.method === "thread/queue/start" && !responded) send({ id: message.id, error: { code: -32600, message: "thread already has an active or pending turn" } });
      if (message.method === "thread/queue/list" && !responded) send({ id: message.id, result: { data: [], nextCursor: null } });
      if (message.method === "thread/goal/get" && !responded) send({ id: message.id, error: { code: -32601, message: "Method not found" } });
    });
  });
  await new Promise<void>(resolve => http.listen(path, resolve));
  const client = new CodexAppServerClient({ socketPath: path, timeoutMs: 500 });
  t.after(async () => { client.close(); for (const socket of clients) socket.terminate(); await new Promise<void>(resolve => http.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  return client;
}

for (const confirmed of [true, false]) test(`Codex 恢复会话后核验模型及强度再入队：${confirmed ? "确认生效" : "回读不符"}`, async t => {
  const methods: string[] = [];
  let model = "old-model", effort = "high", queued = 0;
  const client = await server(t, (message, send) => {
    methods.push(message.method);
    const reply = (result: unknown) => send({ id: message.id, result });
    const thread = () => ({ id: "model-thread", model, reasoningEffort: effort, modelProvider: "openai", status: { type: "idle" } });
    if (message.method === "thread/loaded/list") reply({ data: ["model-thread"] });
    if (message.method === "thread/read") reply({ thread: thread() });
    if (message.method === "thread/resume") { model = "old-model"; effort = "high"; reply({ thread: thread() }); }
    if (message.method === "thread/settings/update") {
      assert.deepEqual(message.params, { threadId: "model-thread", model: "new-model", effort: "low" });
      if (confirmed) { model = "new-model"; effort = "low"; }
      reply({});
    }
    if (message.method !== "thread/queue/add") return;
    queued++;
    assert.equal(model, "new-model"); assert.equal(effort, "low");
    send({ method: "item/started", params: { threadId: "model-thread", turnId: "model-turn", item: { type: "userMessage", clientId: message.params.clientUserMessageId } } });
    send({ method: "item/completed", params: { threadId: "model-thread", turnId: "model-turn", item: { type: "agentMessage", id: "answer", text: "切换成功" } } });
    send({ method: "turn/completed", params: { threadId: "model-thread", turn: { id: "model-turn", status: "completed" } } });
    reply({ queuedSubmission: { id: "model-queue" } });
  });
  const result = client.startTurn("model-thread", "普通文本验证", undefined, undefined, 1000, [], { provider: "openai", model: "new-model", effort: "low" });
  if (confirmed) {
    assert.equal((await result).text, "切换成功");
    assert.ok(methods.indexOf("thread/settings/update") > methods.indexOf("thread/resume"));
    assert.equal(queued, 1);
  } else { await assert.rejects(result, /模型设置未确认生效/); assert.equal(queued, 0); }
});

test("旧版 Codex 缺少服务商目录时保留当前模型目录，读取失败不返回空成功", async t => {
  let catalogFails = false;
  const client = await server(t, (message, send) => {
    if (message.method === "config/read") send({ id: message.id, result: { config: { model: "example", model_provider: "openai", model_reasoning_effort: "high" } } });
    if (message.method === "modelProvider/list") send({ id: message.id, error: { code: -32601, message: "Method not found" } });
    if (message.method === "model/list") send(catalogFails ? { id: message.id, error: { code: -32603, message: "Catalog unavailable" } }
      : { id: message.id, result: { data: [{ model: "example", displayName: "示例模型", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] } });
  });
  await client.connect();
  const snapshot = await client.modelSnapshot(true, AbortSignal.timeout(2000));
  assert.equal(snapshot.model, "example"); assert.equal(snapshot.models.length, 1);
  catalogFails = true;
  await assert.rejects(client.modelSnapshot(true, AbortSignal.timeout(2000)), { code: "CODEX_RPC_-32603" });
});

test("Codex 图片通过原生 localImage 入队，正文与图片保持在同一条消息", async t => {
  let queued: any;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["image-thread"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "image-thread", status: { type: "idle" } } } });
    if (m.method !== "thread/queue/add") return;
    queued = m.params;
    send({ method: "item/started", params: { threadId: "image-thread", turnId: "image-turn", item: { type: "userMessage", id: "u", clientId: m.params.clientUserMessageId } } });
    send({ method: "item/completed", params: { threadId: "image-thread", turnId: "image-turn", item: { type: "agentMessage", id: "a", text: "读图成功" } } });
    send({ method: "turn/completed", params: { threadId: "image-thread", turn: { id: "image-turn", status: "completed" } } });
    send({ id: m.id, result: { queuedSubmission: { id: "image-queue" } } });
  });
  const reply = await (client.startTurn as Function).call(client, "image-thread", "看图", undefined, undefined, 500, ["/tmp/图片.png"]);
  assert.equal(reply.text, "读图成功");
  assert.deepEqual(queued.input, [{ type: "text", text: "看图", textElements: [] }, { type: "localImage", path: "/tmp/图片.png" }]);
});

test("Codex 等待用户文字选择时不吞掉图片，也不提前提交选择", async t => {
  let answered = false;
  const client = await server(t, (m, send, socket) => {
    if (m.id === "question-image") { answered = true; return; }
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["image-wait"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "image-wait", status: { type: "idle" } } } });
    if (m.method !== "thread/queue/add") return;
    send({ id: m.id, result: { queuedSubmission: { id: "queue" } } });
    send({ method: "item/started", params: { threadId: "image-wait", turnId: "turn", item: { type: "userMessage", id: "u", clientId: m.params.clientUserMessageId } } });
    socket.send(JSON.stringify({ id: "question-image", method: "item/tool/requestUserInput", params: { threadId: "image-wait", turnId: "turn", itemId: "question", questions: [{ id: "q", header: "选择", question: "请选择", options: [{ label: "继续", description: "继续处理" }], isOther: false, isSecret: false }] } }));
  });
  assert.equal((await client.startTurn("image-wait", "提问")).status, "waitingForInput");
  await assert.rejects(client.startTurn("image-wait", "1", undefined, undefined, 500, ["/tmp/a.png"]), { code: "CODEX_IMAGE_WAITING_INPUT" });
  assert.equal(answered, false);
});

test("队列消息按 clientId 关联原线程，忽略无关 turn 并读取最终正文", async t => {
  const methods: string[] = [];
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"], nextCursor: null } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", cwd: "C:/work", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/completed", params: { threadId: "other", turnId: "wrong", item: { type: "agentMessage", id: "unrelated", text: "不应返回" } } });
      send({ method: "item/started", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "userMessage", id: "u", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/reasoning/summaryTextDelta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "thinking", delta: "内部思考不回传" } });
      send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "reasoning", id: "thinking", text: "内部思考不回传" } } });
      send({ method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "a", delta: "你好" } });
      send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", id: "a", text: "你好，已完成" } } });
      send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q1", clientUserMessageId: m.params.clientUserMessageId } } });
    }
  });
  const chunks: string[] = [];
  const response = await client.startTurn("thread-1", "测试", undefined, async text => { chunks.push(text); });
  assert.equal(response.text, "你好，已完成"); assert.equal(response.turnId, "turn-1");
  assert.equal(chunks.join(""), response.text);
  assert.equal(methods.includes("turn/start"), false);
});

test("同批原生通知保留工具前后正文顺序，开始卡片不能越过进度说明", async t => {
  const seen: string[] = [];
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["ordered"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "ordered", status: { type: "idle" } } } });
    if (m.method !== "thread/queue/add") return;
    const emit = (method: string, item: any) => send({ method, params: { threadId: "ordered", turnId: "turn-ordered", item } });
    emit("item/started", { type: "userMessage", clientId: m.params.clientUserMessageId });
    emit("item/completed", { type: "agentMessage", id: "progress", text: "先核对代码" });
    emit("item/started", { type: "commandExecution", id: "tool", command: "git status", cwd: "/work" });
    emit("item/completed", { type: "commandExecution", id: "tool", status: "completed", exitCode: 0 });
    emit("item/completed", { type: "agentMessage", id: "final", text: "核对完成" });
    send({ method: "turn/completed", params: { threadId: "ordered", turn: { id: "turn-ordered", status: "completed" } } });
    send({ id: m.id, result: { queuedSubmission: { id: "ordered-queue" } } });
  });
  const reply = await client.startTurn("ordered", "继续", undefined, async (text, options) => { seen.push(options?.toolCall ? options.toolCall.status : text); });
  assert.deepEqual(seen, ["先核对代码", "running", "completed", "\n\n核对完成"]);
  assert.equal(reply.text, "先核对代码\n\n核对完成");
});

test("断线立即报告发送状态未知，不重复发送队列消息", async t => {
  let sends = 0;
  const client = await server(t, (m, send, socket) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") { sends++; socket.terminate(); }
  });
  await assert.rejects(client.startTurn("thread-1", "测试"), /断开|关闭|未知/);
  assert.equal(sends, 1);
});

test("中断后的旧线程恢复队首，按 clientId 等待本次任务而不串入旧回复", async t => {
  const calls: any[] = [];
  let clientId = "";
  const client = await server(t, (m, send) => {
    calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["interrupted"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "interrupted", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") {
      clientId = m.params.clientUserMessageId;
      send({ id: m.id, result: { queuedSubmission: { id: "new-queue" } } });
    }
    if (m.method === "thread/queue/start") {
      assert.deepEqual(m.params, { threadId: "interrupted" }, "恢复队首，不能越过已有请求");
      send({ method: "item/started", params: { threadId: "interrupted", turnId: "old-turn", item: { type: "userMessage", clientId: "old-client" } } });
      send({ method: "item/completed", params: { threadId: "interrupted", turnId: "old-turn", item: { type: "agentMessage", id: "old", text: "旧请求的回复" } } });
      send({ method: "turn/completed", params: { threadId: "interrupted", turn: { id: "old-turn", status: "completed" } } });
      send({ id: m.id, result: { turn: { id: "old-turn", status: "inProgress" } } });
      send({ method: "item/started", params: { threadId: "interrupted", turnId: "new-turn", item: { type: "userMessage", clientId } } });
      send({ method: "item/completed", params: { threadId: "interrupted", turnId: "new-turn", item: { type: "agentMessage", id: "new", text: "原会话的新任务已完成" } } });
      send({ method: "turn/completed", params: { threadId: "interrupted", turn: { id: "new-turn", status: "completed" } } });
    }
  });
  const reply = await client.startTurn("interrupted", "继续新的任务");
  assert.equal(reply.turnId, "new-turn");
  assert.equal(reply.text, "原会话的新任务已完成");
  assert.equal(calls.filter(m => m.method === "thread/queue/add").length, 1);
  assert.equal(calls.filter(m => m.method === "thread/queue/start").length, 1);
  assert.equal(calls.some(m => ["turn/start", "turn/interrupt", "thread/start", "thread/queue/delete"].includes(m.method)), false);
});

test("恢复旧队列时即时回传工具和独立结果，真实进展延长等待且不串入本次答案", async t => {
  const seen: Array<{ text: string; options: any }> = [];
  let ownClient = "", finish!: () => void;
  const client = await server(t, (m, send) => {
    const notify = (method: string, turnId: string, item: any) => send({ method, params: { threadId: "queued", turnId, item } });
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["queued"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "queued", status: { type: "idle" } } } });
    if (m.method === "thread/queue/list") send({ id: m.id, result: { data: [{ clientUserMessageId: m.params.cursor ? "old-two" : "old-one" }], nextCursor: m.params.cursor ? null : "page-two" } });
    if (m.method === "thread/queue/add") { ownClient = m.params.clientUserMessageId; send({ id: m.id, result: { queuedSubmission: { id: "own" } } }); }
    if (m.method !== "thread/queue/start") return;
    send({ id: m.id, result: {} });
    notify("item/started", "foreign", { type: "userMessage", clientId: "not-in-queue" });
    notify("item/started", "foreign", { type: "commandExecution", id: "foreign-tool", command: "不可回传" });
    notify("item/completed", "foreign", { type: "agentMessage", id: "foreign-reply", text: "不可回传" });
    notify("item/started", "old-turn", { type: "userMessage", clientId: "old-one" });
    const tool = { type: "commandExecution", id: "shell", command: "git status", cwd: "/work" };
    notify("item/started", "old-turn", tool);
    notify("item/started", "old-turn", tool);
    setTimeout(() => notify("item/completed", "old-turn", { ...tool, status: "completed", exitCode: 0 }), 100);
    setTimeout(() => {
      notify("item/completed", "old-turn", { type: "agentMessage", id: "reply", text: "此前排队的审查结果" });
      send({ method: "turn/completed", params: { threadId: "queued", turn: { id: "old-turn", status: "completed" } } });
      notify("item/started", "old-turn-two", { type: "userMessage", clientId: "old-two" });
    }, 200);
    setTimeout(() => {
      notify("item/completed", "old-turn-two", { type: "agentMessage", id: "reply-two", text: "第二条旧任务结果" });
      send({ method: "turn/completed", params: { threadId: "queued", turn: { id: "old-turn-two", status: "completed" } } });
      finish = () => {
        notify("item/started", "own-turn", { type: "userMessage", clientId: ownClient });
        notify("item/completed", "own-turn", { type: "agentMessage", id: "own-reply", text: "本次新答案" });
        send({ method: "turn/completed", params: { threadId: "queued", turn: { id: "own-turn", status: "completed" } } });
      };
    }, 300);
  });
  const reply = await client.startTurn("queued", "继续", undefined, async (text, options) => {
    seen.push({ text, options });
    if (text.includes("第二条旧任务结果")) finish();
  }, 180);
  assert.equal(reply.text, "本次新答案");
  assert.equal(reply.turnId, "own-turn");
  assert.deepEqual(seen.filter(e => e.options?.toolCall).map(e => e.options.toolCall.status), ["running", "completed"]);
  assert.equal(JSON.parse(seen[0].options.toolCall.arguments).command, "git status");
  assert.deepEqual(seen.filter(e => e.options?.delta === false).map(e => e.text), ["原会话此前排队任务的结果：\n\n此前排队的审查结果", "原会话此前排队任务的结果：\n\n第二条旧任务结果"]);
  assert.ok(!JSON.stringify(seen).includes("不可回传"));
});

test("重连时已运行的原线程任务也回传工具，但取消只删除本次排队消息", async t => {
  const calls: any[] = [], seen: any[] = [];
  const controller = new AbortController();
  const client = await server(t, (m, send) => {
    calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["busy"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "busy", status: { type: "active" },
      ...(m.params.includeTurns ? { turns: [{ id: "running-old", status: "inProgress", items: [] }] } : {}) } } });
    if (m.method === "thread/queue/delete") send({ id: m.id, result: {} });
    if (m.method === "thread/queue/add") {
      send({ id: m.id, result: { queuedSubmission: { id: "new-only" } } });
      send({ method: "item/started", params: { threadId: "busy", turnId: "running-old", item: { id: "shell", type: "commandExecution", command: "node -v", cwd: "/work" } } });
    }
  });
  await assert.rejects(client.startTurn("busy", "新任务", controller.signal, async (_text, options) => {
    if (options?.toolCall) { seen.push(options.toolCall); controller.abort(new Error("取消新消息")); }
  }, 120), /取消新消息/);
  assert.equal(seen.length, 1);
  assert.equal(calls.some(m => m.method === "turn/interrupt"), false);
  assert.deepEqual(calls.find(m => m.method === "thread/queue/delete")?.params, { threadId: "busy", queuedSubmissionId: "new-only" });
});

test("队列自动启动与显式恢复竞争时，继续等待本次消息且不重复投递", async t => {
  let queued = 0, started = 0, clientId = "";
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["racing"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "racing", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") { queued++; clientId = m.params.clientUserMessageId; send({ id: m.id, result: { queuedSubmission: { id: "own" } } }); }
    if (m.method === "thread/queue/start") {
      started++;
      send({ id: m.id, error: { code: -32600, message: "thread already has an active or pending turn" } });
      send({ method: "item/started", params: { threadId: "racing", turnId: "own", item: { type: "userMessage", clientId } } });
      send({ method: "item/completed", params: { threadId: "racing", turnId: "own", item: { type: "agentMessage", id: "reply", text: "已自动开始" } } });
      send({ method: "turn/completed", params: { threadId: "racing", turn: { id: "own", status: "completed" } } });
    }
  });
  assert.equal((await client.startTurn("racing", "继续")).text, "已自动开始");
  assert.equal(queued, 1); assert.equal(started, 1);
});

test("旧队列任务的提问返回原话题，回答只回复原请求并继续等待本次任务", async t => {
  let ownClient = "", queued = 0;
  const client = await server(t, (m, send) => {
    const complete = (id: string, text: string) => {
      send({ method: "item/completed", params: { threadId: "ask-old", turnId: id, item: { type: "agentMessage", id: `reply-${id}`, text } } });
      send({ method: "turn/completed", params: { threadId: "ask-old", turn: { id, status: "completed" } } });
    };
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["ask-old"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "ask-old", status: { type: "idle" } } } });
    if (m.method === "thread/queue/list") send({ id: m.id, result: { data: [{ clientUserMessageId: "old" }] } });
    if (m.method === "thread/queue/add") { queued++; ownClient = m.params.clientUserMessageId; send({ id: m.id, result: { queuedSubmission: { id: "own" } } }); }
    if (m.method === "thread/queue/start") {
      send({ id: m.id, result: {} });
      send({ method: "item/started", params: { threadId: "ask-old", turnId: "old-turn", item: { type: "userMessage", clientId: "old" } } });
      send({ id: "old-question", method: "item/tool/requestUserInput", params: { threadId: "ask-old", turnId: "old-turn", questions: [{ id: "scope", question: "请选择范围", options: [{ label: "当前目录" }] }] } });
    }
    if (m.id === "old-question") {
      assert.ok(m.result.answers.scope.answers.includes("当前目录"));
      complete("old-turn", "旧任务确认完成");
      send({ method: "item/started", params: { threadId: "ask-old", turnId: "own-turn", item: { type: "userMessage", clientId: ownClient } } });
      complete("own-turn", "新任务完成");
    }
  });
  const question = await client.startTurn("ask-old", "继续");
  assert.equal(question.status, "waitingForInput");
  assert.equal(question.turnId, "old-turn");
  assert.match(question.text, /请选择范围/);
  const replies: string[] = [];
  assert.equal((await client.startTurn("ask-old", "1", undefined, async text => { replies.push(text); })).text, "新任务完成");
  assert.equal(queued, 1);
  assert.ok(replies.some(text => text.includes("旧任务确认完成")));
});

test("线程仍运行时只入队等待，不启动或中断其它原生任务", async t => {
  const calls: string[] = [];
  const client = await server(t, (m, send) => {
    calls.push(m.method);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["busy"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "busy", status: { type: "active" } } } });
    if (m.method === "thread/queue/add") {
      send({ id: m.id, result: { queuedSubmission: { id: "own" } } });
      setTimeout(() => {
        send({ method: "item/started", params: { threadId: "busy", turnId: "own", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
        send({ method: "item/completed", params: { threadId: "busy", turnId: "own", item: { type: "agentMessage", id: "reply", text: "顺序处理完成" } } });
        send({ method: "turn/completed", params: { threadId: "busy", turn: { id: "own", status: "completed" } } });
      }, 20);
    }
  });
  assert.equal((await client.startTurn("busy", "继续")).text, "顺序处理完成");
  assert.equal(calls.some(method => ["thread/queue/start", "turn/start", "turn/interrupt"].includes(method)), false);
});

test("没有目标已加载线程时不得恢复或发送", async t => {
  const methods: string[] = [];
  const client = await server(t, (m, send) => { methods.push(m.method); if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: [] } }); });
  await assert.rejects(client.startTurn("missing", "测试"), /未加载/);
  assert.deepEqual(methods.filter(x => x !== "initialized"), ["thread/loaded/list"]);
});

test("连接初始化必须校验真正的 WebSocket 握手", async t => {
  const http = createServer(); const dir = await mkdtemp(join(tmpdir(), "ct-invalid-")); const path = join(dir, "socket");
  http.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: invalid\r\n\r\n"));
  await new Promise<void>(resolve => http.listen(path, resolve));
  const client = new CodexAppServerClient({ socketPath: path, timeoutMs: 150 });
  t.after(async () => { client.close(); await new Promise<void>(resolve => http.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  await assert.rejects(client.connect(), /握手|header|accept/i);
});

test("已入队但未回包时取消等待，删除的只能是本次队列项", async t => {
  const controller = new AbortController(); const removed: string[] = [];
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") { send({ id: m.id, result: { queuedSubmission: { id: "own-queue" } } }); setTimeout(() => controller.abort(new Error("用户取消")), 10); }
    if (m.method === "thread/queue/delete") { removed.push(m.params.queuedSubmissionId); send({ id: m.id, result: { deleted: true } }); }
  });
  await assert.rejects(client.startTurn("thread-1", "测试", controller.signal), /用户取消/);
  assert.deepEqual(removed, ["own-queue"]);
});

test("任务超时保留未知状态且不会重新投递", async t => {
  let sends = 0;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["thread-1"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") { sends++; send({ id: m.id, result: { queuedSubmission: { id: "q1" } } }); }
  });
  await assert.rejects(client.startTurn("thread-1", "测试", undefined, undefined, 40), /超时.*状态未知/);
  assert.equal(sends, 1);
});

test("读取并更新原生线程工作目录后再次核对", async t => {
  const calls: any[] = [];
  let cwd = "/tmp/codex-old";
  const client = await server(t, (m, send) => {
    calls.push(m);
    if (m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "thread-1", status: { type: "idle" } }, cwd } });
    if (m.method === "thread/settings/update") { cwd = m.params.cwd; send({ id: m.id, result: {} }); }
  });
  assert.deepEqual(await client.threadSettings("thread-1"), { threadId: "thread-1", cwd: "/tmp/codex-old", busy: false });
  await client.updateThreadCwd("thread-1", "/tmp/codex-new");
  assert.deepEqual(await client.threadSettings("thread-1"), { threadId: "thread-1", cwd: "/tmp/codex-new", busy: false });
  assert.deepEqual(calls.filter(m => m.method === "thread/settings/update")[0].params, { threadId: "thread-1", cwd: "/tmp/codex-new" });
});

test("thread/start 创建并返回真实 Codex 线程", async t => {
  const methods: string[] = [];
  let params: any;
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/start") { params = m.params; send({ id: m.id, result: { thread: { id: "thread-new", cwd: "/tmp/project", name: "新话题" } } }); }
  });
  const thread = await client.startThread({ cwd: "/tmp/project", serviceName: "agent_bridge_codex_tunnel" });
  assert.deepEqual(thread, { id: "thread-new", cwd: "/tmp/project", title: "新话题" });
  assert.deepEqual(methods.filter(method => !["initialize", "initialized"].includes(method)), ["thread/start"]);
  assert.equal(params.approvalPolicy, "never");
  assert.equal(params.sandbox, "danger-full-access");
});

test("Goal 无普通聊天 turn 时仍回传正文和提问，原生回答不重复入队", async t => {
  let sendEvent!: (value: unknown) => void;
  const calls: any[] = [];
  const client = await server(t, (m, send) => {
    sendEvent = send; calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["goal-thread"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: "goal-thread" } } });
    if (m.id === "question") send({ method: "serverRequest/resolved", params: { threadId: "goal-thread", requestId: "question" } });
  });
  await client.connect();
  await client.loadedThreads();
  const baseline = client.threadEvents("goal-thread");
  sendEvent({ method: "turn/started", params: { threadId: "goal-thread", turn: { id: "goal-turn" } } });
  sendEvent({ method: "item/agentMessage/delta", params: { threadId: "goal-thread", turnId: "goal-turn", itemId: "a", delta: "正在检查" } });
  sendEvent({ method: "item/completed", params: { threadId: "goal-thread", turnId: "goal-turn", item: { type: "agentMessage", id: "a", text: "正在检查代码" } } });
  sendEvent({ method: "item/reasoning/textDelta", params: { threadId: "goal-thread", delta: "不应回传" } });
  sendEvent({ id: "question", method: "item/tool/requestUserInput", params: { threadId: "goal-thread", turnId: "goal-turn", questions: [{ id: "q", question: "请选择范围", options: [{ label: "当前目录" }] }] } });
  sendEvent({ method: "item/agentMessage/delta", params: { threadId: "other", turnId: "x", itemId: "b", delta: "其它线程" } });
  await new Promise(resolve => setTimeout(resolve, 25));
  const page = client.threadEvents("goal-thread", baseline.cursor);
  assert.equal(page.events.filter(event => event.type === "text").map(event => event.text).join(""), "正在检查代码");
  assert.match(page.events.find(event => event.type === "input")!.text, /请选择范围/);
  assert.equal(page.events.some(event => /不应回传|其它线程/.test(event.text)), false);
  const reply = await client.startTurn("goal-thread", "1");
  await client.loadedThreads();
  assert.match(reply.text, /已提交/);
  assert.deepEqual(calls.find(call => call.id === "question").result, { answers: { q: { answers: ["当前目录"] } } });
  assert.equal(calls.some(call => call.method === "thread/queue/add"), false);
  assert.throws(() => client.threadEvents("goal-thread", "失效游标"), /游标/);
});

test("thread/start 缺少线程 ID 时报告明确错误", async t => {
  const client = await server(t, (m, send) => {
    if (m.method === "thread/start") send({ id: m.id, result: { thread: {} } });
  });
  await assert.rejects(client.startThread({}), /CODEX_THREAD_CREATE_INVALID/);
});

test("App 已解决的 Goal 问题，AUN 晚到回答不能变成新任务", async t => {
  let sendEvent!: (value: unknown) => void;
  const queued: string[] = [];
  const client = await server(t, (m, send) => {
    sendEvent = send;
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["goal"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "goal", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") {
      queued.push(m.params.input[0].text);
      send({ method: "item/started", params: { threadId: "goal", turnId: "duplicate", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/completed", params: { threadId: "goal", turnId: "duplicate", item: { id: "d", type: "agentMessage", text: "错误地新增任务" } } });
      send({ method: "turn/completed", params: { threadId: "goal", turn: { id: "duplicate", status: "completed" } } });
      send({ id: m.id, result: { queuedSubmission: { id: "duplicate" } } });
    }
  });
  await client.loadedThreads(); client.threadEvents("goal");
  sendEvent({ id: "ask", method: "item/tool/requestUserInput", params: { threadId: "goal", turnId: "g", questions: [{ id: "q", question: "范围", options: [{ label: "只读" }] }] } });
  sendEvent({ method: "serverRequest/resolved", params: { threadId: "goal", requestId: "ask" } });
  sendEvent({ method: "turn/completed", params: { threadId: "goal", turn: { id: "g", status: "completed" } } });
  await new Promise(resolve => setTimeout(resolve, 25));
  const reply = await client.startTurn("goal", "1");
  assert.match(reply.text, /已.*处理|已.*回答/);
  assert.deepEqual(queued, []);
});

test("普通消息排队等待期间不能丢弃 Goal 原轮正文和提问", async t => {
  let sendEvent!: (value: unknown) => void;
  const client = await server(t, (m, send) => {
    sendEvent = send;
    if (m.method === "thread/goal/get") send({ id: m.id, result: { goal: { status: "paused" } } });
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["goal"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "goal", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/agentMessage/delta", params: { threadId: "goal", turnId: "old-goal", itemId: "g", delta: "目标仍在输出" } });
      send({ id: "ask", method: "item/tool/requestUserInput", params: { threadId: "goal", turnId: "old-goal", questions: [{ id: "q", question: "选择范围" }] } });
      send({ id: m.id, result: { queuedSubmission: { id: "queued" } } });
    }
    if (m.id === "ask") {
      send({ method: "item/started", params: { threadId: "goal", turnId: "normal", item: { type: "userMessage", clientId } } });
      send({ method: "item/completed", params: { threadId: "goal", turnId: "normal", item: { id: "n", type: "agentMessage", text: "普通消息回复" } } });
      send({ method: "turn/completed", params: { threadId: "goal", turn: { id: "normal", status: "completed" } } });
    }
    if (m.method === "thread/queue/add") clientId = m.params.clientUserMessageId;
  });
  let clientId = "";
  await client.loadedThreads(); const baseline = client.threadEvents("goal");
  const pending = client.startTurn("goal", "普通消息"); pending.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 25));
  const page = client.threadEvents("goal", baseline.cursor);
  assert.ok(page.events.some(event => event.text === "目标仍在输出"));
  assert.ok(page.events.some(event => event.type === "input" && event.text.includes("选择范围")));
  assert.match((await client.startTurn("goal", "只读")).text, /已提交/);
  assert.equal((await pending).text, "普通消息回复");
  sendEvent({ method: "item/completed", params: { threadId: "goal", turnId: "next-goal", item: { id: "g2", type: "agentMessage", text: "后续目标正文" } } });
  await client.loadedThreads();
  assert.ok(client.threadEvents("goal", page.cursor).events.some(event => event.text === "后续目标正文"));
});

for (const cached of [true, false]) test(`重载后${cached ? "已建立" : "未建立"}事件缓存的活动 Goal 不接收重复任务`, async t => {
  const calls: string[] = [];
  const client = await server(t, (m, send) => {
    calls.push(m.method);
    if (m.method === "thread/goal/get") send({ id: m.id, result: { goal: { threadId: "goal", status: "active" } } });
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["goal"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: "goal", status: { type: "idle" } } } });
    if (m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "goal" } } });
    if (m.method === "thread/queue/add") send({ id: m.id, result: { queuedSubmission: { id: "wrong-queue" } } });
  });
  await client.connect();
  if (cached) client.threadEvents("goal");
  await assert.rejects(client.startTurn("goal", "重试", undefined, undefined, 40), { code: "CODEX_GOAL_ACTIVE" });
  assert.equal(calls.includes("thread/queue/add"), false);
  assert.equal(calls.includes("thread/resume"), false);
});

for (const goalStatus of ["active", "paused"]) test(`Goal ${goalStatus} 且原生轮次仍运行时拒绝排入普通任务，避免堵住问题回答`, async t => {
  const calls: string[] = [];
  const client = await server(t, (m, send) => {
    calls.push(m.method);
    if (m.method === "thread/goal/get") send({ id: m.id, result: { goal: { threadId: "goal", status: goalStatus } } });
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["goal"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "goal", status: { type: "active" } } } });
    if (m.method === "thread/queue/add") send({ id: m.id, result: { queuedSubmission: { id: "blocked" } } });
  });
  await client.connect(); client.threadEvents("goal");
  await assert.rejects(client.startTurn("goal", "新普通任务"), /CODEX_GOAL_(?:ACTIVE|BUSY)/);
  assert.equal(calls.includes("thread/queue/add"), false);
});

test("Goal 终态页可供多个话题读取，容量只淘汰已结束的订阅", async t => {
  let sendEvent!: (value: unknown) => void;
  const client = await server(t, (m, send) => { sendEvent = send; if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: [] } }); });
  await client.loadedThreads(); const baseline = client.threadEvents("finished");
  sendEvent({ method: "item/completed", params: { threadId: "finished", turnId: "last", item: { id: "last", type: "agentMessage", text: "最终正文" } } });
  await new Promise(resolve => setTimeout(resolve, 25));
  const first = client.threadEvents("finished", baseline.cursor);
  client.releaseThreadEvents("finished");
  assert.deepEqual(client.threadEvents("finished", baseline.cursor), first);
  for (let i = 0; i < 100; i++) client.threadEvents(`active-${i}`);
  assert.throws(() => client.threadEvents("finished", baseline.cursor), { code: "CODEX_EVENTS_RESET" });
  const fresh = client.threadEvents("active-0");
  assert.throws(() => client.threadEvents("active-0", baseline.cursor), { code: "CODEX_EVENTS_RESET" });
  assert.deepEqual(client.threadEvents("active-0", fresh.cursor).events, []);
  assert.throws(() => client.threadEvents("new"), /100/);
});

test("新建空线程首轮直接入队，不能恢复尚未落盘的历史", async t => {
  const methods: string[] = [];
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "fresh" } } });
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["fresh"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: "fresh" } } });
    if (m.method === "thread/resume") send({ id: m.id, error: { code: -32600, message: "no rollout found" } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "fresh", turnId: "turn-fresh", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/completed", params: { threadId: "fresh", turnId: "turn-fresh", item: { id: "a", type: "agentMessage", text: "首轮成功" } } });
      send({ method: "turn/completed", params: { threadId: "fresh", turn: { id: "turn-fresh", status: "completed" } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q-fresh" } } });
    }
  });
  const thread = await client.startThread({});
  assert.equal((await client.startTurn(thread.id, "第一句话")).text, "首轮成功");
  assert.equal(methods.includes("thread/resume"), false);
});

test("旧版 Codex 缺少目录切换接口时报告具体升级原因", async t => {
  const client = await server(t, (m, send) => {
    if (m.method === "thread/settings/update") send({ id: m.id, error: { code: -32601, message: "Method not found: thread/settings/update" } });
  });
  await client.connect();
  await assert.rejects(client.updateThreadCwd("thread-1", "/tmp"), /CODEX_CD_UNSUPPORTED.*升级.*-32601/);
});

test("新话题首条目录命令读取并更新空线程，不恢复尚未落盘的历史", async t => {
  const methods: string[] = [];
  let cwd = "/tmp/old";
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/start" || m.method === "thread/read") send({ id: m.id, result: { thread: { id: "fresh", cwd, status: { type: "idle" } } } });
    if (m.method === "thread/resume") send({ id: m.id, error: { code: -32600, message: "no rollout found" } });
    if (m.method === "thread/settings/update") { cwd = m.params.cwd; send({ id: m.id, result: {} }); }
  });
  await client.startThread({});
  assert.deepEqual(await client.threadSettings("fresh"), { threadId: "fresh", cwd, busy: false });
  await client.updateThreadCwd("fresh", "/tmp/new");
  assert.equal((await client.threadSettings("fresh")).cwd, "/tmp/new");
  assert.equal(methods.includes("thread/resume"), false);
  assert.equal(methods.includes("thread/queue/add"), false);
});

test("两个 Codex 线程同时执行时各自接收回复，同线程拒绝重复执行", async t => {
  const queued = new Map<string, { id: string; clientId: string; send: (value: unknown) => void }>();
  let ready!: () => void;
  const both = new Promise<void>(resolve => { ready = resolve; });
  const client = await server(t, (m, send) => {
    const id = m.params?.threadId;
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["one", "two"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: m.params.threadId } } });
    if (m.method === "thread/queue/add") {
      queued.set(id, { id, clientId: m.params.clientUserMessageId, send });
      send({ id: m.id, result: { queuedSubmission: { id: `q-${id}` } } });
      if (queued.size === 2) ready();
    }
  });
  const first = client.startTurn("one", "一");
  const second = client.startTurn("two", "二");
  await Promise.race([both, new Promise<void>((_, reject) => setTimeout(() => reject(new Error("不同线程被串行阻塞")), 150))]);
  await assert.rejects(client.startTurn("one", "重复"), /CODEX_BUSY/);
  for (const { id, clientId, send } of [...queued.values()].reverse()) {
    send({ method: "item/started", params: { threadId: id, turnId: `t-${id}`, item: { type: "userMessage", clientId } } });
    send({ method: "item/completed", params: { threadId: id, turnId: `t-${id}`, item: { id: `a-${id}`, type: "agentMessage", text: `回复-${id}` } } });
    send({ method: "turn/completed", params: { threadId: id, turn: { id: `t-${id}`, status: "completed" } } });
  }
  assert.deepEqual((await Promise.all([first, second])).map(reply => reply.text), ["回复-one", "回复-two"]);
});

test("原生选择题先返回 AUN，编号回答继续同一任务且不重复投递", async t => {
  let queues = 0; const answers: any[] = [];
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["question"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "question" } } });
    if (m.method === "thread/queue/add") {
      queues++;
      send({ method: "item/started", params: { threadId: "question", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ id: "ask-1", method: "item/tool/requestUserInput", params: { threadId: "question", turnId: "t", questions: [{ id: "color", question: "请选择颜色", options: [{ label: "蓝色", description: "浅蓝" }, { label: "绿色", description: "浅绿" }] }] } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
    }
    if (m.id === "ask-1" && m.result) {
      answers.push(m.result);
      send({ method: "serverRequest/resolved", params: { threadId: "question", requestId: "ask-1" } });
      send({ method: "item/completed", params: { threadId: "question", turnId: "t", item: { id: "a", type: "agentMessage", text: "已选择绿色" } } });
      send({ method: "turn/completed", params: { threadId: "question", turn: { id: "t", status: "completed" } } });
    }
  });
  const prompt = await client.startTurn("question", "请询问颜色");
  assert.equal(prompt.status, "waitingForInput");
  assert.match(prompt.text, /请选择颜色/); assert.match(prompt.text, /2[.、] 绿色/);
  const invalid = await client.startTurn("question", "8");
  assert.match(invalid.text, /无效|请回复/); assert.equal(answers.length, 0);
  const result = await client.startTurn("question", "2");
  assert.equal(result.text, "已选择绿色"); assert.equal(result.turnId, "t");
  assert.deepEqual(answers, [{ answers: { color: { answers: ["绿色"] } } }]);
  assert.equal(queues, 1);
});

test("新版异步问题即时回传，答案只 steer 原轮次且保留无效答案后的问题", async t => {
  const calls: any[] = [];
  const client = await server(t, (m, send) => {
    calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["async-thread"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "async-thread", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") {
      send({ id: m.id, result: { queuedSubmission: { id: "queue" } } });
      send({ method: "item/started", params: { threadId: "async-thread", turnId: "async-turn", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/completed", params: { threadId: "async-thread", turnId: "async-turn", item: { type: "agentMessage", id: "question", delivery: "async", text: "支持范围\n- Windows\n- Windows 和 Linux", questions: [{ title: "支持范围", options: ["Windows", "Windows 和 Linux"] }] } } });
    }
    if (m.method === "turn/steer") {
      send({ id: m.id, result: { turnId: "async-turn" } });
      send({ method: "item/completed", params: { threadId: "async-thread", turnId: "async-turn", item: { type: "agentMessage", id: "final", text: "已按 Windows 和 Linux 继续" } } });
      send({ method: "turn/completed", params: { threadId: "async-thread", turn: { id: "async-turn", status: "completed" } } });
    }
  });
  const reply = await client.startTurn("async-thread", "开始");
  assert.equal(reply.status, "waitingForInput");
  assert.match(reply.text, /2\. Windows 和 Linux/);
  assert.match((await client.startTurn("async-thread", "9")).text, /无效/);
  assert.equal(calls.some(call => call.method === "turn/steer"), false);
  const baseline = client.threadEvents("async-thread");
  assert.match((await client.startTurn("async-thread", "2")).text, /已提交/);
  await client.loadedThreads();
  assert.ok(client.threadEvents("async-thread", baseline.cursor).events.some(event => event.text === "已按 Windows 和 Linux 继续"));
  const steer = calls.find(call => call.method === "turn/steer");
  assert.equal(steer.params.threadId, "async-thread");
  assert.equal(steer.params.expectedTurnId, "async-turn");
  assert.match(steer.params.input[0].text, /send_user_message_question_reply/);
  assert.match(steer.params.input[0].text, /Windows 和 Linux/);
  assert.equal(calls.filter(call => call.method === "thread/queue/add").length, 1);
});

test("异步题目附带同一消息已回传的正文时保留正文，并继续回传题目", async t => {
  let ask!: () => void;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["question-body"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "question-body", status: { type: "idle" } } } });
    if (m.method !== "thread/queue/add") return;
    send({ id: m.id, result: { queuedSubmission: { id: "queue" } } });
    send({ method: "item/started", params: { threadId: "question-body", turnId: "turn", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
    ask = () => {
      send({ method: "item/completed", params: { threadId: "question-body", turnId: "turn", item: { type: "agentMessage", id: "body", text: "已检查现有实现，可以继续。", questions: [{ title: "支持范围", options: ["Windows", "Linux"] }] } } });
      send({ method: "turn/completed", params: { threadId: "question-body", turn: { id: "turn", status: "completed" } } });
    };
    send({ method: "item/agentMessage/delta", params: { threadId: "question-body", turnId: "turn", itemId: "body", delta: "已检查现有实现，" } });
  });
  const messages: string[] = [];
  const reply = await client.startTurn("question-body", "开始", undefined, async text => { messages.push(text); if (messages.length === 1) ask(); });
  assert.equal(reply.status, "completed");
  assert.match(reply.text, /已检查现有实现，可以继续。/);
  assert.match(messages.join(""), /已检查现有实现，可以继续。[\s\S]*2\. Linux/);
  assert.equal(messages.join("").split("已检查现有实现，").length, 2);
});

test("后台异步题目附带已流式正文的后缀时，补齐正文且不重复已发送片段", async t => {
  let emit!: (value: unknown) => void;
  const client = await server(t, (m, send) => {
    emit = send;
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["question-suffix"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: "question-suffix", status: { type: "active" } } } });
  });
  await client.loadedThreads();
  const baseline = client.threadEvents("question-suffix");
  emit({ method: "item/agentMessage/delta", params: { threadId: "question-suffix", turnId: "turn", itemId: "body", delta: "已检查现有实现，" } });
  emit({ method: "item/completed", params: { threadId: "question-suffix", turnId: "turn", item: { type: "agentMessage", id: "body", text: "已检查现有实现，可以继续。", questions: [{ title: "支持范围", options: ["Windows", "Linux"] }] } } });
  await client.loadedThreads();
  const events = client.threadEvents("question-suffix", baseline.cursor).events;
  assert.equal(events.filter(event => event.type === "text").map(event => event.text).join(""), "已检查现有实现，可以继续。");
  assert.equal(events.filter(event => event.type === "input").length, 1);
  assert.match(events.find(event => event.type === "input")!.text, /2\. Linux/);
});

test("后台异步问题去重并回传 input，终端逐题回答后不重复提交", async t => {
  let emit!: (value: unknown) => void;
  const calls: any[] = [];
  const client = await server(t, (m, send) => {
    emit = send; calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["background"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: "background", status: { type: "active" } } } });
    if (m.method === "turn/steer") send({ id: m.id, result: { turnId: "background-turn" } });
  });
  await client.loadedThreads();
  const baseline = client.threadEvents("background");
  const question = { method: "item/completed", params: { threadId: "background", turnId: "background-turn", item: { type: "agentMessage", id: "question", delivery: "async", text: "", questions: [
    { title: "支持范围", options: ["Windows", "Linux"] }, { title: "补充说明", options: null },
  ] } } };
  emit(question); emit(question);
  await client.loadedThreads();
  const page = client.threadEvents("background", baseline.cursor);
  assert.equal(page.events.filter(event => event.type === "input").length, 1);
  assert.match(page.events.find(event => event.type === "input")!.text, /支持范围/);
  const answer = (index: number) => `<send_user_message_question_reply>${JSON.stringify([{ questionItemId: JSON.stringify(["request_user_input_async", "question", index]), question: "题目", answer: "终端回答" }])}</send_user_message_question_reply>`;
  emit({ method: "item/started", params: { threadId: "background", turnId: "background-turn", item: { type: "userMessage", id: "terminal-answer", content: [{ type: "text", text: answer(0) }] } } });
  await client.loadedThreads();
  assert.match((await client.startTurn("background", "说明")).text, /已提交/);
  const steer = calls.filter(call => call.method === "turn/steer");
  assert.equal(steer.length, 1);
  assert.doesNotMatch(steer[0].params.input[0].text, /支持范围/);
  assert.match(steer[0].params.input[0].text, /补充说明/);
  emit(question);
  emit({ method: "turn/started", params: { threadId: "background", turn: { id: "next-turn" } } });
  emit(question);
  await client.loadedThreads();
  assert.equal(client.threadEvents("background", page.cursor).events.filter(event => event.type === "input").length, 0);
  assert.equal(calls.some(call => call.method === "thread/queue/add"), false);
});

test("异步问题的轮次已结束时晚到答案不生成新任务", async t => {
  let emit!: (value: unknown) => void;
  const calls: any[] = [];
  const client = await server(t, (m, send) => {
    emit = send; calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["ended"] } });
    if (m.method === "thread/read") send({ id: m.id, result: { thread: { id: "ended", status: { type: "idle" } } } });
  });
  await client.loadedThreads(); client.threadEvents("ended");
  emit({ method: "item/completed", params: { threadId: "ended", turnId: "turn", item: { type: "agentMessage", id: "q", delivery: "async", text: "", questions: [{ title: "继续吗", options: ["继续"] }] } } });
  emit({ method: "turn/completed", params: { threadId: "ended", turn: { id: "turn", status: "completed" } } });
  await client.loadedThreads();
  assert.match((await client.startTurn("ended", "1")).text, /已.*处理|已.*结束/);
  assert.equal(calls.some(call => ["turn/steer", "thread/queue/add"].includes(call.method)), false);
});

test("异步问题与轮次完成在同批到达时仍回传题目，不误报空答案", async t => {
  let queues = 0;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["fast"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "fast", status: { type: "idle" } } } });
    if (m.method !== "thread/queue/add") return;
    queues++;
    send({ id: m.id, result: { queuedSubmission: { id: "queue" } } });
    send({ method: "item/started", params: { threadId: "fast", turnId: "turn", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
    send({ method: "item/completed", params: { threadId: "fast", turnId: "turn", item: { type: "agentMessage", id: "q", text: "", questions: [{ title: "支持范围", options: ["Windows", "Linux"] }] } } });
    send({ method: "turn/completed", params: { threadId: "fast", turn: { id: "turn", status: "completed" } } });
  });
  const messages: string[] = [];
  const reply = await client.startTurn("fast", "开始", undefined, async text => { messages.push(text); });
  assert.equal(reply.status, "completed");
  assert.match(reply.text, /支持范围/);
  assert.match(messages.join(""), /2\. Linux/);
  assert.match((await client.startTurn("fast", "2")).text, /已.*处理|已.*结束/);
  assert.equal(queues, 1);
});

test("活动异步问题已在终端回答时只读取原任务结果，不再次 steer", async t => {
  let emit!: (value: unknown) => void;
  const calls: any[] = [];
  const client = await server(t, (m, send) => {
    emit = send; calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["desktop"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "desktop", status: { type: "idle" } } } });
    if (m.method !== "thread/queue/add") return;
    send({ id: m.id, result: { queuedSubmission: { id: "queue" } } });
    send({ method: "item/started", params: { threadId: "desktop", turnId: "turn", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
    send({ method: "item/completed", params: { threadId: "desktop", turnId: "turn", item: { type: "agentMessage", id: "q", text: "", questions: [{ title: "支持范围", options: ["Windows", "Linux"] }] } } });
  });
  await client.loadedThreads(); const baseline = client.threadEvents("desktop");
  assert.equal((await client.startTurn("desktop", "开始")).status, "waitingForInput");
  const text = `<send_user_message_question_reply>${JSON.stringify([{ questionItemId: JSON.stringify(["request_user_input_async", "q", 0]), question: "支持范围", answer: "Linux" }])}</send_user_message_question_reply>`;
  emit({ method: "item/completed", params: { threadId: "desktop", turnId: "turn", item: { type: "userMessage", id: "answer", content: [{ type: "text", text }] } } });
  emit({ method: "item/completed", params: { threadId: "desktop", turnId: "turn", item: { type: "agentMessage", id: "result", text: "终端已选择 Linux" } } });
  emit({ method: "turn/completed", params: { threadId: "desktop", turn: { id: "turn", status: "completed" } } });
  await client.loadedThreads();
  assert.ok(client.threadEvents("desktop", baseline.cursor).events.some(event => event.text.includes("终端已选择 Linux")));
  assert.match((await client.startTurn("desktop", "2")).text, /已.*处理/);
  assert.equal(calls.some(call => call.method === "turn/steer"), false);
  assert.equal(calls.filter(call => call.method === "thread/queue/add").length, 1);
});

for (const disconnected of [true, false]) test(`异步答案提交${disconnected ? "断线" : "超时"}后再次选择不重发也不新建任务，原轮结束后恢复`, async t => {
  let emit!: (value: unknown) => void;
  const calls: any[] = [];
  const client = await server(t, (m, send, socket) => {
    emit = send; calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["uncertain"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "uncertain", status: { type: "idle" } } } });
    if (m.method === "turn/steer" && disconnected) socket.terminate();
    if (m.method === "turn/steer" && !disconnected) emit({ method: "item/completed", params: { threadId: "uncertain", turnId: "turn", item: { type: "userMessage", id: "answer", content: [{ type: "text", text: `<send_user_message_question_reply>[]</send_user_message_question_reply>` }] } } });
    if (m.method === "thread/queue/add") {
      send({ id: m.id, result: { queuedSubmission: { id: "next" } } });
      send({ method: "item/started", params: { threadId: "uncertain", turnId: "next", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/completed", params: { threadId: "uncertain", turnId: "next", item: { type: "agentMessage", id: "result", text: "新任务完成" } } });
      send({ method: "turn/completed", params: { threadId: "uncertain", turn: { id: "next", status: "completed" } } });
    }
  });
  const request = client.request.bind(client);
  client.request = (method, params, timeout) => request(method, params, method === "turn/steer" ? 30 : timeout);
  await client.loadedThreads(); client.threadEvents("uncertain");
  emit({ method: "item/completed", params: { threadId: "uncertain", turnId: "turn", item: { type: "agentMessage", id: "q", text: "", questions: [{ title: "继续吗", options: ["继续"] }] } } });
  await client.loadedThreads();
  await assert.rejects(client.startTurn("uncertain", "1"), /未知/);
  await client.loadedThreads();
  emit({ method: "turn/completed", params: { threadId: "other", turn: { id: "turn", status: "completed" } } });
  await client.loadedThreads();
  await assert.rejects(client.startTurn("uncertain", "1"), { code: "CODEX_INPUT_STATE_UNKNOWN" });
  await assert.rejects(client.startTurn("uncertain", "1"), { code: "CODEX_INPUT_STATE_UNKNOWN" });
  assert.equal(calls.filter(call => call.method === "turn/steer").length, 1);
  assert.equal(calls.some(call => call.method === "thread/queue/add"), false);
  emit({ method: "turn/completed", params: { threadId: "uncertain", turn: { id: "turn", status: "completed" } } });
  await client.loadedThreads();
  if (!disconnected) assert.match((await client.startTurn("uncertain", "1")).text, /已.*处理/);
  assert.equal((await client.startTurn("uncertain", "新任务")).text, "新任务完成");
});


for (const status of ["completed", "failed", "interrupted"]) test(`异步答案断线期间原轮已${status}，重连核验精确原轮后恢复且不重发`, async t => {
  let emit!: (value: unknown) => void;
  const calls: any[] = [];
  const client = await server(t, (m, send, socket) => {
    emit = send; calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["recovered"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "recovered", status: { type: "idle" },
      ...(m.params.includeTurns ? { turns: [{ id: "original", status }] } : {}) } } });
    if (m.method === "turn/steer") socket.terminate();
    if (m.method === "thread/queue/add") {
      send({ id: m.id, result: { queuedSubmission: { id: "new" } } });
      send({ method: "item/started", params: { threadId: "recovered", turnId: "new", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/completed", params: { threadId: "recovered", turnId: "new", item: { type: "agentMessage", id: "result", text: "新任务完成" } } });
      send({ method: "turn/completed", params: { threadId: "recovered", turn: { id: "new", status: "completed" } } });
    }
  });
  await client.loadedThreads(); client.threadEvents("recovered");
  emit({ method: "item/completed", params: { threadId: "recovered", turnId: "original", item: { type: "agentMessage", id: "q", text: "", questions: [{ title: "继续吗", options: ["继续"] }] } } });
  await client.loadedThreads();
  await assert.rejects(client.startTurn("recovered", "1"), /未知/);
  // 完成发生在断线期间，不补发原轮通知，只能从原生历史核验。
  assert.match((await client.startTurn("recovered", "1")).text, /已.*处理|已.*结束/);
  assert.equal(calls.filter(call => call.method === "turn/steer").length, 1);
  assert.equal(calls.some(call => call.method === "thread/queue/add"), false);
  assert.ok(calls.some(call => call.method === "thread/read" && call.params.threadId === "recovered" && call.params.includeTurns));
  assert.equal((await client.startTurn("recovered", "新任务")).text, "新任务完成");
});

for (const uncertain of ["active", "missing", "wrongThread", "readFailed"]) test(`异步答案重连核验${uncertain}时保留未知状态，不能仅凭空闲重发`, async t => {
  let emit!: (value: unknown) => void;
  const calls: any[] = [];
  const client = await server(t, (m, send, socket) => {
    emit = send; calls.push(m);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["uncertain"] } });
    if (m.method === "thread/read") {
      if (m.params.includeTurns && uncertain === "readFailed") { send({ id: m.id, error: { code: -32601, message: "历史读取不可用" } }); return; }
      send({ id: m.id, result: { thread: { id: m.params.includeTurns && uncertain === "wrongThread" ? "other" : "uncertain", status: { type: "idle" },
        ...(m.params.includeTurns ? { turns: [{ id: uncertain === "missing" ? "other" : "original", status: uncertain === "active" ? "inProgress" : "completed" }] } : {}) } } });
    }
    if (m.method === "turn/steer") socket.terminate();
  });
  await client.loadedThreads(); client.threadEvents("uncertain");
  emit({ method: "item/completed", params: { threadId: "uncertain", turnId: "original", item: { type: "agentMessage", id: "q", text: "", questions: [{ title: "继续吗", options: ["继续"] }] } } });
  await client.loadedThreads();
  await assert.rejects(client.startTurn("uncertain", "1"), /未知/);
  for (const text of ["1", "新任务"]) await assert.rejects(client.startTurn("uncertain", text), { code: "CODEX_INPUT_STATE_UNKNOWN" });
  assert.equal(calls.filter(call => call.method === "turn/steer").length, 1);
  assert.equal(calls.some(call => call.method === "thread/queue/add"), false);
});

test("审批仅显示原生允许的选项，明确选择本会话允许后继续", async t => {
  let result: any; let queues = 0;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["approval"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "approval" } } });
    if (m.method === "thread/queue/add") {
      queues++;
      send({ method: "item/started", params: { threadId: "approval", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ id: 900, method: "item/commandExecution/requestApproval", params: { threadId: "approval", turnId: "t", command: "读取工程说明", cwd: "/tmp/project", availableDecisions: ["accept", "acceptForSession", "decline"] } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
    }
    if (m.id === 900 && m.result) {
      result = m.result;
      send({ method: "item/completed", params: { threadId: "approval", turnId: "t", item: { id: "a", type: "agentMessage", text: "完成" } } });
      send({ method: "turn/completed", params: { threadId: "approval", turn: { id: "t", status: "completed" } } });
    }
  });
  const prompt = await client.startTurn("approval", "检查说明");
  assert.match(prompt.text, /读取工程说明/); assert.match(prompt.text, /本会话/);
  assert.equal(result, undefined);
  assert.equal((await client.startTurn("approval", "2")).text, "完成");
  assert.deepEqual(result, { decision: "acceptForSession" }); assert.equal(queues, 1);
});

test("桌面已处理的选择不再提交，继续时只读取原任务；其他线程不能接收该请求", async t => {
  let sendNative!: (value: unknown) => void; let queues = 0; let responses = 0;
  const client = await server(t, (m, send) => {
    sendNative = send;
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["one", "two"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: m.params.threadId } } });
    if (!m.method && m.result) responses++;
    if (m.method === "thread/queue/add") {
      queues++;
      const threadId = m.params.threadId;
      send({ method: "item/started", params: { threadId, turnId: `t-${threadId}`, item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      if (threadId === "one") send({ id: "input", method: "item/tool/requestUserInput", params: { threadId, turnId: "t-one", questions: [{ id: "q", question: "选择测试", options: [{ label: "甲" }] }] } });
      else {
        send({ method: "item/completed", params: { threadId, turnId: "t-two", item: { type: "agentMessage", id: "a", text: "独立回复" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: "t-two", status: "completed" } } });
      }
      send({ id: m.id, result: { queuedSubmission: { id: `q-${threadId}` } } });
    }
  });
  assert.equal((await client.startTurn("one", "询问")).status, "waitingForInput");
  assert.equal((await client.startTurn("two", "第二线程")).text, "独立回复");
  sendNative({ method: "serverRequest/resolved", params: { threadId: "one", requestId: "input" } });
  sendNative({ method: "item/completed", params: { threadId: "one", turnId: "t-one", item: { id: "a", type: "agentMessage", text: "桌面已选" } } });
  sendNative({ method: "turn/completed", params: { threadId: "one", turn: { id: "t-one", status: "completed" } } });
  await new Promise(done => setTimeout(done, 10));
  assert.equal((await client.startTurn("one", "继续")).text, "桌面已选");
  assert.equal(queues, 2); assert.equal(responses, 0);
});

test("首个真实 delta 在 turn 完成之前交给回调", async t => {
  let finish!: () => void;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["stream"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "stream" } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "stream", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
      send({ method: "item/agentMessage/delta", params: { threadId: "stream", turnId: "t", itemId: "a", delta: "先收到" } });
      finish = () => send({ method: "turn/completed", params: { threadId: "stream", turn: { id: "t", status: "completed" } } });
    }
  });
  let done = false;
  const reply = await client.startTurn("stream", "开始", undefined, async text => { assert.equal(done, false); assert.equal(text, "先收到"); done = true; finish(); });
  assert.equal(reply.text, "先收到"); assert.equal(done, true);
});


for (const failed of [false, true]) test(`工具${failed ? "失败" : "完成"}事件在任务结束前回调，携带参数且隔离线程`, async t => {
  let finish!: () => void;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["tools"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "tools" } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "tools", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      const item = { id: "tool-1", type: "commandExecution", command: "git status", cwd: "/work/目录", aggregatedOutput: "私密输出" };
      send({ method: "item/started", params: { threadId: "other", turnId: "x", item } });
      send({ method: "item/started", params: { threadId: "tools", turnId: "t", item } });
      send({ method: "item/started", params: { threadId: "tools", turnId: "t", item } });
      send({ method: "item/completed", params: { threadId: "tools", turnId: "t", item: { ...item, status: failed ? "failed" : "completed", exitCode: failed ? 2 : 0 } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
      finish = () => {
        send({ method: "item/completed", params: { threadId: "tools", turnId: "t", item: { type: "agentMessage", id: "a", text: "最终正文" } } });
        send({ method: "turn/completed", params: { threadId: "tools", turn: { id: "t", status: "completed" } } });
      };
    }
  });
  const seen: any[] = [];
  const reply = await client.startTurn("tools", "检查工具", undefined, async (_text, options?: any) => {
    if (!options?.toolCall) return;
    seen.push(options.toolCall);
    if (options.toolCall.status !== "running") finish();
  }, 1000);
  assert.equal(reply.text, "最终正文");
  assert.deepEqual(seen.map(event => event.status), ["running", failed ? "failed" : "completed"]);
  assert.ok(seen.every(event => event.callId === "t:tool-1" && event.name === "shell"));
  assert.ok(seen.every(event => event.arguments.includes("git status")));
  assert.doesNotMatch(JSON.stringify(seen), /私密|private/);
});

test("Goal 工具事件保留调用参数和稳定编号，不返回思考及工具输出", async t => {
  let emit!: (value: unknown) => void;
  const client = await server(t, (m, send) => { emit = send; send({ id: m.id, result: {} }); });
  await client.connect();
  await client.request("probe", {});
  const cursor = client.threadEvents("goal").cursor;
  const tools = [
    { id: "a", type: "fileChange", changes: [{ path: "/work/a" }], status: "completed" },
    { id: "b", type: "mcpToolCall", server: "fs", tool: "read", result: { content: "私密输出" }, status: "completed" },
    { id: "c", type: "dynamicToolCall", tool: "image", success: false, status: "completed", arguments: { prompt: "生成一张图", token: "私密参数" } },
  ];
  for (const item of tools) for (const method of ["item/started", "item/completed"]) emit({ method, params: { threadId: "goal", turnId: "g", item } });
  emit({ method: "item/reasoning/textDelta", params: { threadId: "goal", delta: "私密思考" } });
  await new Promise(resolve => setTimeout(resolve, 10));
  const events: any[] = client.threadEvents("goal", cursor).events;
  assert.equal(events.length, 6);
  assert.ok(events.every(event => event.type === "tool"));
  assert.deepEqual(events.map(event => event.toolCall.callId), ["g:a", "g:a", "g:b", "g:b", "g:c", "g:c"]);
  assert.equal(events.at(-1).toolCall.status, "failed");
  assert.doesNotMatch(JSON.stringify(events), /私密|private/);
});

test("等待正文回调期间收到的工具结束状态必须回传", async t => {
  let finish!: () => void;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["tools"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "tools" } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "tools", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ method: "item/started", params: { threadId: "tools", turnId: "t", item: { id: "tool", type: "commandExecution" } } });
      send({ method: "item/agentMessage/delta", params: { threadId: "tools", turnId: "t", itemId: "a", delta: "完整正文" } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
      finish = () => {
        send({ method: "item/completed", params: { threadId: "tools", turnId: "t", item: { id: "tool", type: "commandExecution", status: "completed", exitCode: 0 } } });
        send({ method: "turn/completed", params: { threadId: "tools", turn: { id: "t", status: "completed" } } });
      };
    }
  });
  const seen: string[] = [];
  const reply = await client.startTurn("tools", "测试", undefined, async (_text, options) => {
    if (options?.toolCall) seen.push(options.toolCall.status);
    else { finish(); await new Promise(resolve => setTimeout(resolve, 20)); }
  });
  assert.equal(reply.text, "完整正文");
  assert.deepEqual(seen, ["running", "completed"]);
});

test("本轮持续流输出超过二十分钟仍等待完成，按五分钟空闲计时", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  let emit!: (value: unknown) => void;
  const client = await server(t, (m, send) => {
    emit = send;
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["stream"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "stream" } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "stream", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
      send({ method: "item/agentMessage/delta", params: { threadId: "stream", turnId: "t", itemId: "a", delta: "正文0" } });
    }
  });
  const chunks: string[] = [], startedAt = Date.now();
  const reply = await client.startTurn("stream", "长任务", undefined, async text => {
    chunks.push(text);
    t.mock.timers.tick(240_000);
    if (chunks.length === 7) emit({ method: "turn/completed", params: { threadId: "stream", turn: { id: "t", status: "completed" } } });
    else emit({ method: "item/agentMessage/delta", params: { threadId: "stream", turnId: "t", itemId: "a", delta: `正文${chunks.length}` } });
  }, 300_000);
  assert.equal(reply.text, Array.from({ length: 7 }, (_, index) => `正文${index}`).join(""));
  assert.equal(chunks.join(""), reply.text);
  assert.ok(Date.now() - startedAt > 1_200_000);
});

for (const method of ["item/reasoning/summaryTextDelta", "item/commandExecution/outputDelta"]) test(`${method} 续期本轮等待，内容不作为正文回传`, async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  let queued!: () => void;
  const enqueued = new Promise<void>(resolve => { queued = resolve; });
  let emit!: (value: unknown) => void;
  const client = await server(t, (m, send) => {
    emit = send;
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["progress"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "progress" } } });
    if (m.method === "sync") send({ id: m.id, result: {} });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "progress", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
      queued();
    }
  });
  const chunks: string[] = [];
  const waiting = client.startTurn("progress", "长任务", undefined, async text => { chunks.push(text); }, 300_000);
  const settled = waiting.then(reply => ({ reply }), error => ({ error }));
  await enqueued;
  await client.request("sync", {});
  for (let index = 0; index < 7; index++) {
    t.mock.timers.tick(240_000);
    emit({ method, params: { threadId: "progress", turnId: "t", itemId: "tool", delta: "不回传的内部进展" } });
    await client.request("sync", {});
  }
  emit({ method: "item/completed", params: { threadId: "progress", turnId: "t", item: { type: "agentMessage", id: "a", text: "完成正文" } } });
  emit({ method: "turn/completed", params: { threadId: "progress", turn: { id: "t", status: "completed" } } });
  const result = await settled;
  assert.ok("reply" in result, "内部进展应续期，不能提前超时");
  assert.equal(result.reply.text, "完成正文");
  assert.equal(chunks.join(""), "完成正文");
});

test("其它线程和同线程其它轮次的流事件不能延长本轮空闲等待", async t => {
  const timers: NodeJS.Timeout[] = [];
  t.after(() => timers.forEach(timer => clearTimeout(timer)));
  const methods: string[] = [];
  const client = await server(t, (m, send) => {
    methods.push(m.method);
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["silent"] } });
    if (m.method === "thread/read" || m.method === "thread/resume") send({ id: m.id, result: { thread: { id: "silent" } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "silent", turnId: "t", item: { type: "userMessage", clientId: m.params.clientUserMessageId } } });
      send({ id: m.id, result: { queuedSubmission: { id: "q" } } });
      for (const [threadId, turnId] of [["other", "t"], ["silent", "other"]]) {
        timers.push(setTimeout(() => send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a", delta: "无关进展" } }), 30));
      }
      timers.push(setTimeout(() => {
        send({ method: "item/completed", params: { threadId: "silent", turnId: "t", item: { type: "agentMessage", id: "a", text: "超过本轮空闲阈值才结束" } } });
        send({ method: "turn/completed", params: { threadId: "silent", turn: { id: "t", status: "completed" } } });
      }, 80));
    }
  });
  await assert.rejects(client.startTurn("silent", "等待", undefined, undefined, 60), /超时.*任务状态未知/);
  assert.equal(methods.filter(method => method === "thread/queue/add").length, 1);
  assert.equal(methods.some(method => ["turn/interrupt", "thread/queue/delete"].includes(method)), false);
});

test("普通线程持续订阅排除 AUN 本轮，保留终端输入、工具和后续回答", async t => {
  let emit!: (event: unknown) => void;
  const client = await server(t, (m, send) => {
    emit = send;
    if (m.method === "thread/goal/get") send({ id: m.id, result: { goal: null } });
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ["synced"] } });
    if (m.method === "thread/resume" || m.method === "thread/read") send({ id: m.id, result: { thread: { id: "synced", status: { type: "idle" } } } });
    if (m.method === "thread/queue/add") {
      send({ method: "item/started", params: { threadId: "synced", turnId: "aun", item: { type: "userMessage", clientId: m.params.clientUserMessageId, content: [{ type: "text", text: "AUN 输入不重复" }] } } });
      send({ method: "item/completed", params: { threadId: "synced", turnId: "aun", item: { id: "a", type: "agentMessage", text: "AUN 回答不重复" } } });
      send({ method: "turn/completed", params: { threadId: "synced", turn: { id: "aun", status: "completed" } } });
      send({ id: m.id, result: { queuedSubmission: { id: "queue" } } });
    }
  });
  await client.connect(); const baseline = client.threadEvents("synced");
  assert.equal((await client.startTurn("synced", "AUN 输入不重复")).text, "AUN 回答不重复");
  emit({ method: "turn/started", params: { threadId: "synced", turn: { id: "terminal" } } });
  const input = { threadId: "synced", turnId: "terminal", item: { id: "u", type: "userMessage", content: [{ type: "text", text: "电脑继续输入" }] } };
  emit({ method: "item/started", params: input }); emit({ method: "item/completed", params: input });
  emit({ method: "item/completed", params: { threadId: "synced", turnId: "terminal", item: { id: "t", type: "agentMessage", text: "终端的真实回答" } } });
  emit({ method: "turn/completed", params: { threadId: "synced", turn: { id: "terminal", status: "completed" } } });
  await new Promise(resolve => setTimeout(resolve, 25));
  const events = client.threadEvents("synced", baseline.cursor).events;
  assert.equal(events.filter(event => (event as any).type === "user" && event.text === "电脑继续输入").length, 1);
  assert.ok(events.some(event => event.text === "终端的真实回答"));
  assert.ok(!JSON.stringify(events).includes("不重复"));
});

test("大量已加载线程分批读取，避免目录查询瞬间压满原生 RPC", async t => {
  const ids = Array.from({ length: 138 }, (_, i) => `listed-${i}`);
  let active = 0, peak = 0;
  const client = await server(t, (m, send) => {
    if (m.method === "thread/loaded/list") send({ id: m.id, result: { data: ids } });
    if (m.method !== "thread/read") return;
    peak = Math.max(peak, ++active);
    setTimeout(() => { active--; send({ id: m.id, result: { thread: { id: m.params.threadId, status: { type: "idle" } } } }); }, 2);
  });
  assert.deepEqual((await client.loadedThreads()).map(thread => thread.id), ids);
  assert.ok(peak <= 4, `目录读取并发 ${peak} 超过 4`);
});

test("原生明确拒绝过载后退避重试，队列消息仅接收一次", async t => {
  let requests = 0, accepted = 0;
  const client = await server(t, (m, send) => {
    if (m.method !== "thread/queue/add") return;
    if (++requests < 3) { send({ id: m.id, error: { code: -32001, message: "Server overloaded; retry later." } }); return; }
    accepted++;
    send({ id: m.id, result: { queuedSubmission: { id: "overload-queue" } } });
  });
  await client.connect();
  const params = { threadId: "original", input: [{ type: "text", text: "原问题" }], clientUserMessageId: "stable-client-id" };
  assert.equal((await client.request("thread/queue/add", params)).queuedSubmission.id, "overload-queue");
  assert.equal(requests, 3);
  assert.equal(accepted, 1);
});

for (const code of [-32600, -32603]) test(`其它原生拒绝 ${code} 不自动重发`, async t => {
  let requests = 0;
  const client = await server(t, (m, send) => {
    if (m.method !== "thread/queue/add") return;
    requests++; send({ id: m.id, error: { code, message: "拒绝请求" } });
  });
  await client.connect();
  await assert.rejects(client.request("thread/queue/add", {}), { code: `CODEX_RPC_${code}` });
  assert.equal(requests, 1);
});

test("持续过载保留错误码和具体 RPC，达到重试上限后停止", async t => {
  let requests = 0;
  const client = await server(t, (m, send) => {
    if (m.method !== "thread/read") return;
    requests++; send({ id: m.id, error: { code: -32001, message: "Server overloaded; retry later." } });
  });
  await client.connect();
  await assert.rejects(client.request("thread/read", { threadId: "original" }), error => {
    assert.equal((error as any).code, "CODEX_RPC_-32001");
    assert.match((error as Error).message, /thread\/read/);
    return true;
  });
  assert.equal(requests, 4);
});

test("过载退避中取消后不再投递，原生超时仍不自动重发", async t => {
  let requests = 0;
  const controller = new AbortController();
  const client = await server(t, (m, send) => {
    if (m.method !== "thread/queue/add") return;
    requests++;
    send({ id: m.id, error: { code: -32001, message: "Server overloaded; retry later." } });
    controller.abort();
  });
  await client.connect();
  await assert.rejects(client.request("thread/queue/add", {}, 1000, controller.signal), { name: "AbortError" });
  assert.equal(requests, 1);
});

test("队列 RPC 超时保留状态未知且不重发，同一超时预算限制过载等待", async t => {
  let requests = 0;
  const client = await server(t, (m, send) => {
    if (m.method !== "thread/queue/add") return;
    requests++;
    if (m.params.overload) send({ id: m.id, error: { code: -32001, message: "Server overloaded; retry later." } });
  });
  await client.connect();
  await assert.rejects(client.request("thread/queue/add", {}, 30), { code: "CODEX_RPC_TIMEOUT" });
  assert.equal(requests, 1);
  await assert.rejects(client.request("thread/queue/add", { overload: true }, 30), { code: "CODEX_RPC_-32001" });
  assert.equal(requests, 2);
});


test("仅原生线程通知上报活动，RPC 读取回包不会续期", () => {
  const activity: string[] = [];
  const client = new CodexAppServerClient({ socketPath: "/unused", onThreadActivity: (id: string) => activity.push(id) } as any);
  const receive = (message: unknown) => (client as any).receive(message);
  receive({ id: 100, result: { thread: { id: "owned" } } });
  receive({ method: "item/reasoning/textDelta", params: { threadId: "owned", delta: "进展" } });
  receive({ method: "item/started", params: { threadId: "owned", item: { type: "userMessage" } } });
  receive({ method: "turn/completed", params: { threadId: "owned", turn: { id: "done" } } });
  receive({ method: "account/updated", params: {} });
  receive({ method: "thread/started", params: { thread: { id: "switched" } } });
  assert.deepEqual(activity, ["owned", "owned", "owned", "switched"]);
});

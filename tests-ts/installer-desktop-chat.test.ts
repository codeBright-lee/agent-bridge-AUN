import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Api, BridgeApiError, paths } from "../installer/node/common";

class ChatApi implements Api {
  bindings: Record<string, string> = { "bridge.agentid.cn": "manager", "doubao.agentid.cn": "doubao", "dsh.agentid.cn": "dsh" };
  bindingTimes: Record<string, string> = { "bridge.agentid.cn": "m1", "doubao.agentid.cn": "d1", "dsh.agentid.cn": "s1" };
  threads = new Map<string, any>();
  records = new Map<string, any>();
  sent: any[] = [];
  failure?: string;
  async request<T>(path: string): Promise<T> {
    assert.equal(path, "/api/plugins/aun/identities");
    return { bindings: this.bindings, bindingTimes: this.bindingTimes } as T;
  }
  async command<T>(argv: string[]): Promise<T> {
    const option = (name: string) => argv[argv.indexOf("--" + name) + 1];
    assert.equal(option("self"), "bridge.agentid.cn");
    if (argv[0] === "thread") {
      if (argv[1] === "list") return { data: { threads: [...this.threads.values()].filter(t => t.peer === argv[2]), hasMore: false } } as T;
      if (argv[1] === "create") {
        const data = { threadId: "thread-" + randomUUID(), name: option("name"), self: option("self"), peer: argv[2], createdAt: Date.now() };
        this.threads.set(data.threadId, data); return { data } as T;
      }
      const thread = this.threads.get(argv[2]);
      assert.ok(thread);
      return { data: { ...thread, messages: [] } } as T;
    }
    if (argv[1] === "send") {
      const data = { requestId: randomUUID(), selfAid: option("self"), peerAid: option("to"), status: "pending", payload: { type: "text", text: option("text"), thread_id: option("thread") }, createdAt: Date.now() };
      assert.equal(option("encrypt"), "yes"); assert.equal(option("wait"), "0");
      assert.equal(option("ttl"), "3600", "图片等长任务不能在三分钟后被账本提前标为未知");
      this.sent.push(data); this.records.set(data.requestId, data);
      if (this.failure === data.peerAid) throw new BridgeApiError("发送状态未知", { ...data, status: "unknown" });
      return { data: { record: data } } as T;
    }
    assert.equal(argv[1], "query");
    const record = this.records.get(argv[2]); assert.ok(record);
    return { data: { record: { ...record, status: "completed", replies: [
      { payload: { type: "text", text: "其它话题的错误回复", thread_id: "thread-" + randomUUID(), request_id: record.requestId }, receivedAt: Date.now() },
      { payload: { type: "text", text: "回复 " + record.peerAid, thread_id: record.payload.thread_id, request_id: record.requestId }, receivedAt: Date.now() },
    ] } } } as T;
  }
}
async function fixture(work: (service: any, api: ChatApi, context: any, Type: any) => Promise<void>) {
  const { DesktopChat } = require("../installer/node/desktop-chat");
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-chat-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const api = new ChatApi(); await work(new DesktopChat(api, context), api, context, DesktopChat);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("管理员聊天保留原请求的图片回包并等待正文终态，不接受其它话题附件", async () => fixture(async (service, api) => {
  const peerAid = 'doubao.agentid.cn';
  const created = await service.run('chat-create', { peerAid, name: '图片验收' });
  const threadId = created.thread.threadId, batchId = randomUUID();
  await service.run('chat-send', { targets: [{ peerAid, threadId }], batchId, text: '生成图片' });
  const original = api.command.bind(api);
  let completed = false;
  api.command = async <T>(argv: string[]): Promise<T> => {
    if (argv[0] !== 'message' || argv[1] !== 'query') return original(argv);
    const record = api.records.get(argv[2]);
    const attachment = { owner_aid: peerAid, object_key: 'shared/image/icon.png', filename: '图标.png', content_type: 'image/png' };
    return { data: { record: { ...record, status: completed ? 'completed' : 'pending', replies: [
      { payload: { type: 'image', role: 'reply', request_id: record.requestId, thread_id: 'thread-other', attachments: [attachment] } },
      { payload: { type: 'image', role: 'reply', request_id: record.requestId, thread_id: threadId, attachments: [attachment] } },
      ...(completed ? [{ payload: { type: 'text', role: 'reply', reply_state: 'completed', text: '', request_id: record.requestId, thread_id: threadId } }] : []),
    ] } } } as T;
  };
  const waiting = await service.run('chat-read', { peerAid, threadId });
  assert.equal(waiting.messages.find((m: any) => m.role === 'user').status, 'pending');
  assert.equal(waiting.messages.find((m: any) => m.role === 'user').streaming, true);
  assert.equal(waiting.messages.filter((m: any) => m.role === 'assistant').length, 1);
  assert.match(waiting.messages.find((m: any) => m.role === 'assistant').text, /!\[图标.png\]\(<https:\/\/doubao.agentid.cn\/shared\/image\/icon.png>\)/);
  completed = true;
  const done = await service.run('chat-read', { peerAid, threadId });
  assert.equal(done.messages.find((m: any) => m.role === 'user').status, 'completed');
  assert.equal(done.messages.find((m: any) => m.role === 'user').streaming, false);
  assert.equal(done.messages.filter((m: any) => m.role === 'assistant').length, 1);
}));

test("聊天仅列出当前已绑定 Agent，并为各收件人建立独立话题和历史", async () => fixture(async (service, api, context, Type) => {
  const listed = await service.run("chat-list", {});
  assert.equal(listed.bridgeAid, "bridge.agentid.cn"); assert.equal(listed.agents.length, 2);
  const targets = [];
  for (const agent of listed.agents) {
    const { thread } = await service.run("chat-create", { peerAid: agent.aid, name: "桌面测试" });
    targets.push({ peerAid: agent.aid, threadId: thread.threadId });
  }
  assert.notEqual(targets[0].threadId, targets[1].threadId);
  const input = { batchId: randomUUID(), text: "只回复测试短语", targets };
  const sent = await service.run("chat-send", input); assert.equal(sent.results.length, 2);
  assert.equal(api.sent.length, 2);
  const restarted = new Type(api, { ...context, install: join(context.install, "new-version") });
  for (const target of targets) {
    const read = await restarted.run("chat-read", target);
    assert.equal(read.pending, false);
    assert.deepEqual(read.messages.map((m: any) => m.text), [input.text, "回复 " + target.peerAid]);
    assert.equal(read.thread.peerAid, target.peerAid);
  }
}));

test("同一批次重入不会重复发送，内容变化拒绝覆盖已有发送意图", async () => fixture(async (service, api) => {
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  const input = { batchId: randomUUID(), text: "第一条", targets: [{ peerAid: thread.peerAid, threadId: thread.threadId }] };
  await Promise.all([service.run("chat-send", input), service.run("chat-send", input)]);
  await service.run("chat-send", input); assert.equal(api.sent.length, 1);
  const result = await service.run("chat-send", { ...input, text: "另一条" });
  assert.match(result.results[0].error, /批次|意图/); assert.equal(api.sent.length, 1);
}));

test("发送未知保留原请求，部分失败不丢失成功目标，刷新只查询", async () => fixture(async (service, api) => {
  const targets = [];
  for (const peerAid of ["doubao.agentid.cn", "dsh.agentid.cn"]) targets.push({ peerAid, threadId: (await service.run("chat-create", { peerAid })).thread.threadId });
  api.failure = "dsh.agentid.cn";
  const input = { batchId: randomUUID(), text: "测试", targets };
  const result = await service.run("chat-send", input);
  assert.equal(result.results[0].status, "pending"); assert.equal(result.results[1].status, "unknown");
  assert.ok(result.results[1].requestId);
  await service.run("chat-send", input);
  const read = await service.run("chat-read", targets[1]); assert.equal(read.pending, false);
  assert.ok(read.messages.some((m: any) => m.text === "回复 dsh.agentid.cn")); assert.equal(api.sent.length, 2);
}));

test("跨 Agent 话题和绑定变化拒绝发送与读取", async () => fixture(async (service, api) => {
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  await assert.rejects(service.run("chat-read", { peerAid: "dsh.agentid.cn", threadId: thread.threadId }), /话题|会话/);
  api.bindingTimes["doubao.agentid.cn"] = "rebound";
  await assert.rejects(service.run("chat-read", { peerAid: thread.peerAid, threadId: thread.threadId }), /关联|绑定/);
  const result = await service.run("chat-send", { batchId: randomUUID(), text: "测试", targets: [{ peerAid: thread.peerAid, threadId: thread.threadId }] });
  assert.match(result.results[0].error, /关联|绑定/); assert.equal(api.sent.length, 0);
}));

test("聊天输入严格限制目标、正文和未知参数", async () => fixture(async service => {
  await assert.rejects(service.run("chat-create", { peerAid: "outside.agentid.cn" }), /绑定|关联/);
  await assert.rejects(service.run("chat-list", { arbitrary: true }), /参数/);
  await assert.rejects(service.run("chat-send", { batchId: randomUUID(), text: " ", targets: [] }), /正文|目标/);
  await assert.rejects(service.run("chat-send", { batchId: "not-uuid", text: "测试", targets: [{ peerAid: "doubao.agentid.cn", threadId: ".." }] }), /批次|话题/);
}));

test("会话目录读取后续分页，较长聊天只返回 CLI 可显示的最近记录", async () => fixture(async (service, api) => {
  const original = api.command.bind(api);
  const threads = Array.from({ length: 101 }, (_, index) => ({ threadId: "thread-" + randomUUID(), peer: "doubao.agentid.cn", name: "会话 " + index, createdAt: index }));
  api.command = async <T>(argv: string[]): Promise<T> => {
    if (argv[0] === "thread" && argv[1] === "list") {
      const page = Number(argv[argv.indexOf("--page") + 1]);
      return { data: { threads: argv[2] === "doubao.agentid.cn" ? threads.slice((page - 1) * 100, page * 100) : [], hasMore: argv[2] === "doubao.agentid.cn" && page === 1 } } as T;
    }
    if (argv[0] === "thread" && argv[1] === "history") return { data: { threadId: argv[2], peer: "doubao.agentid.cn", messages: Array.from({ length: 100 }, (_, index) => ({ msgId: String(index), from: "doubao.agentid.cn", to: "bridge.agentid.cn", content: String(index) + "汉".repeat(16000), timestamp: index })) } } as T;
    return original<T>(argv);
  };
  const listed = await service.run("chat-list", {});
  assert.equal(listed.agents.find((a: any) => a.aid === "doubao.agentid.cn").threads.length, 101);
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  const read = await service.run("chat-read", { peerAid: thread.peerAid, threadId: thread.threadId });
  assert.ok(Buffer.byteLength(JSON.stringify(read)) < 900 * 1024);
  assert.equal(read.truncated, true); assert.ok(read.messages.some((m: any) => m.id === "99"));
}));


test("已认证文字回复即完成聊天等待，账本 pending 或 unknown 不改变显示结果", async () => fixture(async (service, api) => {
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  const target = { peerAid: thread.peerAid, threadId: thread.threadId }, batchId = randomUUID();
  const original = api.command.bind(api);
  api.command = async <T>(argv: string[]): Promise<T> => {
    const result: any = await original(argv);
    if (argv[0] === "message" && argv[1] === "query") result.data.record.status = "pending";
    return result as T;
  };
  await service.run("chat-send", { batchId, text: "文字测试", targets: [target] });
  const read = await service.run("chat-read", target);
  assert.equal(read.pending, false);
  assert.equal(read.messages.find((m: any) => m.id === batchId).status, "completed");
  assert.ok(read.messages.some((m: any) => m.role === "assistant"));
}));

test("发送已投递但保存失败或意图暂未写完时均返回未知，不能作为失败重试", async () => fixture(async (service, api) => {
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  const target = { peerAid: thread.peerAid, threadId: thread.threadId }, batchId = randomUUID();
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const directory = join(service.root, hash(thread.selfAid), hash(thread.peerAid), thread.threadId);
  const original = api.command.bind(api);
  api.command = async <T>(argv: string[]): Promise<T> => {
    const result = await original<T>(argv);
    if (argv[0] === "message" && argv[1] === "send") await mkdir(join(directory, batchId + ".result.json"));
    return result;
  };
  const input = { batchId, text: "仅一次", targets: [target] };
  const result = await service.run("chat-send", input);
  assert.equal(result.results[0].status, "unknown"); assert.ok(result.results[0].requestId);
  assert.equal((await service.run("chat-send", input)).results[0].status, "unknown");
  assert.equal(api.sent.length, 1);
  const partialId = randomUUID();
  await writeFile(join(directory, partialId + ".intent.json"), "{");
  assert.equal((await service.run("chat-send", { ...input, batchId: partialId })).results[0].status, "unknown");
  assert.equal(api.sent.length, 1);
}));

test("聊天按认证 chunk_id 保留相同增量正文，轮询和最终回执不重复显示", async () => fixture(async (service, api) => {
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  const target = { peerAid: thread.peerAid, threadId: thread.threadId }, batchId = randomUUID();
  await service.run("chat-send", { batchId, text: "原任务", targets: [target] });
  const record = api.sent[0]; let complete = false;
  const command = api.command.bind(api);
  api.command = async function<T>(argv: string[]): Promise<T> {
    if (argv[0] !== "message" || argv[1] !== "query") return command(argv);
    const replies = ["chunk-one", "chunk-two"].map(chunk_id => ({ payload: { type: "text", text: "重复段", role: "reply", thread_id: target.threadId, request_id: record.requestId, reply_state: "streaming", chunk_id }, receivedAt: Date.now() }));
    if (complete) replies.push({ payload: { type: "text", text: "结束", role: "reply", thread_id: target.threadId, request_id: record.requestId, reply_state: "completed", chunk_id: "chunk-final" }, receivedAt: Date.now() });
    return { data: { record: { ...record, status: complete ? "completed" : "pending", replies, response: replies.at(-1)!.payload } } } as T;
  };
  const middle = await service.run("chat-read", target);
  assert.deepEqual(middle.messages.filter((item: any) => item.role === "assistant").map((item: any) => item.text), ["重复段", "重复段"]);
  assert.equal(new Set(middle.messages.map((item: any) => item.id)).size, 3);
  complete = true;
  for (let i = 0; i < 2; i++) {
    const read = await service.run("chat-read", target);
    assert.equal(read.messages.filter((item: any) => item.role === "assistant").map((item: any) => item.text).join(""), "重复段重复段结束");
    assert.equal(read.messages.find((item: any) => item.role === "user").streaming, false);
    assert.equal(read.messages.find((item: any) => item.role === "user").streamed, true);
  }
  assert.equal(api.sent.length, 1);
}));

test("流式批次查询不等待话题历史或其它旧批次，并保留终态与绑定校验", async () => fixture(async (service, api, context, Type) => {
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  const target = { peerAid: thread.peerAid, threadId: thread.threadId }, batchId = randomUUID();
  await service.run("chat-send", { batchId: randomUUID(), text: "旧任务", targets: [target] });
  await service.run("chat-send", { batchId, text: "当前任务", targets: [target] });
  const record = api.sent[1], command = api.command.bind(api);
  let completed = false, historyCalls = 0;
  api.command = async function<T>(argv: string[]): Promise<T> {
    if (argv[0] === "thread" && argv[1] === "history") { historyCalls++; throw new Error("话题历史暂时无法返回"); }
    if (argv[0] !== "message" || argv[1] !== "query") return command(argv);
    assert.equal(argv[2], record.requestId, "不能被无关旧批次阻塞");
    return { data: { record: { ...record, status: completed ? "completed" : "pending", replies: [
      { payload: { type: "text", text: "即时正文", role: "reply", reply_state: "streaming", chunk_id: "chunk-first", thread_id: target.threadId, request_id: record.requestId }, receivedAt: Date.now() },
    ] } } } as T;
  };
  const restarted = new Type(api, context);
  const middle = await restarted.run("chat-read", { ...target, batchId });
  assert.deepEqual(middle.messages.map((m: any) => m.text), ["当前任务", "即时正文"]);
  assert.equal(middle.pending, true);
  assert.equal(middle.messages[0].streaming, true);
  completed = true;
  const done = await restarted.run("chat-read", { ...target, batchId });
  assert.equal(done.pending, false);
  assert.equal(done.messages[0].status, "completed");
  assert.equal(historyCalls, 0);
  await assert.rejects(restarted.run("chat-read", { ...target, batchId: "../其它文件" }), /批次/);
  await assert.rejects(restarted.run("chat-read", { ...target, batchId: randomUUID() }), /意图/);
  api.bindingTimes[target.peerAid] = "重新绑定";
  await assert.rejects(restarted.run("chat-read", { ...target, batchId }), /关联/);
  assert.equal(api.sent.length, 2);
}));

test("聊天确认失败后重启仍用同一响应凭证重试，接收端重复回包保持幂等", async () => fixture(async (service, api, context, Type) => {
  const { thread } = await service.run("chat-create", { peerAid: "doubao.agentid.cn" });
  const target = { peerAid: thread.peerAid, threadId: thread.threadId }, batchId = randomUUID();
  const command = api.command.bind(api); const commands: string[][] = [];
  const interaction = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", prompt: "确认？", options: [{ optionId: "native-yes", label: "开始生成" }] };
  let failFirst = true, status = "pending";
  api.command = async function<T>(argv: string[]): Promise<T> {
    if (argv[0] === "message" && argv[1] === "interaction-respond") {
      commands.push(argv); const option = (name: string) => argv[argv.indexOf("--" + name) + 1];
      const response = JSON.parse(option("response"));
      if (failFirst) { failFirst = false; throw new Error("投递前连接中断"); }
      return { data: { record: { requestId: response.responseId, selfAid: option("self"), peerAid: option("to"), status } } } as T;
    }
    const result = await command<any>(argv);
    if (argv[0] === "message" && argv[1] === "query") {
      const record = result.data.record; record.status = "pending";
      record.replies = [{ payload: { type: "text", text: "", role: "reply", reply_state: "streaming", thread_id: target.threadId, request_id: record.requestId, interaction } }];
    }
    return result;
  };
  await service.run("chat-send", { batchId, text: "原任务", targets: [target], interactionMode: "task-bound" });
  const read = await service.run("chat-read", target), original = read.messages.find((item: any) => item.id === batchId);
  assert.deepEqual(original.interaction, interaction);
  const response = { requestId: original.requestId, interactionId: interaction.interactionId, revision: interaction.revision, sessionId: interaction.sessionId, optionId: "native-yes", responseId: "response-one" };
  await assert.rejects(service.run("chat-interaction-respond", { ...target, batchId, response: { ...response, requestId: "other-request" } }), /原始|不属于/);
  await assert.rejects(service.run("chat-interaction-respond", { ...target, batchId, response }), /中断/);
  const restarted = new Type(api, context);
  for (const failedStatus of ["unknown", "failed"]) {
    status = failedStatus;
    await assert.rejects(restarted.run("chat-interaction-respond", { ...target, batchId, response }), /状态未知/);
  }
  status = "pending";
  await restarted.run("chat-interaction-respond", { ...target, batchId, response });
  await restarted.run("chat-interaction-respond", { ...target, batchId, response });
  await assert.rejects(restarted.run("chat-interaction-respond", { ...target, batchId, response: { ...response, responseId: "other-response" } }), /处理|不一致/);
  assert.equal(commands.length, 5);
  assert.deepEqual(commands.map(argv => JSON.parse(argv[argv.indexOf("--response") + 1]).responseId), Array(5).fill(response.responseId));
  assert.equal(api.sent.length, 1);
  assert.equal(commands[0].includes("--text"), false);
}));

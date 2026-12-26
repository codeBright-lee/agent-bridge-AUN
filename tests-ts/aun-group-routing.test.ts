import assert from "node:assert/strict";
import test from "node:test";
import { channelSourceKey, ChannelSessions } from "../src-ts/channel-sessions";
import { AunPlugin } from "../src-ts/plugins/aun";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("群提及遵循 SDK 策略，群命令必须结构化提及本机或全体", async () => {
  const aid = "self.agentid.cn", group = "room.agentid.cn", messages: any[] = [];
  const plugin: any = new AunPlugin({ ingress: { async publish(message) { messages.push(message); } } });
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "personal-assistant" };
  const connection = { client: {} };
  plugin.clients.set(aid, connection);
  let id = 0;
  const receive = (body: any, mode?: string) => plugin.receiveGroupMessage({
    envelope: { group_id: group, from: "sender.agentid.cn", encrypted: true }, message_id: `mention-${++id}`,
    ...(mode ? { mention_mode: mode } : {}), payload: { type: "text", text: "正文", ...body },
  }, aid, connection);
  await receive({ mentions: [{ aid }] }, "mention-only");
  await receive({ mentions: [{ scope: "all" }] }, "mention-only");
  assert.equal(messages.length, 2);
  await receive({ mentions: [{ aid: "other.agentid.cn" }] }, "mention-only");
  await receive({}, "mention-only");
  await receive({ text: `@${aid} 只有正文`, mentions: [] }, "mention-only");
  await receive({ mention_mode: "mention-only" });
  assert.equal(messages.length, 2, "未提及本机的消息不应进入模型");
  await receive({ mentions: [{ aid: "other.agentid.cn" }] }, "disabled");
  await receive({});
  assert.equal(messages.length, 4, "disabled 应保留群广播语义");
  await receive({ text: "/stop" });
  await receive({ text: "@别名 /stop", mentions: [{ aid: "other.agentid.cn" }] });
  assert.equal(messages.length, 4, "无提及或发给别人的命令不能操作本机会话");
  await receive({ text: "@自己 /status", mentions: [{ aid, display: "自己", offset: 0, length: 3 }] });
  assert.equal(messages.at(-1).text, "/status", "客户端显示标签不能遮蔽群命令");
  await receive({ text: "/status @all", mentions: [{ scope: "all" }] });
  assert.equal(messages.at(-1).text, "/status @all", "命令参数中的 @all 不能被误删");
  await receive({ text: "@自己 /name 与 @alice 协作", mentions: [{ aid, display: "自己", offset: 0, length: 3 }] });
  assert.equal(messages.at(-1).text, "/name 与 @alice 协作", "命令参数中的对方 AID 不能被误删");
  const count = messages.length;
  for (const mentions of [null, [aid], [{ aid: "all" }], [{ aid, scope: "all" }], [{ userId: aid }], [{ aid, offset: -1 }]])
    await receive({ mentions }, "disabled");
  assert.equal(messages.length, count, "非法提及字段不能伪装为合法路由");
});

test("邀请失败与群回复失败分开记录，并保留群消息和 RPC 线索", async () => {
  const aid = "self.agentid.cn", group = "room.agentid.cn";
  const logs: Array<{ message: string; fields: any }> = [], handlers = new Map<string, Function>();
  const plugin: any = new AunPlugin({ ingress: { async publish(message) { await message.reply("收到"); } } });
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "doubao" };
  plugin.context = { logger: { info(message: string, fields: any) { logs.push({ message, fields }); },
    warn(message: string, fields: any) { logs.push({ message, fields }); } } };
  const connection = { client: {
    on(name: string, handler: Function) { handlers.set(name, handler); return { unsubscribe() {} }; },
    async call(method: string) { throw new Error(method === "group.send" ? "发送失败" : "邀请查询失败"); },
  } };
  plugin.clients.set(aid, connection);
  plugin.subscribeGroups(aid, connection);
  await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  assert.ok(logs.some(row => row.message === "AUN 群邀请处理失败" && row.fields.stage === "核对群邀请"));
  handlers.get("group.message_created")!({ envelope: { group_id: group, from: "sender.agentid.cn", encrypted: true },
    message_id: "test-message", payload: { type: "text", text: "问题" } });
  await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  const failed = logs.find(row => row.message === "AUN 群回复发送失败" && row.fields.messageId === "test-message");
  assert.equal(failed?.fields.groupAid, group);
  assert.equal(failed?.fields.rpc, "group.send");
  assert.equal(failed?.fields.stage, "发送群回复");
  assert.ok(logs.some(row => row.message === "AUN 群入站回调" && row.fields.messageId === "test-message"));
  plugin.stopConnectionRecovery(connection);
});

test("群邀请独立接受，群对话按本机、群及话题隔离，不按发言人拆分", async () => {
  const aid = "self.agentid.cn", group = "room.agentid.cn", peer = "peer.agentid.cn";
  const accepted: string[] = [], messages: any[] = [], replies: any[] = [];
  const handlers = new Map<string, Function>();
  const plugin: any = new AunPlugin({ ingress: { async publish(message) { messages.push(message); } } });
  const connection = { client: {
    on(name: string, handler: Function) { handlers.set(name, handler); return { unsubscribe() { handlers.delete(name); } }; },
    group: { async acceptInvite(params: any) { accepted.push(params.invite_id); return { status: "accepted" }; } },
    async call(method: string, params: any) {
      if (method === "group.send") { replies.push(params); return { status: "sent" }; }
      if (method === "group.list_my") return { items: accepted.length ? [{ group_id: group }] : [] };
      assert.equal(method, "group.list_my_invites");
      return { items: accepted.length ? [] : [{ group_id: group, invitee_aid: aid, invite_id: "one", status: "pending" }] };
    }
  } };
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "doubao" };
  plugin.clients.set(aid, connection);
  plugin.menu = { allowsChat: async (_aid: string, sender: string) => sender !== "denied.agentid.cn" };
  plugin.subscribeGroups(aid, connection);
  await handlers.get("group.invite_received")!({ group_id: group });
  await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  assert.deepEqual(accepted, ["one"]);
  assert.equal(messages.length, 0);
  const receive = async (from: string, room: string, thread: string) => {
    await handlers.get("group.message_created")!({ envelope: { group_id: room, from, encrypted: true }, message_id: String(messages.length + 1),
      payload: { type: "text", text: "你好", mentions: [{ aid }], thread_id: thread } });
    await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  };
  await receive(peer, group, "same");
  await receive("other.agentid.cn", group, "same");
  await receive(peer, "second.agentid.cn", "same");
  await receive(peer, group, "other");
  assert.equal(messages.length, 4);
  const keys = messages.map(channelSourceKey);
  assert.equal(keys[0], keys[1]);
  assert.equal(new Set(keys).size, 3);
  assert.notEqual(keys[0], channelSourceKey({ ...messages[0], chatId: undefined }));
  await messages[0].reply("收到");
  assert.equal(replies[0].group_id, group);
  assert.equal(replies[0].payload.thread_id, "same");
  assert.equal(replies[0].payload.role, "reply");
  assert.match(messages[0].text, /peer\.agentid\.cn/);
  await receive("denied.agentid.cn", group, "same");
  assert.equal(messages.length, 4);
  const directory = await mkdtemp(join(tmpdir(), "aun-group-sessions-"));
  try {
    const first = await new ChannelSessions(directory).current(messages[0], "doubao");
    const recovered = await new ChannelSessions(directory).current(messages[1], "doubao");
    assert.equal(first.sessionId, recovered.sessionId);
    const direct = await new ChannelSessions(directory).current({ ...messages[0], chatId: undefined, peerId: peer }, "doubao");
    assert.notEqual(direct.sessionId, first.sessionId);
  } finally { await rm(directory, { recursive: true, force: true }); }
  plugin.bindings = {};
  await assert.rejects(messages[0].reply("旧任务"), /关联|绑定|失效/);
  plugin.stopConnectionRecovery(connection);
  assert.equal(handlers.size, 0);
});

test("群消息不进入私聊控制链路，同群队列串行，跨群独立，停止只影响本群", async () => {
  const aid = "self.agentid.cn", sender = "sender.agentid.cn", group = "one.agentid.cn", second = "two.agentid.cn";
  const started: string[] = [], releases = new Map<string, () => void>(), signals = new Map<string, AbortSignal>();
  const plugin: any = new AunPlugin({ ingress: { async publish(message) {
    if (message.text === "/stop") { message.cancelPending!(); return; }
    const name = message.text.includes("第一条") ? "first" : message.text.includes("第二条") ? "queued" : "parallel";
    started.push(name);
    signals.set(name, message.signal!);
    await new Promise<void>(resolve => {
      releases.set(name, resolve);
      message.signal!.addEventListener("abort", () => resolve(), { once: true });
    });
  } } });
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "personal-assistant" };
  plugin.onMessage = () => { throw new Error("群消息不得进入私聊入口"); };
  const connection = { client: { async call() { return { status: "sent" }; } } };
  plugin.clients.set(aid, connection);
  let serial = 0;
  const receive = (room: string, text: string) => plugin.receiveGroupMessage({
    envelope: { group_id: room, from: sender, encrypted: true }, message_id: `message-${++serial}`,
    payload: { type: "text", text, mentions: [{ aid }] },
  }, aid, connection) as Promise<void>;
  const next = async () => { await new Promise(resolve => setImmediate(resolve)); };
  const first = receive(group, "第一条");
  await next();
  const queued = receive(group, "第二条"), parallel = receive(second, "另一个群");
  await next();
  assert.deepEqual(started, ["first", "parallel"]);
  await receive(group, "/stop");
  await Promise.all([first, queued]);
  assert.equal(signals.get("first")?.aborted, true);
  assert.equal(signals.get("parallel")?.aborted, false);
  assert.equal(started.includes("queued"), false);
  releases.get("parallel")!();
  await parallel;
  assert.equal(plugin.pendingMessages.size, 0);
});

test("群停止会取消仍在准入检查中的旧消息", async () => {
  const aid = "self.agentid.cn", sender = "sender.agentid.cn", group = "one.agentid.cn";
  let release!: (allowed: boolean) => void;
  let firstCheck = true;
  const published: string[] = [];
  const plugin: any = new AunPlugin({ ingress: { async publish(message) {
    if (message.text === "/stop") message.cancelPending!();
    published.push(message.text);
  } } });
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "personal-assistant" };
  plugin.menu = { allowsChat: async (_aid: string, peer: string) => {
    if (peer !== "slow.agentid.cn" || !firstCheck) return true;
    firstCheck = false;
    return await new Promise<boolean>(resolve => { release = resolve; });
  } };
  const connection = { client: { async call() { return { status: "sent" }; } } };
  plugin.clients.set(aid, connection);
  const receive = (id: string, peer: string, text: string) => plugin.receiveGroupMessage({
    envelope: { group_id: group, from: peer, encrypted: true }, message_id: id, payload: { type: "text", text, mentions: [{ aid }] },
  }, aid, connection) as Promise<void>;
  const old = receive("old", "slow.agentid.cn", "旧消息");
  await new Promise(resolve => setImmediate(resolve));
  await receive("stop", sender, "/stop");
  release(true);
  await old;
  assert.deepEqual(published, ["/stop"]);
});

test("群任务取消后，等待中的准入检查不能放行迟到回复", async () => {
  const aid = "self.agentid.cn", sender = "sender.agentid.cn", group = "one.agentid.cn";
  let release!: (allowed: boolean) => void, holdReply = false;
  const messages: any[] = [], sent: unknown[] = [];
  const plugin: any = new AunPlugin({ ingress: { async publish(message) {
    if (message.text === "/stop") { message.cancelPending!(); return; }
    messages.push(message);
    await new Promise<void>(resolve => message.signal!.addEventListener("abort", () => resolve(), { once: true }));
  } } });
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "personal-assistant" };
  plugin.menu = { allowsChat: async () => holdReply
    ? await new Promise<boolean>(resolve => { release = resolve; }) : true };
  const connection = { client: { async call() { sent.push(true); return { status: "sent" }; } } };
  plugin.clients.set(aid, connection);
  const receive = (id: string, text: string) => plugin.receiveGroupMessage({
    envelope: { group_id: group, from: sender, encrypted: true }, message_id: id, payload: { type: "text", text, mentions: [{ aid }] },
  }, aid, connection) as Promise<void>;
  const old = receive("message", "问题");
  await new Promise(resolve => setImmediate(resolve));
  holdReply = true;
  const reply = messages[0].reply("迟到回复");
  await new Promise(resolve => setImmediate(resolve));
  holdReply = false;
  await receive("stop", "/stop");
  release(true);
  await assert.rejects(reply);
  await old;
  assert.deepEqual(sent, []);
});

test("连接未绑定或已停用时不路由群消息，旧绑定的回复不能写入新绑定", async () => {
  const aid = "self.agentid.cn", room = "room.agentid.cn";
  const published: any[] = [], sent: unknown[] = [];
  const plugin: any = new AunPlugin({ ingress: { async publish(message) { published.push(message); } } });
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  const connection = { client: { async call(_method: string, params: unknown) { sent.push(params); return { status: "accepted" }; } } };
  plugin.clients.set(aid, connection);
  plugin.acceptingMessages = true;
  const event = { envelope: { group_id: room, from: "sender.agentid.cn", encrypted: true },
    message_id: "message-1", payload: { type: "text", text: "群任务" } };
  await plugin.receiveGroupMessage(event, aid, connection);
  assert.equal(published.length, 0);
  plugin.bindings = { [aid]: "doubao" };
  plugin.bindingTimes = { [aid]: "first" };
  await plugin.receiveGroupMessage(event, aid, connection);
  assert.equal(published.length, 1);
  plugin.bindingTimes = { [aid]: "second" };
  await assert.rejects(published[0].reply("旧回复"), /失效/);
  plugin.acceptingMessages = false;
  await plugin.receiveGroupMessage({ ...event, message_id: "message-2" }, aid, connection);
  assert.equal(published.length, 1);
  assert.deepEqual(sent, []);
});

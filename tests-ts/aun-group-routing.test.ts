import assert from "node:assert/strict";
import test from "node:test";
import { channelSourceKey, ChannelSessions } from "../src-ts/channel-sessions";
import { AunPlugin } from "../src-ts/plugins/aun";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("AUN 在连接返回前接收群消息，连接完成后仍只派发一次", async () => {
  const aid = "self.agentid.cn", group = "room.agentid.cn", sender = "sender.agentid.cn";
  const handlers = new Map<string, (payload: unknown) => void>();
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const published: Array<string | undefined> = [];
  const groupEvent = { group_id: group, from: sender, message_id: "group-1", seq: 3,
    envelope: { group_id: group, from: sender, encrypted: true },
    mention_mode: "mention-only", payload: { type: "text", text: "不记录正文", mentions: [{ aid }] } };
  let inviteChecks = 0;
  let failConnect = false;
  class Client {
    state = "standby";
    on(name: string, handler: (payload: unknown) => void) {
      assert.ok(!handlers.has(name), `重复订阅 ${name}`);
      handlers.set(name, handler);
      return { unsubscribe() { handlers.delete(name); } };
    }
    async connect() {
      if (failConnect) throw new Error("测试连接失败");
      assert.equal(inviteChecks, 0, "连接就绪前不查询邀请");
      this.state = "ready";
      handlers.get("state_change")?.({ state: this.state });
      handlers.get("group.message_created")?.(groupEvent);
      handlers.get("group.message_created")?.({ ...groupEvent, message_id: "group-2", seq: 4, envelope: undefined });
      handlers.get("group.message_undecryptable")?.({ ...groupEvent, message_id: "group-3", seq: 5, _decrypt_error: "不记录解密错误原文" });
      await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
      assert.deepEqual(published, ["group-1"]);
    }
    async call(method: string) {
      if (method === "group.list_my") return { items: [] };
      assert.equal(method, "group.list_my_invites");
      assert.equal(this.state, "ready");
      inviteChecks++;
      return { items: [] };
    }
    async close() { this.state = "closed"; }
  }
  const plugin: any = new AunPlugin({ ingress: { async publish(message) { published.push(message.messageId); } } });
  plugin.sdk = { ...await new Function("return import('@agentunion/fastaun')")(), AUNClient: Client };
  plugin.store = { load: () => ({ ok: true, data: { aid } }) };
  plugin.prepareTrustRoots = async () => {};
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "qwenwork" };
  const log = (message: string, fields: Record<string, unknown>) => logs.push({ message, fields });
  plugin.context = { logger: { info: log, warn: log } };
  assert.equal(await plugin.connectAid(aid), undefined);
  assert.equal(inviteChecks, 1);
  handlers.get("group.message_created")!(groupEvent);
  await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  assert.deepEqual(published, ["group-1"]);
  plugin.bindings = {};
  handlers.get("group.message_created")!({ ...groupEvent, message_id: "group-4", seq: 6 });
  await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  const stages = (id: string) => logs.filter(row => row.fields.messageId === id).map(row => [row.fields.stage, row.fields.seq]);
  assert.deepEqual(stages("group-2"), [["SDK收到", 4], ["群消息解析", 4]]);
  assert.deepEqual(stages("group-3"), [["SDK解密", 5]]);
  assert.deepEqual(stages("group-4"), [["SDK收到", 6], ["关联检查", 6]]);
  assert.doesNotMatch(JSON.stringify(logs), /不记录/);
  const connection = plugin.clients.get(aid);
  plugin.stopConnectionRecovery(connection);
  connection.subscription.unsubscribe();
  await connection.client.close();
  plugin.clients.delete(aid);
  // connectAid 的失败清理也必须撤销已安装的全部订阅。
  plugin.bindings = { [aid]: "qwenwork" };
  failConnect = true;
  assert.match(await plugin.connectAid(aid), /测试连接失败/);
  assert.equal(plugin.clients.has(aid), false);
  assert.equal(handlers.size, 0);
});

test("待机唤醒和直接入群时先确认设备游标，旧群失败不影响新群收件", async () => {
  const aid = "self.agentid.cn", room = "room.agentid.cn", other = "another.agentid.cn";
  const handlers = new Map<string, (payload: unknown) => void>();
  const calls: string[] = [];
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const plugin: any = new AunPlugin({ ingress: { async publish() { assert.fail("游标查询不应触发桌面任务"); } } });
  plugin.sdk = await new Function("return import('@agentunion/fastaun')")();
  plugin.acceptingMessages = true;
  plugin.bindings = { [aid]: "qwenwork" };
  plugin.context = { logger: { info: (message: string, fields: Record<string, unknown>) => logs.push({ message, fields }) } };
  const client = {
    state: "standby",
    on(event: string, handler: (payload: unknown) => void) {
      handlers.set(event, handler);
      return { unsubscribe() { handlers.delete(event); } };
    },
    async call(method: string, params: Record<string, unknown>) {
      assert.equal(this.state, "ready");
      if (method === "group.list_my_invites") return { items: [] };
      if (method === "group.list_my") {
        return params.cursor === "" ? { items: [{ group_id: "old.agentid.cn" }], has_more: true, next_cursor: "page2" }
          : { items: [{ group_aid: room, status: "active" }, { group_id: "closed.agentid.cn", status: "dissolved" }] };
      }
      assert.equal(method, "group.get_cursor");
      assert.deepEqual(Object.keys(params), ["group_id"]);
      calls.push(String(params.group_id));
      if (params.group_id === "old.agentid.cn") throw new Error("旧群已解散");
      return { msg_cursor: { join_seq: 1, current_seq: 1 } };
    },
  };
  const connection = { client };
  plugin.clients.set(aid, connection);
  plugin.watchConnection(aid, connection);
  plugin.subscribeAid(aid);
  const change = handlers.get("_raw.group.changed")!;
  const join = { group_id: other, action: "member_added", joined_aid: aid };
  change(join);
  assert.deepEqual(calls, []);
  client.state = "ready";
  handlers.get("state_change")!({ state: "ready" });
  await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  assert.deepEqual(calls, ["old.agentid.cn", room]);
  assert.ok(logs.some(row => row.fields.groupAid === room && row.fields.joinSeq === 1));
  change({ ...join, joined_aid: "peer.agentid.cn" });
  change({ ...join, group_id: "invalid" });
  change(join);
  change(join);
  await plugin.waitForPendingMessages("aun", AbortSignal.timeout(3000));
  assert.deepEqual(calls, ["old.agentid.cn", room, other]);
  handlers.get("_raw.group.message_created")!({ group_id: room, seq: 3, sender_aid: "peer.agentid.cn",
    inline_message: { message_id: "msg-3", payload: { text: "不记录正文" } } });
  assert.ok(logs.some(row => row.fields.messageId === "msg-3" && row.fields.stage === "SDK原始推送"));
  assert.doesNotMatch(JSON.stringify(logs), /不记录正文/);
  plugin.bindings = {};
  change({ ...join, group_id: room });
  assert.equal(calls.length, 3);
  plugin.stopConnectionRecovery(connection);
});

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
  plugin.subscribeAid(aid);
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
  const plugin: any = new AunPlugin({ ingress: { async publish(message) {
    messages.push(message);
    if (messages.length === 1) {
      await message.reply("链接：");
      await message.reply("https://my.feishu.cn/docx/");
      await message.reply("Example。\n\n");
      await message.reply("现有 [帮助](\nhttps://example.org/help) 和 `curl ");
      await message.reply("https://example.org/code`，另见 https://example.org/extra。");
    }
  } } });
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
  plugin.subscribeAid(aid);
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
  const replyRoute = { role: "reply", thread_id: "same", ref_message_id: "1" };
  assert.deepEqual(replies, [
    { group_id: group, payload: { type: "link", url: "https://my.feishu.cn/docx/Example", title: "my.feishu.cn",
      text: "链接：https://my.feishu.cn/docx/Example。\n\n", ...replyRoute } },
    { group_id: group, payload: { type: "text", format: "markdown",
      text: "现有 [帮助](\nhttps://example.org/help) 和 `curl https://example.org/code`，另见 [https://example.org/extra](https://example.org/extra)。", ...replyRoute } },
  ]);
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
  handlers.delete("message.received");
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
  await messages[0].reply("迟到回复\n\n");
  holdReply = true;
  const reply = messages[0].reply("后续正文");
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

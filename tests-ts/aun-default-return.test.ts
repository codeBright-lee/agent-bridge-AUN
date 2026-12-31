import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ChannelMessage } from "../src-ts/channel";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { AunPeerMessagingStore } from "../src-ts/plugins/aun/peer-messaging";
import { ManagerPlugin } from "../src-ts/plugins/manager";
import type { RequestManagement } from "../src-ts/plugin";
import { isStartupContactQuery, mockAunOwnership, receiveAunMessage } from "./aun-test-helpers";

const self = "bridge.agentid.cn", peer = "steward.agentid.cn";

for (const numbered of [false, true]) test(`豆包${numbered ? "带编号的" : "普通"}回复合并断开的裸网址并保留原消息关联`, async () => {
  const url = "https://example.com/a(b)?x=1&y=2#section";
  const f = await fixture(async message => {
    await message.reply("查询完成。\n链接：htt");
    assert.deepEqual(f.sent.map(item => item.payload.text), numbered ? [] : ["查询完成。\n"]);
    await message.reply("ps://example.com/a(b)?x=1&");
    assert.equal(f.sent.length, numbered ? 0 : 1);
    await message.reply("y=2#section，另见 [帮助](https://example.org/help) 和 `https://example.net/code`。");
  }, "doubao");
  try {
    await f.receive({ type: "text", text: "查一下链接", thread_id: "topic-links", ...(numbered ? { request_id: "request-links" } : {}) });
    assert.equal(f.sent.length, numbered ? 1 : 2);
    assert.equal(f.sent.map(item => item.payload.text).join(""), `查询完成。\n链接：<${url}>，另见 [帮助](https://example.org/help) 和 \`https://example.net/code\`。`);
    for (const item of f.sent) {
      assert.equal(item.encrypt, true);
      assert.equal(item.payload.format, "markdown");
      assert.equal(item.payload.thread_id, "topic-links");
      assert.equal(item.payload.ref_message_id, numbered ? "original-request" : undefined);
      assert.equal(item.payload.request_id, numbered ? "request-links" : undefined);
      assert.equal(item.payload.reply_state, numbered ? "completed" : undefined);
    }
  } finally { await f.close(); }
});

async function fixture(run: (message: ChannelMessage) => Promise<void>, agent = "manager", options: { ready?: boolean; storage?: unknown; sendFailure?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-default-return-"));
  let handler!: (raw: unknown) => void | Promise<void>;
  const sent: Array<{ to: string; encrypt: boolean; payload: Record<string, any> }> = [];
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: self }] } }; } load() { return { ok: true, data: { aid: self } }; } async resolve(aid: string) { return mockAunOwnership(aid); } close() {} },
    AUNClient: class {
      storage = options.storage;
      on(event: string, receive: typeof handler) { if (event === "message.received") handler = receive; return { unsubscribe() {} }; }
      async connect() {} async close() {} async notify() {}
      async checkOwnershipConsensus() { return { status: "consensus" }; }
      async call(_method: string, params: typeof sent[number]) { if (!isStartupContactQuery(params)) { sent.push(params); if (options.sendFailure) throw new Error("发送结果未知"); } return { status: "delivered" }; }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: run } });
  await plugin.activate({ dataDir: root, config: { created_aids: [self], bindings: { [self]: agent } },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: id => options.ready === false && id === agent ? "degraded" : "ready", callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
  return { sent, root,
    receive: (payload: Record<string, unknown>, messageId = "original-request") => receiveAunMessage(plugin, handler, { from: peer, to: self, encrypted: true, message_id: messageId, payload }),
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("管家未传 request_id 时，九段桌面结果仍默认完整回传并关联原请求", async () => {
  const parts = Array.from({ length: 9 }, (_, index) => `第${index + 1}段结果。\n`);
  const f = await fixture(async message => {
    for (const part of parts) {
      await message.reply(part);
      assert.equal(f.sent.length, 0, "尚未完成的分段不能触发管家新回合");
    }
  });
  try {
    await f.receive({ type: "text", text: "/abcall doubao --ability agent/task/run 复盘今天的 A 股", task_id: "owner-task",
      topic_source: { version: 1, agent_aid: peer, peer_id: "owner.agentid.cn", chat_type: "private", thread_id: "" } });
    assert.equal(f.sent.length, 1);
    assert.deepEqual(f.sent[0], { to: peer, encrypt: true, payload: {
      type: "text", text: parts.join(""), format: "markdown", role: "reply", ref_message_id: "original-request", task_id: "owner-task", reply_state: "completed",
    } });
  } finally { await f.close(); }
});

for (const agent of ["manager", "doubao"]) test(`${agent} 带编号的普通请求收到完整终态即可完成账本，无需用户二次查询`, async () => {
  const f = await fixture(async message => { await message.reply("第一段"); await message.reply("第二段"); }, agent);
  try {
    const store = await AunPeerMessagingStore.open(join(f.root, "caller.json"));
    const request = await store.send({ selfAid: peer, peerAid: self, payload: { type: "text", text: agent === "manager" ? "/abcall doubao 复盘" : "复盘", thread_id: "topic-request" } }, async params => {
      await f.receive(params.payload as Record<string, unknown>);
      return { status: "delivered" };
    });
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].payload.text, "第一段第二段");
    assert.equal(f.sent[0].payload.request_id, request.requestId);
    assert.equal(f.sent[0].payload.reply_state, "completed");
    assert.equal(await store.accept(peer, { from: self, to: peer, encrypted: true, payload: f.sent[0].payload }), true);
    assert.equal((await store.query({ selfAid: peer, peerAid: self, requestId: request.requestId })).status, "completed");
  } finally { await f.close(); }
});

test("桌面任务失败时主动回传部分结果及失败终态", async () => {
  const f = await fixture(async message => { await message.reply("已完成第一步。\n"); throw new Error("桌面连接中断"); });
  try {
    await f.receive({ type: "text", text: "/abcall doubao 执行任务", request_id: "request-failed" });
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].payload.text, /^已完成第一步。\n.*桌面连接中断/s);
    assert.equal(f.sent[0].payload.reply_state, "failed");
    assert.equal(f.sent[0].payload.request_id, "request-failed");
  } finally { await f.close(); }
});

test("没有正文的桌面任务主动回传明确失败，不能静默标记成功", async () => {
  const f = await fixture(async () => {});
  try {
    await f.receive({ type: "text", text: "/abcall doubao 执行任务" });
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].payload.text, /未返回文字或附件/);
    assert.equal(f.sent[0].payload.reply_state, "failed");
  } finally { await f.close(); }
});

test("绑定插件未就绪时仍回传失败终态，不会静默留下等待中的请求", async () => {
  const f = await fixture(async () => { assert.fail("未就绪不能执行业务"); }, "manager", { ready: false });
  try {
    await f.receive({ type: "text", text: "/abcall doubao 执行任务", request_id: "request-unavailable" });
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].payload.text, /尚未就绪/);
    assert.equal(f.sent[0].payload.reply_state, "failed");
    assert.equal(f.sent[0].payload.request_id, "request-unavailable");
  } finally { await f.close(); }
});

test("结果发送状态未知时只尝试一次，不重复任务或结果", async () => {
  let runs = 0;
  const f = await fixture(async message => { runs++; await message.reply("完成结果"); }, "manager", { sendFailure: true });
  try {
    await f.receive({ type: "text", text: "/abcall doubao 执行任务" });
    assert.equal(runs, 1);
    assert.equal(f.sent.length, 1);
  } finally { await f.close(); }
});

test("长报告按 JSON 字节预算回传明确失败，接收账本不能卡在等待状态", async () => {
  const f = await fixture(async message => { await message.reply("a\n".repeat(60000)); });
  try {
    const store = await AunPeerMessagingStore.open(join(f.root, "caller.json"));
    const request = await store.send({ selfAid: peer, peerAid: self, payload: { type: "text", text: "/abcall doubao 长报告" } }, async params => {
      await f.receive(params.payload as Record<string, unknown>);
      return { status: "delivered" };
    });
    assert.equal(f.sent.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(f.sent[0].payload)) <= 128 * 1024);
    assert.equal(f.sent[0].payload.reply_state, "failed");
    assert.match(f.sent[0].payload.text, /AUN_REPLY_TOO_LARGE/);
    assert.equal(await store.accept(peer, { from: self, to: peer, encrypted: true, payload: f.sent[0].payload }), true);
    assert.equal((await store.query({ selfAid: peer, peerAid: self, requestId: request.requestId })).status, "failed");
  } finally { await f.close(); }
});

test("附件与完整正文在业务结束后回传，最后一份附件正文才标记完成", async () => {
  const storage = { async writeBytes(_path: string, data: Uint8Array) { return { size: data.byteLength }; } };
  const file = { kind: "file" as const, data: new Uint8Array([1]), filename: "结果.txt", contentType: "text/plain" };
  const f = await fixture(async message => {
    await message.reply("完整分析。\n");
    await message.replyAttachments!([file], "附件一。");
    assert.equal(f.sent.length, 0, "业务还未完成时不能发送 completed");
    await message.replyAttachments!([{ ...file, filename: "结果二.txt" }], "附件二。");
  }, "manager", { storage });
  try {
    await f.receive({ type: "text", text: "/abcall doubao 生成报告", request_id: "request-attachments" });
    assert.deepEqual(f.sent.map(item => item.payload.type), ["file", "text", "file", "text"]);
    assert.match(f.sent[1].payload.text, /^完整分析。\n附件一。/);
    assert.equal(f.sent[1].payload.reply_state, "streaming");
    assert.match(f.sent[3].payload.text, /^附件二。/);
    assert.equal(f.sent[3].payload.reply_state, "completed");
    assert.ok(f.sent.every(item => item.payload.request_id === "request-attachments" && item.payload.ref_message_id === "original-request"));
  } finally { await f.close(); }
});

for (const progress of [false, true]) test(`真实 manager ${progress ? "先输出进度再" : ""}包装的业务错误仍回传失败终态`, async () => {
  const manager = new ManagerPlugin();
  await manager.activate({ config: { allowedAgents: [], allowedPeers: [peer] } } as any);
  let incoming: ChannelMessage;
  const management = {
    getCaller: async () => ({ channel: "aun", peerId: peer, recipientId: self }),
    listAgents: async () => [{ id: "doubao", displayName: "豆包", status: "ready", available: true, callable: true, capabilities: ["chat"], aids: [] }],
    callAgent: async (_id: string, _text: string, _attachments: unknown) => {
      if (progress) await incoming.reply("桌面读取中断，正在恢复连接。\n");
      throw new Error("桌面连接中断");
    },
  } as unknown as RequestManagement;
  const f = await fixture(async message => { incoming = message; await message.reply((await manager.handle({ task: message.text, management })).text); });
  try {
    await f.receive({ type: "text", text: "/abcall doubao 执行任务" });
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].payload.text, /操作被拒绝或未能确认完成/);
    if (progress) assert.match(f.sent[0].payload.text, /^桌面读取中断，正在恢复连接。\n/);
    assert.equal(f.sent[0].payload.reply_state, "failed");
  } finally { await f.close(); await manager.deactivate(); }
});

test("长正文与附件说明合并超限时回传可接收的失败结果及文件链接", async () => {
  const f = await fixture(async message => {
    await message.reply("a".repeat(80000));
    await message.replyAttachments!([{ kind: "file", data: new Uint8Array([1]), filename: "结果.txt", contentType: "text/plain" }], "b".repeat(80000));
  }, "manager", { storage: { async writeBytes(_path: string, data: Uint8Array) { return { size: data.byteLength }; } } });
  try {
    await f.receive({ type: "text", text: "/abcall doubao 生成长报告", request_id: "request-long-attachment" });
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].payload.reply_state, "failed");
    assert.match(f.sent[0].payload.text, /AUN_REPLY_TOO_LARGE/);
    assert.match(f.sent[0].payload.text, /https:\/\/bridge\.agentid\.cn\/shared\//);
    assert.ok(Buffer.byteLength(JSON.stringify(f.sent[0].payload)) <= 128 * 1024);
  } finally { await f.close(); }
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { normalizeAunMessage } from "../src-ts/plugins/aun/messages";
import { AunPeerMessagingStore } from "../src-ts/plugins/aun/peer-messaging";
import { isStartupContactQuery, mockAunOwnership, receiveAunMessage } from "./aun-test-helpers";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";

const self = "local.agentid.cn", peer = "peer.agentid.cn";

test("自动回复和工具过程不转换为任务，用户引用及带编号的新请求仍保留", () => {
  for (const role of ["reply", "response", "assistant", "result", "ack"]) {
    assert.equal(normalizeAunMessage({ from: peer, payload: { type: "text", role, text: "桌面 Agent 管理员：就绪" } }, self), undefined, role);
  }
  for (const type of ["tool_call", "tool_result", "thought", "status", "task.status"]) {
    assert.equal(normalizeAunMessage({ from: peer, payload: { type, text: "本地工具已完成" } }, self), undefined, type);
  }
  const message = normalizeAunMessage({ from: peer, payload: { type: "text", role: "user", text: "请继续", request_id: "request-one", reply_to: { message_id: "previous" }, ref_message_id: "previous" } }, self);
  assert.equal(message?.text, "请继续");
});

for (const agent of ["codex-tunnel", "manager", "qwenwork"]) test(`${agent} 忽略自动回复及其中的命令，正常回答带回复标记和原请求编号`, async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-reply-routing-"));
  let handler!: (raw: unknown) => void | Promise<void>;
  const sent: any[] = [], tasks: string[] = [];
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: self }] } }; } load() { return { ok: true, data: { aid: self } }; } async resolve(aid: string) { return mockAunOwnership(aid); } close() {} },
    AUNClient: class {
      on(event: string, receive: typeof handler) { if (event === "message.received") handler = receive; return { unsubscribe() {} }; }
      async connect() {} async close() {} async notify() {}
      async checkOwnershipConsensus() { return { status: "consensus" }; }
      async call(_method: string, params: any) { if (!isStartupContactQuery(params)) sent.push(params); return { status: "delivered" }; }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
    tasks.push(message.text);
    await new Promise<void>(resolve => setImmediate(resolve));
    await message.reply(`桌面 Agent 管理员：就绪，${message.text}`);
  } } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: [self], bindings: { [self]: agent } }, logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
    const receive = (payload: Record<string, unknown>, id: string) => receiveAunMessage(plugin, handler, { from: peer, to: self, encrypted: true, message_id: id, payload });
    for (const [index, payload] of [
      { type: "text", role: "reply", text: "桌面 Agent 管理员：就绪" },
      { type: "text", role: "reply", text: "/new", thread_id: "thread-never-create", topicStatus: "active" },
      { type: "text", role: "reply", text: "/aid info" },
      { type: "tool_result", text: "本地执行完成" },
      { type: "file", role: "reply", text: "结果文件", attachments: [] },
    ].entries()) await receive(payload, `reply-${index}`);
    assert.deepEqual(tasks, [], "回复不能进入桌面任务");
    assert.equal(sent.length, 0, "回复不能触发命令回执或互答");
    const state = await new AunThreadStore(join(root, "threads.json")).read();
    assert.deepEqual(state.records, [], "回复不能注册新话题");

    const store = await AunPeerMessagingStore.open(join(root, "caller-requests.json"));
    const request = await store.send({ selfAid: peer, peerAid: self, payload: { type: "text", text: "请回复状态", thread_id: "topic-request" } }, async params => { await receive(params.payload as Record<string, unknown>, "new-request"); return { status: "delivered" }; });
    assert.deepEqual(tasks, ["请回复状态"]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.role, "reply");
    assert.equal(sent[0].payload.request_id, request.requestId);
    assert.equal(await store.accept(peer, { from: self, to: peer, encrypted: true, payload: sent[0].payload }), true);
    assert.equal((await store.query({ selfAid: peer, peerAid: self, requestId: request.requestId })).replies?.length, 1);
    await receive(sent[0].payload, "late-reply");
    assert.equal(tasks.length, 1, "未匹配本机账本的迟到回复同样不能执行");
    await (plugin as any).sendAbilityControlText(self, peer, "当前没有待确认的 Ability 调用。", "topic-control");
    assert.equal(sent.at(-1).payload.role, "reply", "授权回执不经 sendText 也必须标记回复");
    assert.equal(sent.at(-1).payload.request_id, undefined, "脱离入站请求的通知不能沿用上一次编号");
    await Promise.all(["甲", "乙"].map(name => receiveAunMessage(plugin, handler, {
      from: `${name === "甲" ? "first" : "second"}.agentid.cn`, to: self, encrypted: true, message_id: `parallel-${name}`,
      payload: { type: "text", text: `并发${name}`, thread_id: `topic-${name}`, request_id: `request-${name}` },
    })));
    for (const name of ["甲", "乙"]) {
      const response = sent.find(item => item.payload.text.endsWith(`并发${name}`));
      assert.equal(response.payload.request_id, `request-${name}`, "并发请求的编号不能串线");
      assert.equal(response.to, `${name === "甲" ? "first" : "second"}.agentid.cn`);
    }
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

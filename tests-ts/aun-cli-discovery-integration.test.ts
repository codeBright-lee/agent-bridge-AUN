import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";

const self = "bridge.agentid.cn", peer = "provider.agentid.cn";

async function fixture(options: { authenticated?: boolean; sendError?: boolean } = {}) {
  assert.ok(process.env.TMPDIR, "专项测试需要当前会话 TMPDIR");
  const root = await mkdtemp(join(process.env.TMPDIR, "aun-cli-discovery-"));
  const routes = new Map<string, any>(), sends: Record<string, any>[] = [], reads: string[] = [];
  const files = new Map<string, { data: Buffer; contentType: string }>(), fileReads: string[] = [];
  let receive: ((message: unknown) => unknown) | undefined;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: self }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      storage = {
        stat: async (path: string, options: any) => {
          assert.equal(options.owner, peer);
          const file = files.get(path); assert.ok(file, path);
          return { type: "file", size: file.data.length, content_type: file.contentType };
        },
        readBytes: async (path: string) => { fileReads.push(path); return files.get(path)!.data; },
      };
      on(event: string, handler: (message: unknown) => unknown) { if (event === "message.received") receive = handler; return { unsubscribe() {} }; }
      async connect() {}
      close() {}
      async call(method: string, params: Record<string, any>) {
        assert.equal(method, "message.send");
        sends.push(params);
        if (options.sendError) throw Object.assign(new Error("连接暂时中断"), { code: "ECONNRESET" });
        if (params.payload.type === "ability") {
          setImmediate(() => { void receive?.({ from: peer, to: self, sender_device_id: "desktop-one", encrypted: true, payload: {
            ...params.payload, role: "result", ok: true, execution_state: "completed", result: { online: true },
          } }); });
        }
        return { status: "sent" };
      }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => { throw new Error("CLI 请求不应派发普通会话"); } } });
  await plugin.activate({ dataDir: root, config: { aun_path: join(root, "aids"), created_aids: [self], bindings: { [self]: "workbuddy" } },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }),
    managementActor: () => options.authenticated === false ? undefined : "local",
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {} } });
  const definition = { path: "status/read", definition_id: "status-v1", name: "状态读取", summary: "读取状态", effects: ["state.read"],
    auth_required: true, require_confirm: false, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
    params_schema: { type: "object", properties: { action: { const: "read" } }, required: ["action"], additionalProperties: false },
    result_schema: { type: "object", properties: { online: { type: "boolean" } }, required: ["online"], additionalProperties: false } };
  Object.defineProperty(plugin, "readAunFile", { value: async (aid: string, path: string, readOptions: any) => {
    assert.equal(aid, peer); assert.equal(readOptions.sourceAid, self); reads.push(path);
    return JSON.stringify(path === "/.well-known/ability/index.json"
      ? { schema: "aun.ability.index.v2", publisher: peer, capabilities: [{ ...definition, detail_ref: `${peer}:/ability/status.json`, devices: ["desktop-one"] }] }
      : definition);
  } });
  return { plugin, sends, reads, files, fileReads,
    receive: (payload: unknown) => receiveAunMessage(plugin, async value => { await receive!(value); }, { from: peer, to: self, encrypted: true, payload }),
    async run(argv: string[]) {
      const request = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv })); })(), { socket: { remoteAddress: "127.0.0.1" } });
      const response = Object.assign(new EventEmitter(), { statusCode: 0, writableEnded: false, body: undefined as any,
        setHeader() {}, end(text: string) { this.writableEnded = true; this.body = JSON.parse(text); } });
      await routes.get("POST /api/plugins/aun/commands")(request, response);
      return response;
    },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("AUN CLI 管理入口支持本工程桌面身份，旧个人助理端口保持绑定限制", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.plugin.aunPeerMessaging.send({ selfAid: self, peerAid: peer, payload: { type: "text", text: "检查状态" } }), /个人助理/);
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "task-one", "--text", "检查状态"]);
    assert.equal(sent.body.ok, true, sent.body.message);
    const record = sent.body.data.record;
    assert.equal(record.status, "pending"); assert.equal(f.sends.length, 1); assert.equal(f.sends[0].encrypt, true);
    const queried = await f.run(["message", "query", record.requestId, "--self", self, "--to", peer]);
    assert.equal(queried.body.ok, true); assert.equal(queried.body.data.record.requestId, record.requestId); assert.equal(f.sends.length, 1);
  } finally { await f.close(); }
});

test("AUN CLI 发送异常保留原请求供查询，未知状态不重发", async () => {
  const f = await fixture({ sendError: true });
  try {
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "task-one", "--text", "检查状态"]);
    assert.equal(sent.body.ok, false); assert.equal(sent.body.data.status, "unknown"); assert.equal(sent.body.data.next_action.resend_allowed, false);
    assert.ok(sent.body.data.requestId);
    const queried = await f.run(["message", "query", sent.body.data.requestId, "--self", self, "--to", peer]);
    assert.equal(queried.body.ok, true); assert.equal(queried.body.data.record.status, "unknown"); assert.equal(f.sends.length, 1);
  } finally { await f.close(); }
});

test("AUN CLI Ability 查询不发消息，业务调用校验真实认证回包，result 只查原账本", async () => {
  const f = await fixture();
  try {
    const list = await f.run(["ability", "remote", "list", peer, "--self", self]);
    assert.equal(list.body.ok, true, list.body.message); assert.equal(f.sends.length, 0);
    const called = await f.run(["ability", "remote", "call", peer, "status/read", "--params", '{"action":"read"}', "--timeout", "1s", "--self", self]);
    assert.equal(called.body.ok, true, called.body.message); assert.equal(called.body.data.business_ok, true);
    assert.equal(called.body.data.result_validated, true); assert.equal(f.sends.length, 1);
    const before = f.reads.length;
    const result = await f.run(["ability", "remote", "result", called.body.data.request_id, "--self", self]);
    assert.equal(result.body.ok, true); assert.equal(result.body.data.business_ok, true);
    assert.equal(f.reads.length, before); assert.equal(f.sends.length, 1);
  } finally { await f.close(); }
});

test("AUN CLI 新入口拒绝未认证管理请求，未发消息或读取远端文件", async () => {
  const f = await fixture({ authenticated: false });
  try {
    for (const argv of [["message", "send"], ["ability", "remote", "list", peer], ["bridge", "resolve"]]) {
      const denied = await f.run(argv); assert.equal(denied.statusCode, 403); assert.equal(denied.body.data.code, "MANAGEMENT_AUTH_REQUIRED");
    }
    assert.equal(f.sends.length, 0); assert.equal(f.reads.length, 0);
  } finally { await f.close(); }
});

for (const completed of [false, true]) test(`普通消息${completed ? "已回包" : "待回包"}时不能用 Ability 附件查询误判通道`, async () => {
  const f = await fixture();
  try {
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "promo-topic", "--text", "生成推广方案"]);
    const requestId = sent.body.data.record.requestId;
    const reply = { type: "text", role: "reply", request_id: requestId, thread_id: "promo-topic", reply_state: "completed", text: "请先补充产品资料。" };
    if (completed) await f.receive(reply);
    const argv = ["message", "query", requestId, "--self", self, "--to", peer];
    const queried = await f.run(argv);
    assert.equal(queried.body.ok, true);
    assert.equal(queried.body.data.record.status, completed ? "completed" : "pending");
    assert.deepEqual(queried.body.data.record.replies?.map((item: any) => item.payload), completed ? [reply] : undefined);
    const output = await f.run([...argv, "--attachment-output"]);
    assert.equal(output.body.ok, completed, output.body.message);
    if (completed) assert.deepEqual(output.body.data.record.attachments, []);
    else {
      assert.equal(output.body.data.code, "AUN_MESSAGE_ATTACHMENT_READ_FAILED");
      assert.match(output.body.message, /普通消息.*尚未成功完成/);
    }
    assert.doesNotMatch(output.body.message ?? "", /原 Ability 请求尚未成功完成/);
    assert.equal(f.fileReads.length, 0);
    assert.equal(f.sends.length, 1, "错误查询不能重发原任务或改发 Ability");
    assert.equal(f.reads.length, 0, "普通消息查询不能读取 Ability 文件");
    assert.deepEqual((await f.run(argv)).body.data.record, queried.body.data.record);
  } finally { await f.close(); }
});

for (const type of ["file", "image", "video"]) test(`普通消息 ${type} 回包随原请求保存并通过附件查询下载`, async () => {
  const f = await fixture();
  try {
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "file-topic", "--text", "请回传附件"]);
    const requestId = sent.body.data.record.requestId;
    const data = type === "image"
      ? Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64")
      : Buffer.from("普通消息附件的实际内容");
    const contentType = type === "image" ? "image/png" : type === "video" ? "video/mp4" : "text/plain";
    f.files.set("/shared/result.bin", { data, contentType });
    const ref = { owner_aid: peer, object_key: "shared/result.bin", filename: "结果.bin", content_type: contentType,
      size_bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    const correlation = { role: "reply", request_id: requestId, thread_id: "file-topic" };
    await f.receive({ ...correlation, type, attachments: [{ owner_aid: ref.owner_aid, object_key: ref.object_key, filename: ref.filename }], reply_state: "completed" });
    const argv = ["message", "query", requestId, "--self", self, "--to", peer];
    const pending = (await f.run(argv)).body.data.record;
    assert.equal(pending.status, "pending", "附件卡片不能抢先结束本轮正文");
    assert.equal(pending.replies?.length, 1, "附件回包不能漏记");
    assert.equal(f.fileReads.length, 0, "普通账本查询不应下载附件");
    await f.receive({ ...correlation, type: "text", text: "附件已生成。", attachments: [ref], reply_state: "completed" });
    const result = await f.run([...argv, "--attachment-output"]);
    assert.equal(result.body.ok, true, result.body.message);
    assert.equal(result.body.data.record.status, "completed");
    assert.equal(result.body.data.record.replies.length, 2);
    const [attachment] = result.body.data.record.attachments;
    assert.equal(result.body.data.record.attachments.length, 1, "重复附件引用只下载一次");
    assert.equal(attachment.filename, ref.filename);
    assert.equal(attachment.contentType, contentType);
    assert.deepEqual(Buffer.from(attachment.data.data ?? Object.values(attachment.data)), data);
    assert.deepEqual(f.fileReads, ["/shared/result.bin"]);
    assert.equal(f.sends.length, 1, "查询结果不得重发任务");
    assert.equal(f.reads.length, 0, "普通消息不能转查 Ability 文件");
    assert.equal((await f.run(argv)).body.data.record.attachments, undefined, "下载字节不能落入账本");
  } finally { await f.close(); }
});

test("普通消息跨回包附件合并后统一执行数量预算", async () => {
  const f = await fixture();
  try {
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "budget-topic", "--text", "回传多份文件"]);
    const requestId = sent.body.data.record.requestId;
    const correlation = { role: "reply", request_id: requestId, thread_id: "budget-topic" };
    const refs = Array.from({ length: 9 }, (_, i) => ({ owner_aid: peer, object_key: `shared/report-${i}.txt`, filename: `报告${i}.txt` }));
    await f.receive({ ...correlation, type: "file", attachments: refs.slice(0, 8) });
    await f.receive({ ...correlation, type: "file", attachments: refs.slice(8) });
    await f.receive({ ...correlation, type: "text", text: "文件已发送。", reply_state: "completed" });
    const result = await f.run(["message", "query", requestId, "--self", self, "--to", peer, "--attachment-output"]);
    assert.equal(result.body.data.code, "AUN_MESSAGE_ATTACHMENT_READ_FAILED");
    assert.match(result.body.message, /最多包含 8 个附件/);
    assert.equal(f.fileReads.length, 0);
  } finally { await f.close(); }
});

test("普通消息同一对象的附件元数据冲突时保留校验约束", async () => {
  const f = await fixture();
  try {
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "metadata-topic", "--text", "回传文件"]);
    const requestId = sent.body.data.record.requestId;
    const correlation = { role: "reply", request_id: requestId, thread_id: "metadata-topic" };
    const ref = { owner_aid: peer, object_key: "shared/report.txt", filename: "报告.txt", size_bytes: 10 };
    await f.receive({ ...correlation, type: "file", attachments: [ref] });
    await f.receive({ ...correlation, type: "text", text: "已回传。", reply_state: "completed", attachments: [{ ...ref, size_bytes: 11 }] });
    const result = await f.run(["message", "query", requestId, "--self", self, "--to", peer, "--attachment-output"]);
    assert.equal(result.body.data.code, "AUN_MESSAGE_ATTACHMENT_READ_FAILED");
    assert.match(result.body.message, /同一附件.*元数据.*不一致/);
    assert.equal(f.fileReads.length, 0);
  } finally { await f.close(); }
});

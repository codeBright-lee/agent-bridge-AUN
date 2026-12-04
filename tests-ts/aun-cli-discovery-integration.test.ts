import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

const self = "bridge.agentid.cn", peer = "provider.agentid.cn";

async function fixture(options: { authenticated?: boolean; sendError?: boolean; bound?: boolean; disabled?: boolean; pendingRequest?: boolean; completedRequest?: boolean } = {}) {
  assert.ok(process.env.TMPDIR, "专项测试需要当前会话 TMPDIR");
  const root = await mkdtemp(join(process.env.TMPDIR, "aun-cli-discovery-"));
  const routes = new Map<string, any>(), sends: Record<string, any>[] = [], reads: string[] = [], dispatched: unknown[] = [];
  let receive: ((message: unknown) => unknown) | undefined;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: self }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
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
  const plugin = new AunPlugin({ sdk, ingress: { publish: async input => { dispatched.push(input); throw new Error("CLI 请求不应派发普通会话"); } } });
  if (options.pendingRequest || options.completedRequest) await writeFile(join(root, "peer-requests.json"), JSON.stringify({ version: 1, entries: [{
    requestId: "task-persisted", selfAid: self, peerAid: peer,
    payload: { type: "text", text: "/abhelp", thread_id: "thread-persisted", request_id: "task-persisted" },
    status: options.completedRequest ? "completed" : "pending", createdAt: Date.now(), expiresAt: Date.now() + 60_000,
  }] }));
  await plugin.activate({ dataDir: root, config: { ...(options.bound === false ? { aid: self } : {}), aun_path: join(root, "aids"), created_aids: [self], disabled_aids: options.disabled ? [self] : [], bindings: options.bound === false ? {} : { [self]: "workbuddy" } },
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
  return { plugin, sends, reads, dispatched,
    async run(argv: string[]) {
      const request = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv })); })(), { socket: { remoteAddress: "127.0.0.1" } });
      const response = Object.assign(new EventEmitter(), { statusCode: 0, writableEnded: false, body: undefined as any,
        setHeader() {}, end(text: string) { this.writableEnded = true; this.body = JSON.parse(text); } });
      await routes.get("POST /api/plugins/aun/commands")(request, response);
      return response;
    },
    receive(message: unknown) { return receive?.(message); },
    hasReceiver() { return Boolean(receive); },
    async drain() { await plugin.waitForPendingMessages("aun", new AbortController().signal); },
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

test("默认未绑定身份只收集 CLI 请求的认证回包，不接管普通入站消息", async () => {
  const f = await fixture({ bound: false });
  try {
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "thread-12345678-1234-1234-1234-123456789abc", "--text", "/abhelp"]);
    assert.equal(sent.body.ok, true, sent.body.message);
    const requestId = sent.body.data.record.requestId;
    const reply = { from: peer, to: self, encrypted: true, payload: {
      type: "text", text: "管理员命令帮助", thread_id: "thread-12345678-1234-1234-1234-123456789abc", request_id: requestId,
    } };
    f.receive(reply);
    await f.drain();
    const queried = await f.run(["message", "query", requestId, "--self", self, "--to", peer]);
    assert.equal(queried.body.data.record.replies[0].payload.text, "管理员命令帮助");

    f.receive({ ...reply, payload: { ...reply.payload, request_id: "unmatched-request" } });
    await f.drain();
    const unchanged = await f.run(["message", "query", requestId, "--self", self, "--to", peer]);
    assert.equal(unchanged.body.data.record.replies.length, 1);
    assert.equal(f.sends.length, 1);
    assert.equal(f.dispatched.length, 0);
  } finally { await f.close(); }
});

test("重启后恢复默认调用身份以收取已落账请求的原回包", async () => {
  const f = await fixture({ bound: false, pendingRequest: true });
  try {
    f.receive({ from: peer, to: self, encrypted: true, payload: {
      type: "text", text: "重启前发出的管理员帮助", thread_id: "thread-persisted", request_id: "task-persisted",
    } });
    await f.drain();
    const queried = await f.run(["message", "query", "task-persisted", "--self", self, "--to", peer]);
    assert.equal(queried.body.ok, true, queried.body.message);
    assert.equal(queried.body.data.record.replies[0].payload.text, "重启前发出的管理员帮助");
    assert.equal(f.sends.length, 0);
    assert.equal(f.dispatched.length, 0);
  } finally { await f.close(); }
});

test("已完成的默认身份请求不会触发启动回包订阅", async () => {
  const f = await fixture({ bound: false, completedRequest: true });
  try {
    assert.equal(f.hasReceiver(), false);
    assert.equal(f.sends.length, 0);
    assert.equal(f.dispatched.length, 0);
  } finally { await f.close(); }
});

test("显式禁用的默认调用身份不会在启动时恢复", async () => {
  const f = await fixture({ bound: false, disabled: true, pendingRequest: true });
  try {
    assert.equal(f.hasReceiver(), false);
    const sent = await f.run(["message", "send", "--self", self, "--to", peer, "--thread", "task-disabled", "--text", "/abhelp"]);
    assert.equal(sent.body.ok, false);
    assert.equal(f.sends.length, 0);
    assert.equal(f.dispatched.length, 0);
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

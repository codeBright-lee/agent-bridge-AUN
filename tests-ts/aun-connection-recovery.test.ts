import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";

const aid = "bridge.agentid.cn", peer = "devproj.agentid.cn";
const unavailable = "AuthError: Auth service error: Service plane unavailable for ca.get_cert; check service attachment, declared methods and route policy: not_ready";

async function fixture(aids = [aid]) {
  const root = await mkdtemp(join(tmpdir(), "aun-connection-recovery-"));
  const clients: Client[] = [];
  const sent: any[] = [];
  class Client {
    state = "authenticated";
    connects = 0;
    handlers = new Map<string, (payload: any) => void | Promise<void>>();
    connectAction?: () => Promise<void>;
    constructor() { clients.push(this); }
    on(event: string, handler: (payload: any) => void | Promise<void>) { this.handlers.set(event, handler); return { unsubscribe: () => { this.handlers.delete(event); } }; }
    emit(state: string, error?: string) { this.state = state; this.handlers.get("state_change")?.({ state, ...(error ? { error } : {}) }); }
    async connect() { this.connects++; await this.connectAction?.(); this.emit("ready"); }
    async close() { this.emit("closed"); }
    async call(_method: string, params: any) { sent.push(params); return { status: "delivered" }; }
  }
  const sdk = { AUNClient: Client, AIDStore: class {
    list() { return { ok: true, data: { identities: aids.map(aid => ({ aid })) } }; }
    load(aid: string) { return { ok: true, data: { aid } }; }
    close() {}
  } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => { await message.reply("自动回传结果"); } } });
  await plugin.activate({ dataDir: root, config: { created_aids: aids, bindings: Object.fromEntries(aids.map(aid => [aid, "doubao"])) },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
  return { plugin, clients, sent,
    receive: () => receiveAunMessage(plugin, clients[0].handlers.get("message.received")!, { from: peer, to: aid, encrypted: true, message_id: "original-call", payload: { type: "text", text: "原请求", thread_id: "original-topic", request_id: "original-request" } }),
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("AUN 保留客户端对象但连接失败时不误报已连接", async () => {
  const f = await fixture();
  try {
    f.clients[0].emit("connection_failed", unavailable);
    const health = await f.plugin.health();
    assert.equal(health.status, "degraded");
    assert.equal(health.details?.connected, false);
    assert.deepEqual(health.details?.connectionStates, { [aid]: "connection_failed" });
    assert.match(health.message ?? "", /连接/);
  } finally { await f.close(); }
});

test("AUN 部分身份离线时显示降级并保留各身份真实状态", async () => {
  const f = await fixture([aid, "second.agentid.cn"]);
  try {
    f.clients[0].emit("retry_backoff");
    const health = await f.plugin.health();
    assert.equal(health.status, "degraded");
    assert.equal(health.details?.connected, true);
    assert.deepEqual(health.details?.connectionStates, { [aid]: "retry_backoff", "second.agentid.cn": "ready" });
  } finally { await f.close(); }
});

test("AUN 显式连接失败退回 standby 时仍报告未连接", async () => {
  const f = await fixture();
  try {
    f.clients[0].emit("standby");
    assert.equal((await f.plugin.health()).status, "degraded");
    assert.equal((await f.plugin.health()).details?.connected, false);
  } finally { await f.close(); }
});

test("AUN 网关临时认证故障停止 SDK 重连后自动恢复收件及原话题回传", async t => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    f.clients[0].emit("connection_failed", unavailable);
    t.mock.timers.tick(29_999); await setImmediate();
    assert.equal(f.clients[0].connects, 1);
    t.mock.timers.tick(1); await setImmediate();
    assert.equal(f.clients[0].connects, 2);
    assert.equal((await f.plugin.health()).status, "ready");
    await f.receive();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].to, peer);
    assert.equal(f.sent[0].payload.thread_id, "original-topic");
    assert.equal(f.sent[0].payload.ref_message_id, "original-call");
    assert.equal(f.sent[0].payload.text, "自动回传结果");
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN 自动恢复失败后退避重试且同一身份只保留一个恢复调用", async t => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reject!: (reason: Error) => void;
  try {
    f.clients[0].connectAction = () => new Promise((_, no) => { reject = no; });
    f.clients[0].emit("connection_failed", unavailable);
    f.clients[0].emit("connection_failed", unavailable);
    t.mock.timers.tick(30_000); await setImmediate();
    assert.equal(f.clients[0].connects, 2);
    f.clients[0].emit("connection_failed", unavailable);
    t.mock.timers.tick(300_000); await setImmediate();
    assert.equal(f.clients[0].connects, 2);
    f.clients[0].emit("standby");
    reject(new Error(unavailable)); await setImmediate();
    t.mock.timers.tick(59_999); await setImmediate();
    assert.equal(f.clients[0].connects, 2);
    f.clients[0].connectAction = undefined;
    t.mock.timers.tick(1); await setImmediate();
    assert.equal(f.clients[0].connects, 3);
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN 补偿定时器让出发送重连后，临时失败仍继续恢复收件", async t => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reject!: (reason: Error) => void;
  try {
    f.clients[0].emit("connection_failed", unavailable);
    f.clients[0].connectAction = () => new Promise((_, no) => { reject = no; });
    f.clients[0].call = async () => { throw Object.assign(new Error("client is not connected"), { name: "ConnectionError" }); };
    const sending = assert.rejects((f.plugin as any).callAunWithRecovery(aid, { to: peer, payload: { type: "text", text: "回执" } }), /恢复 AUN/);
    await setImmediate();
    t.mock.timers.tick(30_000); await setImmediate();
    assert.equal(f.clients[0].connects, 2);
    f.clients[0].emit("standby");
    reject(new Error(unavailable)); await sending; await setImmediate();
    f.clients[0].connectAction = undefined;
    t.mock.timers.tick(60_000); await setImmediate();
    assert.equal(f.clients[0].connects, 3);
  } finally { t.mock.timers.reset(); await f.close(); }
});

for (const error of ["AuthError: invalid credentials", "LoginSecurityError: pending_approval", "PermissionError: forbidden"]) test(`AUN 不自动重试真实授权失败：${error}`, async t => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    f.clients[0].emit("connection_failed", error);
    t.mock.timers.tick(600_000); await setImmediate();
    assert.equal(f.clients[0].connects, 1);
    assert.equal((await f.plugin.health()).details?.connected, false);
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN SDK 正在重连时由 SDK 完成恢复，连接恢复后取消补偿任务", async t => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    f.clients[0].emit("retry_backoff");
    t.mock.timers.tick(600_000); await setImmediate();
    assert.equal(f.clients[0].connects, 1);
    f.clients[0].emit("connection_failed", unavailable);
    f.clients[0].emit("ready");
    t.mock.timers.tick(600_000); await setImmediate();
    assert.equal(f.clients[0].connects, 1);
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN 临时故障变为真实授权失败后取消补偿任务", async t => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    f.clients[0].emit("connection_failed", unavailable);
    f.clients[0].emit("connection_failed", "LoginSecurityError: pending_approval");
    t.mock.timers.tick(600_000); await setImmediate();
    assert.equal(f.clients[0].connects, 1);
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN 停止后取消待恢复连接并解除状态订阅", async t => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    f.clients[0].emit("connection_failed", unavailable);
    await f.plugin.deactivate("stop");
    t.mock.timers.tick(600_000); await setImmediate();
    assert.equal(f.clients[0].connects, 1);
    assert.equal(f.clients[0].handlers.size, 0);
  } finally { t.mock.timers.reset(); await f.close(); }
});

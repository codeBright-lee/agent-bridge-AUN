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

async function fixture(aids = [aid], options: { standbyByDefault?: boolean; status?: () => "ready" | "discovered" | undefined; config?: Record<string, unknown>; connect?: () => Promise<void> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-connection-recovery-"));
  const clients: Client[] = [];
  const sent: any[] = [];
  class Client {
    state = "authenticated";
    connects = 0;
    handlers = new Map<string, (payload: any) => void | Promise<void>>();
    connectAction?: () => Promise<void>;
    constructor(_identity: unknown, readonly clientOptions?: { daemon_mode?: string }) { clients.push(this); }
    on(event: string, handler: (payload: any) => void | Promise<void>) { this.handlers.set(event, handler); return { unsubscribe: () => { this.handlers.delete(event); } }; }
    emit(state: string, error?: string) { this.state = state; this.handlers.get("state_change")?.({ state, ...(error ? { error } : {}) }); }
    async connect(connectOptions?: Record<string, unknown>) { this.connects++; await options.connect?.(); await this.connectAction?.();
      this.emit(options.standbyByDefault && (this.clientOptions?.daemon_mode !== "self" || connectOptions?.udp_standby !== false) ? "standby" : "ready"); }
    async close() { this.emit("closed"); }
    async call(_method: string, params: any) { sent.push(params); return { status: "delivered" }; }
  }
  const sdk = { AUNClient: Client, AIDStore: class {
    list() { return { ok: true, data: { identities: aids.map(aid => ({ aid })) } }; }
    load(aid: string) { return { ok: true, data: { aid } }; }
    close() {}
  } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => { await message.reply("自动回传结果"); } } });
  await plugin.activate({ dataDir: root, config: { created_aids: aids, bindings: Object.fromEntries(aids.map(aid => [aid, "doubao"])), ...options.config },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: options.status ?? (() => "ready"), callPlugin: async () => ({ text: "" }), http: { register() {}, unregister() {} } });
  return { plugin, clients, sent,
    receive: () => receiveAunMessage(plugin, clients[0].handlers.get("message.received")!, { from: peer, to: aid, encrypted: true, message_id: "original-call", payload: { type: "text", text: "原请求", thread_id: "original-topic", request_id: "original-request" } }),
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("AUN 多个受管身份各自保持真实接收连接，不能依赖其它身份的自动待机委托", async () => {
  const f = await fixture([aid, "second.agentid.cn"], { standbyByDefault: true });
  try {
    const health = await f.plugin.health();
    assert.equal(health.status, "ready");
    assert.deepEqual(health.details?.connectionStates, { [aid]: "ready", "second.agentid.cn": "ready" });
    for (const client of f.clients) assert.equal(client.clientOptions?.daemon_mode, "self");
  } finally { await f.close(); }
});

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

test("AUN 启动时缺失的目标补装就绪后自动连接原身份并回传原话题", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let status: "ready" | "discovered" | undefined;
  const bindingTime = "2026-12-21T02:00:00.000Z";
  const f = await fixture([aid], { status: () => status, config: { binding_times: { [aid]: bindingTime } } });
  try {
    assert.equal(f.clients.length, 0);
    assert.equal((await f.plugin.health()).status, "degraded");
    assert.deepEqual((await f.plugin.health()).details?.pendingBindings, { [aid]: "doubao" });
    status = "discovered";
    t.mock.timers.tick(30_000); await setImmediate();
    assert.equal(f.clients.length, 0);
    status = "ready";
    t.mock.timers.tick(30_000);
    await new Promise<void>((resolve, reject) => {
      let checks = 0;
      const check = () => {
        if (f.clients[0]?.state === "ready") resolve();
        else if (++checks > 100) reject(new Error("原绑定未自动恢复连接"));
        else setTimeout(check, 5);
      };
      check();
    });
    await setImmediate();
    assert.equal((await f.plugin.health()).status, "ready");
    assert.deepEqual((await f.plugin.health()).details?.pendingBindings, {});
    assert.equal((f.plugin as any).bindingTimes[aid], bindingTime);
    assert.deepEqual((await f.plugin.health()).details?.bindings, { [aid]: "doubao" });
    assert.equal(f.sent.length, 0, "自动恢复只连接原身份，不发送探测消息");
    await f.receive();
    assert.equal(f.sent[0].to, peer);
    assert.equal(f.sent[0].payload.thread_id, "original-topic");
    t.mock.timers.tick(60_000); await setImmediate();
    assert.equal(f.clients.length, 1);
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN 缺失目标的旧关联解绑后不被补装恢复", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let ready = false;
  const f = await fixture([aid], { status: () => ready ? "ready" : undefined });
  try {
    await f.plugin.identity.unbind("doubao", aid, 26107);
    ready = true;
    t.mock.timers.tick(60_000); await setImmediate();
    assert.equal(f.clients.length, 0);
    assert.deepEqual((await f.plugin.health()).details?.bindings, {});
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN 补装连接进行中不重复恢复，停止时等待完成并清理订阅", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let ready = false;
  const f = await fixture([aid, "second.agentid.cn"], { status: () => ready ? "ready" : undefined });
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const prepare = (f.plugin as any).prepareTrustRoots.bind(f.plugin);
  (f.plugin as any).prepareTrustRoots = async (target: string) => { started(); await gate; await prepare(target); };
  try {
    ready = true;
    t.mock.timers.tick(30_000);
    await Promise.race([entered, new Promise((_, reject) => setTimeout(() => reject(new Error("未尝试恢复原绑定")), 500))]);
    t.mock.timers.tick(90_000); await setImmediate();
    await assert.rejects(f.plugin.identity.unbind("doubao", aid, 26107), /正在更新关联/);
    const stopping = f.plugin.deactivate("stop");
    release(); await stopping;
    assert.equal(f.clients.length, 0, "停止期间不能在证书准备后创建新客户端");
    t.mock.timers.tick(60_000); await setImmediate();
    assert.equal(f.clients.length, 0);
  } finally { release(); t.mock.timers.reset(); await f.close(); }
});

test("AUN 补装恢复遇到真实授权失败保留降级诊断，不循环登录", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let ready = false;
  const f = await fixture([aid], { status: () => ready ? "ready" : undefined, connect: async () => { throw new Error("LoginSecurityError: pending_approval"); } });
  try {
    ready = true;
    t.mock.timers.tick(30_000); await (f.plugin as any).bindingRecovery;
    assert.equal(f.clients.length, 1);
    assert.equal(f.clients[0].state, "closed");
    t.mock.timers.tick(300_000); await (f.plugin as any).bindingRecovery;
    assert.equal(f.clients.length, 1);
    assert.equal((await f.plugin.health()).status, "degraded");
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("AUN 补装连接期间目标停止时关闭新连接，目标重新就绪后只恢复一次", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let ready = false;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const f = await fixture([aid], { status: () => ready ? "ready" : undefined, connect: async () => { started(); await gate; } });
  try {
    ready = true;
    t.mock.timers.tick(30_000);
    await Promise.race([entered, new Promise((_, reject) => setTimeout(() => reject(new Error("未尝试连接")), 500))]);
    t.mock.timers.tick(90_000); await setImmediate();
    assert.equal(f.clients.length, 1);
    ready = false;
    release(); await (f.plugin as any).bindingRecovery;
    assert.equal(f.clients[0].state, "closed");
    assert.equal(f.clients[0].handlers.size, 0);
    assert.equal((await f.plugin.health()).details?.connected, false);
    ready = true;
    t.mock.timers.tick(30_000); await (f.plugin as any).bindingRecovery;
    assert.equal(f.clients.length, 2);
    assert.equal((await f.plugin.health()).status, "ready");
  } finally { release(); t.mock.timers.reset(); await f.close(); }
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

import assert from "node:assert/strict";
import test from "node:test";
import { HermesGatewayClient, type HermesTransport } from "../src-ts/plugins/hermes/client";
import { HermesPlugin } from "../src-ts/plugins/hermes";

test("Hermes 客户端创建、恢复并完成一次会话", async () => {
  const calls: Array<[string, unknown]> = [];
  const transport: HermesTransport = {
    async connect() { calls.push(["connect", undefined]); },
    close() { calls.push(["close", undefined]); },
    async createSession(title) { calls.push(["create", title]); return "hermes-session"; },
    async resumeSession(sessionId) { calls.push(["resume", sessionId]); },
    async complete(task, sessionId) { calls.push(["complete", { task, sessionId }]); return { sessionId, text: "已完成" }; },
  };
  const client = new HermesGatewayClient({ transport });
  await client.connect();
  assert.equal(await client.createSession("测试"), "hermes-session");
  await client.resumeSession("hermes-session");
  assert.deepEqual(await client.complete("任务", "hermes-session"), { sessionId: "hermes-session", text: "已完成" });
  client.close();
  assert.deepEqual(calls, [["connect", undefined], ["create", "测试"], ["resume", "hermes-session"], ["complete", { task: "任务", sessionId: "hermes-session" }], ["close", undefined]]);
});

test("Hermes 插件任务能力隔离新会话并恢复指定会话", async () => {
  const calls: Array<[string, unknown]> = [];
  const client = new HermesGatewayClient({ transport: {
    async connect() {}, close() {},
    async createSession() { calls.push(["create", undefined]); return "new-hermes-session"; },
    async resumeSession(sessionId) { calls.push(["resume", sessionId]); },
    async complete(task, sessionId) { calls.push(["complete", { task, sessionId }]); return { sessionId, text: "Hermes 回复" }; },
  } });
  const plugin = new HermesPlugin({ client });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} }, dataDir: "/tmp/hermes-plugin-test" });
  assert.deepEqual(plugin.sessionOperations, ["new"]);
  assert.deepEqual(await plugin.handle({ task: "首轮", newSession: true }), { text: "Hermes 回复", sessionId: "new-hermes-session" });
  assert.deepEqual(await plugin.handle({ task: "续聊", sessionId: "saved-session" }), { text: "Hermes 回复", sessionId: "saved-session" });
  assert.deepEqual(await plugin.controlSession({ operation: "new", sessionId: "logical-new" }), { text: "Hermes 已创建新会话", sessionId: "new-hermes-session" });
  assert.deepEqual(calls, [["create", undefined], ["complete", { task: "首轮", sessionId: "new-hermes-session" }], ["resume", "saved-session"], ["complete", { task: "续聊", sessionId: "saved-session" }], ["create", undefined]]);
  await plugin.deactivate("stop");
});

test("Hermes 排队取消不提交任务，重载后使用真实会话 ID", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const submitted: string[] = [];
  const resumed: string[] = [];
  const transport: HermesTransport = {
    async connect() {}, close() {}, async createSession() { return "real-session"; },
    async resumeSession(id) { resumed.push(id); },
    async complete(task, sessionId) { submitted.push(task); if (task === "第一条") await gate; return { text: task, sessionId }; },
  };
  const plugin = new HermesPlugin({ transport });
  const context = { config: {}, logger: { info() {}, warn() {}, error() {} } };
  await plugin.activate(context);
  const first = plugin.handle({ task: "第一条", newSession: true, sessionId: "logical" });
  const controller = new AbortController();
  const second = plugin.handle({ task: "取消的排队任务", signal: controller.signal });
  controller.abort();
  await assert.rejects(second);
  release();
  assert.equal((await first).sessionId, "real-session");
  await plugin.deactivate("reload");
  await plugin.activate(context);
  await plugin.handle({ task: "恢复", sessionId: "real-session" });
  assert.deepEqual(submitted, ["第一条", "恢复"]);
  assert.deepEqual(resumed, ["real-session"]);
  await plugin.deactivate("stop");
});

test("Hermes 健康检查重新探测连接", async () => {
  let failed = false;
  const plugin = new HermesPlugin({ transport: {
    async connect() { if (failed) throw new Error("断开"); }, close() {},
    async createSession() { return "id"; }, async resumeSession() {},
    async complete(_task, sessionId) { return { text: "回复", sessionId }; },
  } });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  failed = true;
  assert.equal((await plugin.health()).status, "failed");
  await plugin.deactivate("stop");
});

test("Hermes 转发原始附件，纯附件消息也能提交，并拒绝伪造图片", async () => {
  const calls: unknown[][] = [];
  const transport: HermesTransport = {
    async connect() {}, close() {}, async createSession() { return "attachments-session"; }, async resumeSession() {},
    async complete(...args: unknown[]) { calls.push(args); return { sessionId: "attachments-session", text: "附件已读取" }; },
  };
  const plugin = new HermesPlugin({ transport });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } });
  const attachment = { kind: "file" as const, filename: "报告.txt", contentType: "text/plain", data: Buffer.from("HERMES_FILE_7913") };
  assert.equal(plugin.attachmentInput, true);
  assert.equal((await plugin.handle({ task: "读取文件", attachments: [attachment] })).text, "附件已读取");
  assert.deepEqual(calls[0][4], [attachment]);
  await plugin.handle({ task: "", attachments: [attachment] });
  assert.ok(String(calls[1][0]).trim());
  await assert.rejects(plugin.handle({ task: "看图", attachments: [{ ...attachment, kind: "image", contentType: "image/png" }] }), /图片内容/);
  assert.equal(calls.length, 2);
  await plugin.deactivate("stop");
});

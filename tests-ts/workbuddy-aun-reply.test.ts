import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

function fixture(options: { busy?: boolean; noSave?: boolean; sendFails?: boolean } = {}) {
  const client = new WorkbuddyCdpClient() as any;
  const sent: any[] = [], requests: any[] = [];
  const settings = options;
  const conversation = { info: { id: "native-original", transport: "local" },
    async getDispatchState() { return { decision: { kind: options.busy ? "busy" : "ready" } }; },
    async requests() { return { items: requests }; },
    async sendPrompt(content: unknown, options: any) { sent.push({ content, options }); if (settings.sendFails) return { errorCode: "SEND_FAILED" }; if (!settings.noSave) requests.push({ id: options._meta["codebuddy.ai/conversationRequestId"] }); return {}; },
  };
  const sandbox = { globalThis: { __wbInvoke: async (_command: string, _metadata: unknown, id: string) => ({ info: { id, transport: "local" }, sourceInstanceId: "instance-one" }),
    wb: { conversations: { currentId: "native-other", get: async (id: string) => { assert.equal(id, "native-original"); return conversation; } } } } };
  client.evaluate = (expression: string) => runInNewContext(expression, sandbox);
  const request = { task: "对端执行结果", aunMessage: { action: "reply", nativeSessionId: "native-original", requestId: "task-original", createdAt: 1000 } };
  return { client, sent, requests, request, evaluate: client.evaluate };
}

test("WorkBuddy 晚到结果只交付原生发起会话，重载后重复请求不重复提交，不使用当前窗口", async () => {
  const { client, sent, request, evaluate } = fixture();
  assert.equal((await client.aunMessage(request)).sessionId, "native-original");
  const reloaded = new WorkbuddyCdpClient() as any; reloaded.evaluate = evaluate;
  await reloaded.aunMessage(request);
  assert.equal(sent.length, 1);
  assert.match(sent[0].options._meta["codebuddy.ai/conversationRequestId"], /^[0-9a-f]{12}7[0-9a-f]{3}8[0-9a-f]{15}$/);
  assert.ok(JSON.stringify(sent[0].content).includes("对端执行结果"));
});

test("原始会话核验失败时不新建、不回退到当前 WorkBuddy 会话", async () => {
  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = (expression: string) => runInNewContext(expression, { globalThis: {
    __wbInvoke: async () => ({ info: { id: "native-other", transport: "local" }, sourceInstanceId: "instance-one" }),
  } });
  await assert.rejects(client.aunMessage({ task: "结果", aunMessage: { action: "reply", nativeSessionId: "native-original", requestId: "task-original" } }), /原生会话/);
});


test("WorkBuddy 原会话忙时等待，空闲后仍只交付原会话", async () => {
  const options = { busy: true }, f = fixture(options);
  assert.equal((await f.client.aunMessage(f.request)).aunMessage.state, "waiting");
  assert.equal(f.sent.length, 0);
  options.busy = false;
  assert.equal((await f.client.aunMessage(f.request)).aunMessage.state, "delivered");
  assert.equal(f.sent.length, 1);
});

for (const options of [{ noSave: true }, { sendFails: true }]) test(`WorkBuddy 原生提交${options.noSave ? "未确认" : "失败"}时不宣称交付成功`, async () => {
  const f = fixture(options);
  await assert.rejects(f.client.aunMessage(f.request), /未确认交付|交付失败/);
  assert.equal(f.sent.length, 1);
});


test("CDP 传输中断返回等待，不把可恢复错误记为永久交付失败", async () => {
  const client = new WorkbuddyCdpClient();
  const response = await client.aunMessage({ task: "原结果", aunMessage: { action: "reply", nativeSessionId: "original", requestId: "request" } });
  assert.equal(response.aunMessage?.state, "waiting"); assert.match(response.aunMessage?.error ?? "", /CDP/);
});

test("WorkBuddy 回执入口恢复连接后重新核验绑定，不启动桌面或改投窗口", async () => {
  const plugin = new WorkbuddyPlugin() as any;
  let connected = false, calls = 0, checks = 0;
  plugin.client = { connected: () => connected, connect: async () => { connected = true; }, aunMessage: async () => { calls++; return { text: "回执" }; } };
  await assert.rejects(plugin.handle({ task: "结果", aunMessage: { action: "reply", nativeSessionId: "original", guard: () => { if (++checks > 1) throw Error("绑定已变化"); } } }), /绑定已变化/);
  assert.equal(calls, 0);
  plugin.client.connect = async () => { throw Error("暂时断线"); }; connected = false;
  const response = await plugin.handle({ task: "结果", aunMessage: { action: "reply", nativeSessionId: "original" } });
  assert.equal(response.aunMessage.state, "waiting"); assert.match(response.aunMessage.error, /暂时断线/);
});

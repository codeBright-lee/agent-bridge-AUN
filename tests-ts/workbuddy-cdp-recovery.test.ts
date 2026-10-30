import assert from "node:assert/strict";
import test from "node:test";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function tick(t: import("node:test").TestContext, seconds = 1): Promise<void> {
  for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await flush(); }
}
async function disconnected(client: any): Promise<Error> {
  return client.cdp("Runtime.evaluate").then(() => assert.fail("断线调用必须失败"), (error: Error) => error);
}

test("WorkBuddy 每 30 秒回传等待提示，完成后不再提示且不混入最终正文", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  let finished = false;
  const messages: string[] = [];
  client.evaluate = async () => JSON.stringify([{ id: "new", text: finished ? "完成结果" : "", finished, stopped: false }]);
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  const result = client.waitForReply(new Set(), 1_200_000, undefined, undefined, "peer", async (text: string) => { messages.push(text); });
  await tick(t, 29);
  assert.deepEqual(messages, []);
  await tick(t);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /WorkBuddy.*30 秒.*未.*完成/);
  await tick(t, 30);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /60 秒/);
  finished = true;
  await tick(t);
  assert.deepEqual(await result, { text: "完成结果" });
  await tick(t, 60);
  assert.equal(messages.length, 2);
});

test("WorkBuddy CDP 超时清理待处理请求和定时器", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient({ timeoutMs: 2000 }) as any;
  client.socket = { readyState: WebSocket.OPEN, send() {} };
  const result = assert.rejects(client.cdp("Runtime.evaluate"), /CDP.*Runtime.evaluate.*超时/);
  await tick(t, 2);
  await result;
  assert.equal(client.pending.size, 0);
});

for (const kind of ["断线", "发送失败", "请求超时", "发送确认丢失"] as const) {
  test(`WorkBuddy ${kind}后重连继续读取原任务，保留已回传正文且只发送一次`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const client = new WorkbuddyCdpClient({ timeoutMs: 1000 }) as any;
    let failure: Error;
    if (kind === "断线") failure = await disconnected(client);
    else {
      client.socket = { readyState: WebSocket.OPEN, send() { if (kind !== "请求超时") throw new Error("socket 已关闭"); }, close() {} };
      const pending = client.cdp("Runtime.evaluate").catch((error: Error) => error);
      if (kind === "请求超时") await tick(t);
      failure = await pending;
    }
    let polls = 0; let sends = 0; let inputs = 0; let reconnects = 0;
    client.socket = { readyState: WebSocket.OPEN, close() {} };
    const messages: string[] = [];
    const attachment = { kind: "file", filename: "结果.pdf", contentType: "application/pdf", data: new Uint8Array([1]) };
    client.cdp = async (method: string) => { if (method === "Input.insertText") inputs++; };
    client.connect = async () => { reconnects++; };
    client.conversationId = async () => "original";
    client.readInteraction = async () => undefined;
    client.readArtifacts = async () => [attachment];
    client.evaluate = async (expression: string) => {
      if (expression.includes("finished:")) {
        polls++;
        if (polls === 3 && kind !== "发送确认丢失") throw failure;
        return JSON.stringify([{ id: "new", text: "已完成第一步", finished: polls >= 4, stopped: false, conversationId: "original" }]);
      }
      if (expression.includes("button.click(); return true;")) { sends++; if (kind === "发送确认丢失") throw failure; }
      if (expression.includes(".map(element => ({ id:")) return "[]";
      return true;
    };
    const result = client.complete({ task: "生成 PDF", sessionId: "peer", timeoutMs: 20_000, onMessage: async (text: string) => { messages.push(text); } }, undefined, false, "original");
    void result.catch(() => undefined);
    await flush();
    await tick(t, 5);
    assert.deepEqual(await result, { text: "", attachments: [attachment] });
    assert.equal(reconnects, 1);
    assert.equal(inputs, 1);
    assert.equal(sends, 1);
    assert.equal(messages.filter(text => text === "已完成第一步").length, 1);
    assert.ok(messages.some(text => /CDP.*恢复/.test(text)));
  });
}

test("WorkBuddy CDP 重连失败报告端口和具体原因并有界重试", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient({ port: 19229, fetchImpl: async () => new Response("[]") }) as any;
  let attempts = 0;
  client.fetchImpl = async () => { attempts++; return new Response("[]"); };
  const failure = await disconnected(client);
  client.evaluate = async () => { throw failure; };
  client.conversationId = async () => "original";
  const messages: string[] = [];
  const result = assert.rejects(client.waitForReply(new Set(["old"]), 20_000, undefined, undefined, "peer", async (text: string) => { messages.push(text); }, undefined, "original"), /WORKBUDDY_CDP_RECOVERY_FAILED.*19229.*未找到 WorkBuddy 页面 target.*未.*停止/);
  void result.catch(() => undefined);
  await tick(t, 5);
  await result;
  assert.equal(attempts, 3);
  assert.ok(messages.some(text => /CDP/.test(text)));
});

test("WorkBuddy 页面脚本错误不会当成断线重连", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = async () => { throw new Error("WorkBuddy 页面 JS 异常：socket 已关闭"); };
  client.connect = () => assert.fail("页面错误不能重连");
  const result = assert.rejects(client.waitForReply(new Set(), 2000), /页面 JS 异常/);
  await tick(t);
  await result;
});

test("WorkBuddy CDP 成功、发送失败和主动关闭均清理 pending", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  client.socket = { readyState: WebSocket.OPEN, send(raw: string) { client.onMessage(JSON.stringify({ id: JSON.parse(raw).id, result: {} })); }, close() {} };
  await client.cdp("Runtime.evaluate");
  assert.equal(client.pending.size, 0);
  client.socket.send = () => { throw new Error("socket 写入失败"); };
  await assert.rejects(client.cdp("Runtime.evaluate"), /socket 写入失败/);
  assert.equal(client.pending.size, 0);
  client.socket.send = () => undefined;
  const result = assert.rejects(client.cdp("Runtime.evaluate"), /CDP.*关闭/);
  client.close();
  await result;
  assert.equal(client.pending.size, 0);
  await tick(t, 60);
});

test("WorkBuddy 重连后桌面会话变化时不读取或切换另一个任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const failure = await disconnected(client);
  let polls = 0;
  client.evaluate = async () => { polls++; throw failure; };
  client.connect = async () => undefined;
  client.conversationId = async () => "other";
  client.activateConversation = () => assert.fail("重连不得切换桌面任务");
  const result = assert.rejects(client.waitForReply(new Set(), 20_000, undefined, undefined, "peer", undefined, undefined, "original"), /WORKBUDDY_CDP_RECOVERY_FAILED.*会话.*不一致/);
  void result.catch(() => undefined);
  await tick(t, 5);
  await result;
  assert.equal(polls, 1);
});

test("WorkBuddy AUN 进度发送失败不触发 CDP 重连", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = async () => JSON.stringify([]);
  client.readInteraction = async () => undefined;
  client.connect = () => assert.fail("AUN 发送失败不是 CDP 断线");
  const result = assert.rejects(client.waitForReply(new Set(), 60_000, undefined, undefined, "peer", async () => { throw new Error("AUN_TEXT_SEND_FAILED"); }), /AUN_TEXT_SEND_FAILED/);
  void result.catch(() => undefined);
  await tick(t, 60);
  await result;
});

test("WorkBuddy CDP 恢复不重新计算任务的截止时间", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const failure = await disconnected(client);
  let polls = 0;
  client.evaluate = async () => { if (++polls === 1) throw failure; return "[]"; };
  client.readInteraction = async () => undefined;
  client.connect = async () => undefined;
  client.conversationId = async () => "original";
  const result = assert.rejects(client.waitForReply(new Set(), 2000, undefined, undefined, "peer", undefined, undefined, "original"), /WORKBUDDY_REPLY_TIMEOUT.*2 秒/);
  void result.catch(() => undefined);
  await tick(t, 2);
  await result;
});

for (const cancelled of [false, true]) {
  test(`WorkBuddy ${cancelled ? "取消后的收尾" : "旧版长等待"}也不超过二十分钟`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const client = new WorkbuddyCdpClient() as any;
    const controller = new AbortController();
    const messages: string[] = [];
    client.evaluate = async () => "[]";
    client.readInteraction = async () => undefined;
    const result = assert.rejects(client.waitForReply(new Set(), cancelled ? 10 : 3_600_000, undefined, undefined, "peer", async (text: string) => { messages.push(text); }, controller.signal), /WORKBUDDY_REPLY_TIMEOUT.*1200 秒/);
    if (cancelled) controller.abort();
    await tick(t, 1200);
    await result;
    if (cancelled) assert.deepEqual(messages, []);
  });
}

test("WorkBuddy 缺少原会话标识时拒绝猜测或切换任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const failure = await disconnected(client);
  client.evaluate = async () => { throw failure; };
  client.connect = async () => undefined;
  client.conversationId = async () => "unknown";
  const result = assert.rejects(client.waitForReply(new Set(), 20_000), /WORKBUDDY_CDP_RECOVERY_FAILED.*原会话 未知/);
  await tick(t, 5);
  await result;
});

test("WorkBuddy 读取已完成产物断线后只重读原任务产物", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const failure = await disconnected(client);
  let attempts = 0;
  client.evaluate = async () => JSON.stringify([{ id: "new", text: "完成结果", finished: true, conversationId: "original" }]);
  client.readInteraction = async () => undefined;
  client.readArtifacts = async (ids: Set<string>) => { assert.deepEqual([...ids], ["new"]); if (++attempts === 1) throw failure; return []; };
  client.connect = async () => undefined;
  client.conversationId = async () => "original";
  const result = client.waitForReply(new Set(), 20_000);
  await tick(t);
  assert.deepEqual(await result, { text: "完成结果" });
  assert.equal(attempts, 2);
});

test("WorkBuddy CDP WebSocket 建连不响应时也有超时", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  let closed = false;
  const OriginalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = OriginalWebSocket; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    close() { closed = true; }
  } as unknown as typeof WebSocket;
  const client = new WorkbuddyCdpClient({ timeoutMs: 2000, fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "WorkBuddy", webSocketDebuggerUrl: "ws://127.0.0.1:9229/page" }])) });
  const result = assert.rejects(client.connect(), /CDP WebSocket 连接超时.*9229/);
  await flush();
  await tick(t, 2);
  await result;
  assert.equal(closed, true);
  assert.equal(client.connected(), false);
});

test("WorkBuddy 截止时 CDP 超时仍报告端口和具体方法", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient({ port: 19229, timeoutMs: 10_000 }) as any;
  client.socket = { readyState: WebSocket.OPEN, send() {}, close() {} };
  const result = assert.rejects(client.waitForReply(new Set(), 2000), /WORKBUDDY_REPLY_TIMEOUT.*19229.*Runtime.evaluate.*超时/);
  await tick(t, 2);
  await result;
});

test("WorkBuddy CDP 读取阻塞期间仍每三十秒提示", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const messages: string[] = [];
  let release!: (value: string) => void;
  client.evaluate = () => new Promise(resolve => { release = resolve; });
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  const result = client.waitForReply(new Set(), 120_000, undefined, undefined, "peer", async (text: string) => { messages.push(text); });
  await tick(t, 60);
  try {
    assert.equal(messages.length, 2);
    assert.match(messages[0], /30 秒/);
    assert.match(messages[1], /60 秒/);
  } finally {
    release(JSON.stringify([{ id: "new", text: "完成结果", finished: true }]));
    await result;
  }
  await tick(t, 60);
  assert.equal(messages.length, 2);
});

test("WorkBuddy 恢复耗尽截止时间仍保留首次故障和末次恢复原因", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient({ port: 19229 }) as any;
  client.socket = { readyState: WebSocket.OPEN, send() { throw new Error("EPIPE"); }, close() {} };
  const failure = await disconnected(client);
  client.evaluate = async () => { throw failure; };
  client.connect = async () => { await new Promise(resolve => setTimeout(resolve, 2000)); throw new Error("ECONNREFUSED"); };
  const result = assert.rejects(client.waitForReply(new Set(), 3000), /WORKBUDDY_REPLY_TIMEOUT.*19229.*EPIPE.*ECONNREFUSED/);
  void result.catch(() => undefined);
  await tick(t, 3);
  await result;
});

test("WorkBuddy 再次断线耗尽重试时保留整个任务的首次故障", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient({ port: 19229 }) as any;
  client.socket = { readyState: WebSocket.OPEN, send() { throw new Error("FIRST_EPIPE"); }, close() {} };
  const first = await disconnected(client);
  client.socket.send = () => { throw new Error("SECOND_DISCONNECT"); };
  const second = await disconnected(client);
  let polls = 0;
  let attempts = 0;
  client.evaluate = async () => { throw ++polls === 1 ? first : second; };
  client.connect = async () => { if (++attempts > 1) throw new Error("LAST_ECONNREFUSED"); };
  client.conversationId = async () => "original";
  const result = assert.rejects(client.waitForReply(new Set(), 20_000, undefined, undefined, "peer", undefined, undefined, "original"), /WORKBUDDY_CDP_RECOVERY_FAILED.*首次故障：.*FIRST_EPIPE.*LAST_ECONNREFUSED/);
  void result.catch(() => undefined);
  await tick(t, 5);
  await result;
  assert.equal(attempts, 3);
});

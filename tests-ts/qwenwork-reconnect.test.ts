import assert from "node:assert/strict";
import test from "node:test";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import type { QwenClient } from "../src-ts/plugins/qwenwork/cdp-client";

for (const structured of [true, false]) {
  test(`千问${structured ? "结构化" : "纯文本"}请求提交前重连，排队请求仅各发送一次`, async () => {
    let connected = true;
    const calls: string[] = [];
    const response = { text: "回复", sessionId: "桌面会话" };
    const client: QwenClient = {
      connect: async () => { calls.push("connect"); connected = true; },
      close() { calls.push("close"); connected = false; }, connected: () => connected,
      send: async () => { throw new Error("不得额外发送消息"); },
      direct: async text => { calls.push(text); return response.text; },
      ...(structured ? { complete: async (text: string) => { calls.push(text); return response; } } : {}),
      healthCheck: async () => { throw new Error("不得探测页面"); },
    };
    const plugin = new QwenworkPlugin({ client, httpPort: 0, healthIntervalMs: 60_000,
      restartDesktop: async () => { throw new Error("不得重启桌面"); } });
    await plugin.activate({ config: {}, dataDir: "." });
    try {
      await (plugin as any).requestQueue;
      connected = false;
      const replies = await Promise.all([plugin.handle({ task: "第一条" }), plugin.handle({ task: "第二条" })]);
      assert.deepEqual(replies, structured ? [response, response] : [{ text: "回复" }, { text: "回复" }]);
      assert.deepEqual(calls, ["connect", "close", "connect", "第一条", "第二条"]);
      assert.equal((await plugin.health()).status, "ready");
    } finally { await plugin.deactivate("stop"); }
  });
}

for (const fails of [true, false]) {
  test(`千问请求重连${fails ? "报错时保留端口与错误码" : "未建立连接时拒绝提交"}`, async () => {
    let connected = true;
    let connects = 0;
    let sends = 0;
    const error = new Error("无法连接千问办公 CDP 端口 9228：ECONNREFUSED");
    const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000,
      restartDesktop: async () => { throw new Error("不得重启桌面"); }, client: {
        connect: async () => { if (++connects > 1) { if (fails) throw error; return; } connected = true; },
        close() { connected = false; }, connected: () => connected,
        send: async () => undefined, direct: async () => { sends++; return "回复"; },
      } });
    await plugin.activate({ config: {}, dataDir: "." });
    try {
      await (plugin as any).requestQueue;
      connected = false;
      await assert.rejects(plugin.handle({ task: "不得发送" }), fails ? /9228.*ECONNREFUSED/ : /连接恢复失败/);
      assert.equal(connects, 2);
      assert.equal(sends, 0);
      assert.match((await plugin.health()).message!, fails ? /9228.*ECONNREFUSED/ : /连接恢复失败/);
    } finally { await plugin.deactivate("stop"); }
  });
}

test("千问提交后断线不重发，下一条独立请求可重连", async () => {
  let connected = true;
  let connects = 0;
  const tasks: string[] = [];
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
    connect: async () => { connects++; connected = true; }, close() { connected = false; }, connected: () => connected,
    send: async () => undefined, direct: async text => {
      tasks.push(text);
      if (tasks.length === 1) { connected = false; throw new Error("提交后 CDP 断开"); }
      return "新请求回复";
    },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await assert.rejects(plugin.handle({ task: "可能已执行" }), /提交后 CDP 断开/);
    assert.deepEqual(tasks, ["可能已执行"]);
    assert.equal(connects, 1);
    assert.deepEqual(await plugin.handle({ task: "独立的新请求" }), { text: "新请求回复" });
    assert.deepEqual(tasks, ["可能已执行", "独立的新请求"]);
    assert.equal(connects, 2);
  } finally { await plugin.deactivate("stop"); }
});

test("千问 /new 在创建会话前重连，不发送聊天消息", async () => {
  let connected = true;
  let connects = 0;
  const names: Array<string | undefined> = [];
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
    connect: async () => { connects++; connected = true; }, close() { connected = false; }, connected: () => connected,
    send: async () => { throw new Error("不得发送聊天消息"); }, direct: async () => { throw new Error("不得发送聊天消息"); },
    createSession: async name => { names.push(name); },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await (plugin as any).requestQueue;
    connected = false;
    assert.deepEqual(await plugin.controlSession({ operation: "new", sessionId: "新会话", name: "测试" }), { text: "千问办公已创建新会话", sessionId: "新会话" });
    assert.equal(connects, 2);
    assert.deepEqual(names, ["测试"]);
  } finally { await plugin.deactivate("stop"); }
});

for (const disconnectOnCreate of [false, true]) {
  test(`千问模型在${disconnectOnCreate ? "准备会话后" : "排队前"}断线时不重连或提交`, async () => {
    let connected = true;
    let connects = 0;
    let creates = 0;
    let sends = 0;
    const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
      connect: async () => { connects++; connected = true; }, close() { connected = false; }, connected: () => connected,
      send: async () => undefined, direct: async () => "",
      createSession: async () => { creates++; connected = false; return "模型会话"; }, activateSession: async () => undefined,
      complete: async () => { sends++; return { text: "不得发送" }; },
    } });
    await plugin.activate({ config: {}, dataDir: "." });
    try {
      await (plugin as any).requestQueue;
      connected = disconnectOnCreate;
      await assert.rejects(plugin.modelProvider!.complete({ prompt: "模型请求", sessionId: "模型会话", timeoutMs: 1000, signal: new AbortController().signal }), /未连接|CDP 已断开/);
      assert.equal(connects, 1);
      assert.equal(creates, disconnectOnCreate ? 1 : 0);
      assert.equal(sends, 0);
    } finally { await plugin.deactivate("stop"); }
  });
}

for (const cancelDuringConnect of [false, true]) {
  test(`千问请求在${cancelDuringConnect ? "重连中" : "排队前"}取消后不提交`, async () => {
    let connected = true;
    let connects = 0;
    let sends = 0;
    const controller = new AbortController();
    const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
      connect: async () => { if (++connects > 1) controller.abort(new Error("用户取消")); connected = true; },
      close() { connected = false; }, connected: () => connected,
      send: async () => undefined, direct: async () => { sends++; return "不得发送"; },
    } });
    await plugin.activate({ config: {}, dataDir: "." });
    try {
      await (plugin as any).requestQueue;
      connected = false;
      if (!cancelDuringConnect) controller.abort(new Error("用户取消"));
      await assert.rejects(plugin.handle({ task: "取消请求", signal: controller.signal }), /用户取消/);
      assert.equal(connects, cancelDuringConnect ? 2 : 1);
      assert.equal(sends, 0);
    } finally { await plugin.deactivate("stop"); }
  });
}

test("千问重连期间停用后不提交，也不恢复就绪状态", async () => {
  let connected = true;
  let connects = 0;
  let sends = 0;
  let stopping: Promise<void> | undefined;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000, client: {
    connect: async () => { if (++connects > 1) stopping = plugin.deactivate("stop"); connected = true; },
    close() { connected = false; }, connected: () => connected,
    send: async () => undefined, direct: async () => { sends++; return "不得发送"; },
  } });
  await plugin.activate({ config: {}, dataDir: "." });
  try {
    await (plugin as any).requestQueue;
    connected = false;
    await assert.rejects(plugin.handle({ task: "停用请求" }), /未就绪/);
    assert.ok(stopping);
    await stopping;
    assert.equal(sends, 0);
    assert.equal(connected, false);
    assert.equal((await plugin.health()).status, "stopped");
  } finally { await plugin.deactivate("stop"); }
});

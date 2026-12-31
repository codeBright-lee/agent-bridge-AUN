import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("WorkBuddy 重连不依赖聊天输入框，原生回执可在目录页交付", async t => {
  const OriginalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = OriginalWebSocket; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    close() { this.readyState = 3; }
  } as unknown as typeof WebSocket;
  const client = new WorkbuddyCdpClient({ timeoutMs: 50, fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "WorkBuddy", webSocketDebuggerUrl: "ws://localhost/page" }])) }) as any;
  client.evaluate = async (expression: string) => {
    assert.ok(!expression.includes("__reactFiber"), "原生回执重连不能等待聊天输入框");
    return expression.includes("wb:conversations:get") ? { state: "delivered" } : true;
  };
  try {
    await client.connect();
    const response = await client.aunMessage({ task: "查询原请求", aunMessage: { action: "origin", nativeSessionId: "original" } });
    assert.equal(response.aunMessage.state, "delivered");
  } finally { client.close(); }
});

async function tick(t: import("node:test").TestContext, seconds = 1): Promise<void> {
  for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await flush(); }
}
async function disconnected(client: any): Promise<Error> {
  return client.cdp("Runtime.evaluate").then(() => assert.fail("断线调用必须失败"), (error: Error) => error);
}

test("WorkBuddy 未确认提交时按短期限结束，已确认生成时继续等待且只交付实际回复", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  client.conversationState = async () => "match";
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  let submitted = false;
  let finished = false;
  client.evaluate = async (expression: string) => !expression.includes("finished:") || JSON.stringify(submitted ? [
    { id: "user-new", userText: "原请求", generating: !finished },
    ...(finished ? [{ id: "reply-new", userId: "user-new", text: "实际回复", finished: true }] : []),
  ] : []);
  const messages: string[] = [];
  const run = (timeoutMs: number) => client.waitForReply(new Set(), timeoutMs, undefined, undefined, "peer", async (text: string) => { messages.push(text); }, undefined, "original", undefined, false, "原请求", {});
  const unconfirmed = assert.rejects(run(1_200_000), /已等待 30 秒.*尚未确认本轮用户消息/);
  await tick(t, 30);
  await unconfirmed;
  submitted = true;
  const active = run(3000);
  await tick(t, 5);
  finished = true;
  await tick(t);
  assert.deepEqual(await active, { text: "实际回复" });
  assert.deepEqual(messages, ["实际回复"]);
});

for (const loading of ["侧栏和输入框缺失", "输入框缺失", "侧栏缺失", "输入组件标识缺失", "输入组件与侧栏未同步"]) {
  test(`WorkBuddy ${loading}时状态未知，恢复后只读取原任务`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const client = new WorkbuddyCdpClient() as any;
    let ready = false;
    let bodyReads = 0;
    let complete = false;
    const messages: string[] = [];
    const message = { getAttribute: () => "reply", querySelector: (selector: string) => selector === "[data-assistant-content]" ? { innerText: "原任务结果" } : {}, querySelectorAll: () => [] };
    const editor = { __reactFiberTest: { memoizedProps: { get viewConversationId() { return !ready && loading === "输入组件标识缺失" ? null : "original"; } } } };
    client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
      querySelectorAll: (selector: string) => {
        if (selector === "[data-conversation-id]") {
          if (!ready && (loading === "侧栏缺失" || loading === "侧栏和输入框缺失")) return [];
          return [{ className: "_selected_", getAttribute: () => !ready && loading === "输入组件与侧栏未同步" ? "old" : "original" }];
        }
        if (selector === ".cr-agent[data-message-id]") { bodyReads++; return [message]; }
        return [];
      },
      querySelector: (selector: string) => selector.includes("contenteditable") && (ready || !["输入框缺失", "侧栏和输入框缺失"].includes(loading)) ? editor : null,
    } });
    client.connect = () => assert.fail("状态未知不能重启连接或桌面");
    client.cdp = () => assert.fail("状态未知不能重新发送任务");
    const result = client.waitForReply(new Set(), 60_000, undefined, undefined, "peer", async (text: string) => { messages.push(text); }, undefined, "original").then((value: unknown) => { complete = true; return value; });
    void result.catch(() => undefined);
    await tick(t);
    assert.equal(complete, false);
    assert.equal(bodyReads, 0);
    assert.deepEqual(messages, []);
    ready = true;
    await tick(t);
    assert.deepEqual(await result, { text: "原任务结果" });
    assert.ok(bodyReads > 0);
  });
}

test("WorkBuddy 发送前页面会话状态未知时等待原会话恢复，且只发送一次", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient({ timeoutMs: 5000 }) as any;
  let ready = false;
  let sends = 0;
  let inputs = 0;
  const editor = { innerText: "", focus() {}, __reactFiberTest: { memoizedProps: { viewConversationId: "original" } } };
  const button = { disabled: false, click() { sends++; } };
  client.evaluate = async (expression: string) => runInNewContext(expression, { window: { getSelection() {} }, document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" && ready ? [{ className: "_selected_", getAttribute: () => "original" }] : [],
    querySelector: (selector: string) => selector.includes("contenteditable") ? ready ? editor : null : selector.includes('button[aria-label="发送"]') ? button : null,
    createRange: () => ({ selectNodeContents() {} }),
  } });
  client.cdp = async (method: string, params: any) => { if (method === "Input.insertText") { inputs++; editor.innerText = params.text; } };
  client.waitForReply = async () => ({ text: "原会话回复" });
  const result = client.complete({ task: "继续", sessionId: "peer" }, undefined, false, "original");
  await tick(t);
  assert.equal(inputs, 0);
  assert.equal(sends, 0);
  ready = true;
  await tick(t);
  assert.deepEqual(await result, { text: "原会话回复" });
  assert.equal(inputs, 1);
  assert.equal(sends, 1);
});

test("WorkBuddy 会话状态持续未知时不发等待消息并按原截止时间返回具体原因", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient({ port: 19229 }) as any;
  const messages: string[] = [];
  client.evaluate = async (expression: string) => runInNewContext(expression, { document: { querySelectorAll: () => [], querySelector: () => null } });
  client.connect = () => assert.fail("页面状态未知不能重启 CDP");
  const result = assert.rejects(client.waitForReply(new Set(), 60_000, undefined, undefined, "peer", async (text: string) => { messages.push(text); }, undefined, "original"), /WORKBUDDY_REPLY_TIMEOUT.*状态未知.*19229/);
  void result.catch(() => undefined);
  await tick(t, 31);
  assert.deepEqual(messages, []);
  await tick(t, 29);
  await result;
});

test("WorkBuddy CDP 重连后页面未挂载时继续等待原任务，不消耗剩余重连次数", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const failure = await disconnected(client);
  let connected = false;
  let ready = false;
  let reconnects = 0;
  client.conversationState = async () => { if (!connected) throw failure; return ready ? "match" : "unknown"; };
  client.connect = async () => { connected = true; reconnects++; };
  client.conversationId = async () => ready ? "original" : undefined;
  client.evaluate = async () => JSON.stringify([{ id: "reply", text: "重连后原任务结果", finished: true, conversationId: "original" }]);
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  const result = client.waitForReply(new Set(), 60_000, undefined, undefined, "peer", undefined, undefined, "original");
  void result.catch(() => undefined);
  await tick(t, 5);
  assert.equal(reconnects, 1);
  ready = true;
  await tick(t);
  assert.deepEqual(await result, { text: "重连后原任务结果" });
});

test("WorkBuddy 产物读取期间页面卸载时丢弃本次结果，恢复后重新核验原任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  let ready = true;
  let downloads = 0;
  let complete = false;
  const message = {
    getAttribute: () => "reply",
    querySelector: (selector: string) => selector === "[data-assistant-content]" ? { innerText: "原任务附件" } : selector === ".artifact-slot-panel" ? null : {},
    querySelectorAll: () => [{ getAttribute: () => "file:///result.txt" }],
  };
  client.evaluate = async (expression: string) => runInNewContext(expression, { URL, btoa, fetch: async () => { if (++downloads === 1) ready = false; return new Response("原任务文件", { headers: { "content-type": "text/plain" } }); }, document: {
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => "original" }] : selector === ".cr-agent[data-message-id]" ? [message] : [],
    querySelector: (selector: string) => selector.includes("contenteditable") && ready ? {} : null,
  } });
  const result = client.waitForReply(new Set(), 60_000, undefined, undefined, "peer", undefined, undefined, "original").then((value: any) => { complete = true; return value; });
  void result.catch(() => undefined);
  await tick(t);
  assert.equal(downloads, 1);
  assert.equal(complete, false);
  ready = true;
  await tick(t);
  const response = await result;
  assert.equal(response.text, "原任务附件");
  assert.equal(response.attachments[0].filename, "result.txt");
  assert.equal(Buffer.from(response.attachments[0].data).toString(), "原任务文件");
  assert.equal(downloads, 2);
});

test("WorkBuddy 等待超过一分钟也不发送周期聊天消息，最终结果正常回传", async t => {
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
  assert.deepEqual(messages, []);
  await tick(t, 30);
  assert.deepEqual(messages, []);
  finished = true;
  await tick(t);
  assert.deepEqual(await result, { text: "完成结果" });
  await tick(t, 60);
  assert.deepEqual(messages, ["完成结果"]);
});

for (const source of ["正文", "内部思考"] as const) test(`WorkBuddy ${source}流更新延长空闲期限，停止更新后仍会超时`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const messages: string[] = [];
  let progress = 1;
  let settled = false;
  client.evaluate = async () => JSON.stringify([{ id: "new", text: source === "正文" ? `结果${progress}` : "", reasoningLength: source === "内部思考" ? progress : 0, finished: false, stopped: false }]);
  client.readInteraction = async () => undefined;
  const result = assert.rejects(client.waitForReply(new Set(), 4000, undefined, undefined, "peer", async (text: string) => { messages.push(text); }), /WORKBUDDY_REPLY_TIMEOUT/).then(() => { settled = true; });
  await tick(t, 3);
  progress++;
  await tick(t, 3);
  assert.equal(settled, false, "真实流更新后不能按最初截止时间终止");
  await tick(t, 2);
  await result;
  if (source === "内部思考") assert.deepEqual(messages, [], "内部思考仅用于存活判断，不能转成聊天消息");
  else assert.ok(messages.every(text => /^结果\d+$/.test(text)));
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
    client.conversationState = async () => "match";
    client.readInteraction = async () => undefined;
    client.readArtifacts = async () => [attachment];
    client.evaluate = async (expression: string) => {
      if (expression.includes("finished:")) {
        polls++;
        if (polls === 3 && kind !== "发送确认丢失") throw failure;
        return JSON.stringify([{ id: "submitted-user", userText: "生成 PDF", text: "", finished: false }, { id: "new", text: "已完成第一步", finished: polls >= 4, stopped: false, conversationId: "original" }]);
      }
      if (expression.includes("button.click(); return true;")) { sends++; if (kind === "发送确认丢失") throw failure; }
      if (expression.includes(".map(element => ({ id:")) return "[]";
      return true;
    };
    const result = client.complete({ task: "生成 PDF", sessionId: "peer", timeoutMs: 20_000, onMessage: async (text: string) => { messages.push(text); } }, undefined, false, "original");
    void result.catch(() => undefined);
    await flush();
    await tick(t, 5);
    assert.deepEqual(await result, { text: "已完成第一步", attachments: [attachment] });
    assert.equal(reconnects, 1);
    assert.equal(inputs, 1);
    assert.equal(sends, 1);
    assert.equal(messages.filter(text => text === "已完成第一步").length, 1);
    assert.ok(messages.some(text => /CDP.*恢复/.test(text)));
  });
}

for (const kind of ["点击未生效", "发送回执丢失且未提交", "发送回执丢失但已提交", "正常提交"] as const) {
  for (const native of [false, true]) {
    for (const oldVisible of [true, false]) {
      test(`WorkBuddy ${kind}时只交付本轮用户消息之后的回复，不交付延迟挂载的历史（${native ? "新版独立用户节点" : "旧版用户节点"}，旧用户消息${oldVisible ? "已挂载" : "未挂载"}）`, async t => {
        t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
        const client = new WorkbuddyCdpClient({ timeoutMs: 1000 }) as any;
        const failure = await disconnected(client);
        const submitted = kind === "正常提交" || kind === "发送回执丢失但已提交";
        let attempted = false; let sends = 0; let reconnects = 0; let artifactReads = 0; let polls = 0;
        const messages: string[] = [];
        const task = "核对当前任务";
        const editor = { innerText: "", focus() {}, cloneNode() { return { textContent: this.innerText, querySelectorAll: () => [] }; }, __reactFiberTest: { memoizedProps: { viewConversationId: "original" } } };
        const message = (id: string, text: string, user = false) => ({
          getAttribute: (attribute: string) => attribute === "data-user-message-id" && native ? user ? id : id.startsWith("old") ? "old-user" : "current-user"
            : attribute === "data-message-id" && (!user || !native) ? id : null,
          querySelector: (selector: string) => selector === (user ? native ? ".cr-user-content" : "[data-user-content]" : "[data-assistant-content]") ? { innerText: text }
            : selector.includes("conversation-finished-footer") && !user && (!submitted || polls >= 2) ? {} : null,
          querySelectorAll: () => [],
        });
        // 旧请求与新请求正文相同，不能只按文本或助手 ID 判断提交成功。
        const oldUser = message("old-user", task, true);
        const oldReply = message("old-reply", "历史结果，不能交付");
        const user = message("current-user", task, true);
        const reply = message("current-reply", "本轮真实结果");
        const button = { disabled: false, click() { if (submitted) editor.innerText = ""; } };
        client.cdp = async (method: string, params: any) => { if (method === "Input.insertText") editor.innerText = params.text; };
        client.connect = async () => { reconnects++; };
        client.readArtifacts = async (ids: Set<string>) => { artifactReads++; assert.deepEqual([...ids], ["current-reply"]); return []; };
        client.evaluate = async (expression: string) => {
          if (expression.includes("finished:")) polls++;
          if (expression.includes("button.click(); return true;")) {
            attempted = true; sends++;
            if (kind === "发送回执丢失且未提交") throw failure;
            const result = evaluate(expression);
            if (kind === "发送回执丢失但已提交") throw failure;
            return result;
          }
          return evaluate(expression);
        };
        const evaluate = (expression: string) => runInNewContext(expression, { window: { getSelection() {} }, document: {
          querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [{ className: "_selected_", getAttribute: () => "original" }]
            : selector === ".cr-agent[data-message-id],.cr-self-message[data-user-message-id]" || selector === ".cr-agent[data-message-id]" ?
              (attempted ? [oldUser, oldReply, ...(submitted ? [user, reply] : [])] : oldVisible ? [oldUser] : []).filter(item => !native ||
                (item !== oldUser && item !== user) || selector.includes("cr-self-message") && polls < 2) : [],
          querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('button[aria-label="发送"]') ? button : null,
          createRange: () => ({ selectNodeContents() {} }),
        } });
        const result = client.complete({ task, sessionId: "peer", timeoutMs: 3000, onMessage: async (text: string) => { messages.push(text); } }, undefined, false, "original");
        const checked = submitted ? result.then((response: unknown) => assert.deepEqual(response, { text: "本轮真实结果" }))
          : assert.rejects(result, /尚未确认本轮用户消息.*未返回历史/);
        void checked.catch(() => undefined);
        await flush();
        await tick(t, 4);
        await checked;
        assert.equal(sends, 1);
        assert.equal(reconnects, kind.includes("回执") ? 1 : 0);
        assert.equal(artifactReads, submitted ? 1 : 0);
        assert.ok(messages.every(text => !text.includes("历史结果")));
        assert.equal(messages.filter(text => text === "本轮真实结果").length, submitted ? 1 : 0);
      });
    }
  }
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

test("WorkBuddy 正文增量在桌面仍生成时立即转发", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const chunks: Array<{ text: string; options?: { delta?: boolean } }> = [];
  let polls = 0;
  client.evaluate = async () => {
    polls++;
    const text = ["图", "图标", "图标完成"][Math.min(polls - 1, 2)];
    return JSON.stringify([{ id: "new", text, finished: polls >= 3, stopped: false }]);
  };
  client.readInteraction = async () => undefined;
  client.readArtifacts = async () => [];
  const result = client.waitForReply(new Set(), 5000, undefined, undefined, "peer", async (text: string, options: { delta?: boolean }) => {
    chunks.push({ text, options });
  });

  await flush();
  await tick(t);
  assert.deepEqual(chunks, [{ text: "图", options: { delta: true } }]);
  await tick(t);
  assert.deepEqual(chunks, [
    { text: "图", options: { delta: true } },
    { text: "标", options: { delta: true } },
  ]);
  await tick(t);
  assert.deepEqual(await result, { text: "图标完成" });
  assert.deepEqual(chunks, [
    { text: "图", options: { delta: true } },
    { text: "标", options: { delta: true } },
    { text: "完成", options: { delta: true } },
  ]);
});

test("WorkBuddy 流式正文和积分选择返回完整结果，原话题可继续且只确认一次", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  const chunks: Array<{ text: string; options?: { delta?: boolean } }> = [];
  let polls = 0;
  let clicks = 0;
  client.cdp = async () => assert.fail("继续待确认任务不能重新输入消息");
  client.evaluate = async (expression: string) => {
    if (expression.includes("finished:")) {
      polls++;
      return JSON.stringify(polls < 3 ? [
        { id: "first", text: "已准备素材", finished: true, stopped: true },
        { id: "second", text: polls === 1 ? "视频" : "视频已准备", finished: false, stopped: false },
      ] : [{ id: "second", text: "视频已生成", finished: true, stopped: true }]);
    }
    if (expression.includes("option.click")) { clicks++; return true; }
    if (expression.includes("JSON.stringify")) return '["first","second"]';
    return true;
  };
  client.readInteraction = async () => polls === 2 ? {
    prompt: "积分消耗较高，确认生成？", options: ["确认", "拒绝"], messageId: "second", initialText: "视频已准备",
  } : undefined;
  client.readArtifacts = async () => [];
  const result = client.waitForReply(new Set(), 5000, undefined, undefined, "member-topic", async (text: string, options?: { delta?: boolean }) => { chunks.push({ text, options }); });
  await tick(t);
  assert.deepEqual(chunks, [{ text: "已准备素材\n\n视频", options: { delta: true } }]);
  await tick(t);
  assert.deepEqual(await result, { text: "已准备素材\n\n视频已准备\n\n积分消耗较高，确认生成？\n1. 确认\n2. 拒绝" });
  assert.equal(client.pendingInteractionSessionId(), "member-topic");
  assert.equal(chunks.map(item => item.text).join(""), "已准备素材\n\n视频已准备");
  assert.deepEqual(await client.complete({ task: "0", sessionId: "member-topic" }), { text: "积分消耗较高，确认生成？\n1. 确认\n2. 拒绝" });
  assert.equal(clicks, 0, "无效选项不能确认积分消费");
  const continued = client.complete({ task: "1", sessionId: "member-topic" });
  await flush();
  await tick(t);
  assert.deepEqual(await continued, { text: "视频已生成" });
  assert.equal(clicks, 1);
  assert.equal(client.pendingInteractionSessionId(), undefined);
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
  client.conversationState = async () => { if (!polls) { polls++; throw failure; } return "mismatch"; };
  client.activateConversation = () => assert.fail("重连不得切换桌面任务");
  const result = assert.rejects(client.waitForReply(new Set(), 20_000, undefined, undefined, "peer", undefined, undefined, "original"), /WORKBUDDY_CDP_RECOVERY_FAILED.*会话.*不一致/);
  void result.catch(() => undefined);
  await tick(t, 5);
  await result;
  assert.equal(polls, 1);
});

test("WorkBuddy 真实可见正文发送失败不触发 CDP 重连", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const client = new WorkbuddyCdpClient() as any;
  client.evaluate = async () => JSON.stringify([{ id: "new", text: "可见正文", finished: false, stopped: false }]);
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

test("WorkBuddy CDP 读取阻塞期间不发送周期等待聊天消息", async t => {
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
    assert.deepEqual(messages, []);
  } finally {
    release(JSON.stringify([{ id: "new", text: "完成结果", finished: true }]));
    await result;
  }
  await tick(t, 60);
  assert.deepEqual(messages, ["完成结果"]);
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

import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";
import { AgentOperationError } from "../src-ts/agent";
import { DesktopProcessManager } from "../src-ts/desktop-process-manager";

function page() {
  const state = { selected: "original" as string | undefined, messages: 2, clicks: 0 };
  const editor = { cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }), querySelector: () => ({}) };
  const task = { matches: () => true, get className() { return state.selected === "saved" ? "_selected_" : ""; }, getAttribute: () => "saved", click() { state.clicks++; state.selected = "saved"; } };
  const selected = { get className() { return state.selected && state.selected !== "saved" ? "_selected_" : ""; }, getAttribute: () => state.selected };
  const create = { textContent: "新建任务", disabled: false, getAttribute: () => null, getClientRects: () => [{}], click() { state.clicks++; state.selected = undefined; state.messages = 0; } };
  return { state, document: {
    querySelector: () => editor,
    querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? [selected, task] : selector === ".cr-agent[data-message-id]" ? Array(state.messages).fill({}) : selector.startsWith("button,") ? [create] : [],
  } };
}

function transport(drop: (expression: string) => boolean, initialPage = page()) {
  const client = new WorkbuddyCdpClient({ port: 19229, timeoutMs: 20 }) as any;
  const sandbox: Record<string, any> = { document: initialPage.document, location: { href: "https://workbuddy.test/" } };
  const state = { reconnects: 0, closes: 0, losePage: false, reconnectError: undefined as Error | undefined, onConnect: () => {} };
  const socket = () => ({ readyState: WebSocket.OPEN, close() { state.closes++; }, send(raw: string) {
    const { id, params } = JSON.parse(raw);
    const lose = drop(params.expression);
    void Promise.resolve().then(() => runInNewContext(params.expression, sandbox)).then(
      value => { if (!lose) client.onMessage(JSON.stringify({ id, result: { result: { value } } })); },
      error => { if (!lose) client.onMessage(JSON.stringify({ id, result: { exceptionDetails: { text: error.message } } })); },
    );
  } });
  client.socket = socket();
  client.connect = async () => {
    state.reconnects++;
    state.onConnect();
    if (state.reconnectError) throw state.reconnectError;
    if (state.losePage) runInNewContext("for (const key of Object.keys(globalThis)) if (key.startsWith('__agentBridgeEvaluation_')) delete globalThis[key]", sandbox);
    client.socket = socket();
  };
  return { client, state, sandbox, page: initialPage.state };
}

test("WorkBuddy 准备会话读取超时后重连并读取最新标识", async () => {
  let dropped = false;
  const fixture = transport(expression => expression.includes("_selected_") && !dropped && (dropped = true));
  const notices: string[] = [];
  fixture.state.onConnect = () => { fixture.page.selected = "saved"; };
  try {
    assert.equal(await fixture.client.conversationId({ onMessage: async (message: string) => { notices.push(message); } }), "saved");
    assert.equal(fixture.state.reconnects, 1);
    assert.equal(fixture.page.clicks, 0);
    assert.ok(notices.some(message => /准备.*恢复|会话.*恢复/.test(message)));
  } finally { fixture.client.close(); }
});

test("WorkBuddy 经后台共享 CDP 连接重读会话并找回已执行的新建回执", async () => {
  const fixture = page();
  const sandbox = { document: fixture.document, location: { href: "https://workbuddy.test/" }, localStorage: { getItem() {}, setItem() {} } };
  const lifecycle = new AbortController();
  const host = new DesktopProcessManager().forPlugin(lifecycle.signal, () => {});
  let connections = 0;
  let readLost = false;
  let createCommands = 0;
  class Socket {
    readyState: number = WebSocket.CONNECTING;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      connections++;
      queueMicrotask(() => {
        if (this.readyState !== WebSocket.CONNECTING) return;
        this.readyState = WebSocket.OPEN;
        this.onopen?.();
      });
    }
    send(raw: string) {
      const { id, params } = JSON.parse(raw);
      const expression: string = params.expression;
      const loseRead = !readLost && expression.includes("const conversations = globalThis.wb?.conversations");
      const loseCreate = expression.includes("button.click()") && ++createCommands === 1;
      const reply = (result: unknown) => this.onmessage?.({ data: JSON.stringify({ id, result }) });
      void Promise.resolve().then(() => runInNewContext(expression, sandbox)).then(value => {
        if (loseRead) { readLost = true; fixture.state.selected = "saved"; }
        if (loseRead || loseCreate) this.close();
        else reply({ result: { value } });
      }, (error: Error) => reply({ exceptionDetails: { text: error.message } }));
    }
    close() { this.readyState = WebSocket.CLOSED; this.onclose?.(); }
  }
  const client = new WorkbuddyCdpClient({
    port: 19229,
    timeoutMs: 1000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "WorkBuddy", webSocketDebuggerUrl: "ws://127.0.0.1:19229/devtools/page/workbuddy" }])),
    createCdp: options => host.createCdp!({ ...options, webSocket: () => new Socket() as unknown as WebSocket }),
  });
  let initializations = 0;
  (client as any).initializeCollaboration = async () => { initializations++; };
  try {
    await client.connect();
    assert.equal(await client.conversationId(), "saved");
    assert.equal(connections, 2);
    await client.createTask();
    assert.equal(connections, 3);
    assert.equal(createCommands, 1);
    assert.equal(fixture.state.clicks, 1);
    assert.equal(await client.conversationId(), undefined);
    assert.equal(initializations, 3, "原页面每次重连都要恢复协作初始化");
  } finally { lifecycle.abort(); }
});

test("WorkBuddy 新建任务前的忙闲检查超时后重连并检查当前会话", async () => {
  let dropped = false;
  const fixture = transport(expression => expression.includes("waiting: Boolean") && !dropped && (dropped = true));
  fixture.state.onConnect = () => { fixture.page.selected = "saved"; };
  try {
    const state = await fixture.client.historyAvailability({ signal: new AbortController().signal });
    assert.equal(state.conversationId, "saved");
    assert.equal(fixture.state.reconnects, 1);
    assert.equal(fixture.page.clicks, 0);
  } finally { fixture.client.close(); }
});

test("WorkBuddy 原生协作新建已执行但 CDP 回包丢失时只恢复原创建结果", async () => {
  const fixture = transport(expression => expression.includes("conversations?.create("));
  let creates = 0;
  let nativeId: string | undefined;
  fixture.client.historyAvailability = async () => ({ waiting: false, generating: false });
  fixture.client.waitFor = async () => true;
  fixture.sandbox.document.querySelector = () => null;
  fixture.sandbox.wb = {
    conversations: {
      get currentId() { return nativeId; },
      create: async ({ conversationId }: { conversationId: string }) => {
        creates++;
        nativeId = conversationId;
        return { info: { id: conversationId } };
      },
    },
    navigation: { goto: async () => undefined },
  };
  fixture.sandbox.__wbInvoke = async () => ({ info: { id: nativeId, transport: "local" }, sourceInstanceId: "desktop" });
  try {
    assert.equal(await fixture.client.createCollaborationTask(), nativeId);
    assert.equal(creates, 1);
    assert.equal(fixture.state.reconnects, 1);
  } finally { fixture.client.close(); }
});

for (const operation of ["旧会话切换", "新建任务"]) {
  test(`WorkBuddy ${operation}已点击但回包丢失时取回原结果，不重复点击`, async () => {
    let dropped = false;
    const fixture = transport(expression => expression.includes("button.click()") && !dropped && (dropped = true));
    try {
      if (operation === "旧会话切换") await fixture.client.activateConversation("saved");
      else await fixture.client.createTask();
      assert.equal(fixture.state.reconnects, 1);
      assert.equal(fixture.page.clicks, 1);
      assert.equal(fixture.page.selected, operation === "旧会话切换" ? "saved" : undefined);
      assert.deepEqual(Object.keys(fixture.sandbox).filter(key => key.startsWith("__agentBridgeEvaluation_")), []);
    } finally { fixture.client.close(); }
  });
}

test("WorkBuddy 新建点击记录丢失时明确状态未知，不重新新建", async () => {
  let dropped = false;
  const fixture = transport(expression => expression.includes("button.click()") && !dropped && (dropped = true));
  fixture.state.losePage = true;
  try {
    await assert.rejects(fixture.client.createTask(), /执行结果.*未知|执行记录.*丢失/);
    assert.equal(fixture.state.reconnects, 1);
    assert.equal(fixture.page.clicks, 1);
  } finally { fixture.client.close(); }
});

test("WorkBuddy 会话准备三次重连失败保留阶段、端口及首次和最后故障", async () => {
  const fixture = transport(() => true);
  fixture.state.reconnectError = new Error("LAST_ECONNREFUSED");
  try {
    await assert.rejects(fixture.client.conversationId(), /WORKBUDDY_CDP_RECOVERY_FAILED.*会话.*19229.*Runtime.evaluate.*LAST_ECONNREFUSED/);
    assert.equal(fixture.state.reconnects, 3);
    assert.equal(fixture.page.clicks, 0);
  } finally { fixture.client.close(); }
});

test("WorkBuddy 会话准备恢复期间取消后不再读写页面", async () => {
  let dropped = false;
  const fixture = transport(expression => expression.includes("_selected_") && !dropped && (dropped = true));
  const controller = new AbortController();
  fixture.state.onConnect = () => controller.abort(new Error("用户取消会话准备"));
  try {
    await assert.rejects(fixture.client.conversationId({ signal: controller.signal }), /用户取消会话准备/);
    assert.equal(fixture.state.reconnects, 1);
    assert.equal(fixture.page.clicks, 0);
  } finally { fixture.client.close(); }
});

test("WorkBuddy 准备阶段普通页面错误不进入重连", async () => {
  const fixture = transport(() => false);
  fixture.sandbox.document.querySelectorAll = () => { throw new Error("PAGE_JS_FAILED"); };
  try {
    await assert.rejects(fixture.client.conversationId(), /PAGE_JS_FAILED/);
    assert.equal(fixture.state.reconnects, 0);
  } finally { fixture.client.close(); }
});

test("WorkBuddy 新建点击阶段恢复失败仍保留错误码和具体阶段", async () => {
  const fixture = transport(expression => expression.includes("button.click()"));
  fixture.state.reconnectError = new Error("LAST_ECONNREFUSED");
  try {
    await assert.rejects(fixture.client.createTask(), (error: unknown) => {
      assert.ok(error instanceof AgentOperationError);
      assert.equal(error.code, "WORKBUDDY_CDP_RECOVERY_FAILED");
      assert.match(error.stage, /新建并校验.*19229/);
      assert.match(error.message, /Runtime.evaluate.*LAST_ECONNREFUSED/);
      return true;
    });
    assert.equal(fixture.page.clicks, 1);
    assert.equal(fixture.state.reconnects, 3);
  } finally { fixture.client.close(); }
});

test("WorkBuddy 非会话准备的页面动作超时不自动重放", async () => {
  const fixture = transport(expression => expression.includes("sends++"));
  fixture.sandbox.sends = 0;
  try {
    await assert.rejects(fixture.client.evaluate("sends++"), /Runtime.evaluate.*超时/);
    assert.equal(fixture.state.reconnects, 0);
    assert.equal(fixture.sandbox.sends, 1);
  } finally { fixture.client.close(); }
});

test("WorkBuddy 准备轮询即使调度已到期限也至少核验一次页面", async t => {
  const fixture = transport(() => false);
  fixture.client.timeoutMs = 1;
  let clock = 0;
  t.mock.method(Date, "now", () => ++clock);
  try {
    assert.equal(await fixture.client.waitFor("true", "不应跳过首次核验"), true);
  } finally { fixture.client.close(); }
});

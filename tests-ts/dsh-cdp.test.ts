import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { AgentRequest } from "../src-ts/agent";
import { DshCdpClient } from "../src-ts/plugins/dsh/cdp-client";
import { DesktopCdp } from "../src-ts/desktop-cdp";

class FakeWebSocket {
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  state = { sessionId: "dsh-session-1", editorText: "", conversationText: "已有历史", progressText: "", taskError: "", busy: false, turnCount: 1, blank: false, pendingAttachments: [] as string[], sendEnabled: true, attachmentError: "" };
  flowNodes = [
    { kind: "user", text: "已有历史\n12:00", userText: "已有历史" },
    { kind: "assistant-step", part: "response", text: "旧回复" },
    { kind: "turn-tail", text: "12:00" },
  ];
  messages = ["已有历史"];
  pendingAttachmentLabel = "待发送附件";
  inserted = "";
  readonly sessionRows = ["dsh-session-1", "dsh-session-2"];
  hiddenSession = false;
  workspaceExpanded = true;
  overflowExpanded = true;

  constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  send(raw: string): void {
    const request = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
    this.sent.push(request);
    if (request.method === "Input.insertText") {
      this.inserted = String(request.params.text);
      this.state.editorText = this.inserted;
    }
    if (request.method === "Input.dispatchKeyEvent" && request.params.type === "keyDown" && request.params.key === "Enter") {
      this.messages.push(this.inserted, "桌面模型回复");
      this.flowNodes.push(
        { kind: "user", text: `${this.inserted}\n13:15`, userText: this.inserted },
        { kind: "turn-process", text: "已完成\n已完成，用时 1 秒" },
        { kind: "assistant-step", part: "reasoning", text: "内部思考" },
        { kind: "assistant-step", part: "response", text: "桌面模型回复" },
        { kind: "turn-tail", text: "13:15" },
      );
      this.state.conversationText = `${this.messages.join("\n\n")}\n13:15\n已完成，用时 1 秒\n13:15`;
      this.state.editorText = "";
      this.state.turnCount++;
    }
    if (request.method === "DOM.setFileInputFiles") {
      this.state.pendingAttachments = (request.params.files as string[]).map(path => path.replaceAll("\\", "/").split("/").at(-1)!);
    }
    const expression = String(request.params.expression);
    const value = request.method === "Runtime.evaluate"
      ? expression.includes("mabDshQuestion") ? null : expression.includes("[data-conversation-content]")
        ? JSON.stringify({ ...this.state, conversationText: expression.includes('[data-chat-flow-kind="user"]')
          ? this.flowNodes.filter(node => (node.kind === "user" || node.kind === "assistant-step") && node.part !== "reasoning").map(node => node.kind === "user" && expression.includes("conversation.user.text.node") ? node.userText : node.text).join("\n\n")
          : this.flowNodes.map(node => node.text).join("\n\n"), progressText: this.flowNodes.filter(node => node.kind === "assistant-step").map(node => node.text).join("\n\n"), pendingAttachments: expression.includes(`aria-label*=\"${this.pendingAttachmentLabel}\"`) ? this.state.pendingAttachments : [] })
        : expression.includes("new session")
          ? (() => { this.state.sessionId = "dsh-session-2"; this.state.blank = true; this.state.turnCount = 0; this.state.conversationText = ""; return true; })()
          : expression.includes("const id =")
          ? Function("document", `return ${expression}`)({
            querySelectorAll: (selector: string) => {
              const node = (key: string, click: () => void) => ({
                getAttribute: (attribute: string) => attribute === "data-row-key" ? key : null,
                matches: (value: string) => value.includes('[role="treeitem"]'),
                closest: () => null,
                click,
              });
              if (selector.includes('[data-row-key^="workspace:"]')) return this.workspaceExpanded ? [] : [node("workspace:test", () => { this.workspaceExpanded = true; })];
              if (selector.includes('[data-row-key^="overflow:"]')) return this.overflowExpanded ? [] : [node("overflow:test", () => { this.overflowExpanded = true; })];
              return (this.hiddenSession && (!this.workspaceExpanded || !this.overflowExpanded) ? ["dsh-session-1"] : this.sessionRows).map(id => node(`session:${id}`, () => { this.state.sessionId = id; }));
            },
          })
          : true
      : undefined;
    const result = request.method === "Runtime.evaluate" ? { result: { value } }
      : request.method === "DOM.getDocument" ? { root: { nodeId: 1 } }
        : request.method === "DOM.querySelector" ? { nodeId: 2 }
          : {};
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) }));
  }
  close(): void { this.readyState = 3; this.onclose?.(); }
}

test("DSH 共享连接在提交回执或回读中断后找回原任务，只提交一次", async () => {
  for (const phase of ["提交", "回读"]) {
    const sockets: FakeWebSocket[] = [];
    const lifecycle = new AbortController();
    let dropped = false;
    class Socket extends FakeWebSocket {
      override send(raw: string): void {
        super.send(raw);
        const { method, params } = JSON.parse(raw);
        const isRead = method === "Runtime.evaluate" && String(params.expression).includes("[data-conversation-content]");
        if (!dropped && this.state.turnCount > 1 && (phase === "提交" ? method === "Input.dispatchKeyEvent" : isRead)) {
          dropped = true;
          this.close();
        }
      }
    }
    const client = new DshCdpClient({ timeoutMs: 3000, connectionTimeoutMs: 1000,
      fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
      createCdp: options => new DesktopCdp({ ...options, webSocket: () => {
        const socket = new Socket();
        if (sockets[0]) { socket.state = sockets[0].state; socket.messages = sockets[0].messages; socket.flowNodes = sockets[0].flowNodes; }
        sockets.push(socket);
        return socket as unknown as WebSocket;
      } }, lifecycle.signal),
    });
    try {
      await client.connect();
      const result = await client.complete({ task: "回读原任务", timeoutMs: 3000 });
      assert.equal(result.text, "桌面模型回复");
      assert.equal(dropped, true);
      assert.equal(sockets.length, 2);
      assert.equal(sockets.flatMap(socket => socket.sent).filter(item => item.method === "Input.dispatchKeyEvent" && item.params.type === "keyDown").length, 1);
    } finally { lifecycle.abort(); client.close(); }
  }
});

test("DSH 当前轮次额度错误原样报告，不当作空回复或重发任务", async () => {
  class QuotaWebSocket extends FakeWebSocket {
    override send(raw: string): void {
      super.send(raw);
      const request = JSON.parse(raw);
      if (request.method === "Input.dispatchKeyEvent" && request.params.type === "keyDown") {
        this.state.taskError = "本轮运行失败\n当前请求的额度已用尽\nACCOUNT_QUOTA";
        this.flowNodes = this.flowNodes.filter(node => node.kind !== "assistant-step");
      }
    }
  }
  let socket!: QuotaWebSocket;
  const client = new DshCdpClient({ timeoutMs: 3000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new QuotaWebSocket()) as unknown as WebSocket });
  try {
    await client.connect();
    await assert.rejects(client.complete({ task: "只回复校验码" }), /DSH 桌面任务失败：[\s\S]*ACCOUNT_QUOTA[\s\S]*任务已提交，未重发/);
    assert.equal(socket.sent.filter(item => item.method === "Input.insertText").length, 1);
  } finally { client.close(); }
});

test("DSH 原生错误只取当前轮次，不匹配历史错误和模型正文", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket });
  try {
    await client.connect();
    const expression = String(socket.sent.find(item => String(item.params.expression).startsWith("JSON.stringify"))!.params.expression);
    let turn = "2";
    const error = (id: string, text: string) => ({ getAttribute: () => id, innerText: text });
    const content = { getAttribute: () => "session-1", querySelectorAll: (selector: string) => {
      if (selector.includes('turn-error')) return [error("1", "历史 ACCOUNT_QUOTA"), error("2", "本轮 ACCOUNT_QUOTA")];
      if (selector === '[data-chat-flow-kind="user"][data-chat-turn]') return [{ getAttribute: () => turn }];
      return [];
    } };
    const document = { querySelector: (selector: string) => selector.includes('data-conversation-content') ? content : null, querySelectorAll: () => [] };
    const read = () => JSON.parse(runInNewContext(expression, { document })).taskError;
    assert.equal(read(), "本轮 ACCOUNT_QUOTA");
    turn = "3";
    assert.equal(read(), "");
  } finally { client.close(); }
});

test("DSH CDP 超时丢弃旧连接，旧关闭事件不破坏新连接", async () => {
  class HangingWebSocket extends FakeWebSocket {
    hang = false;
    override send(raw: string): void {
      if (this.hang && JSON.parse(raw).method === "Runtime.evaluate") { this.sent.push(JSON.parse(raw)); return; }
      super.send(raw);
    }
  }
  const sockets: HangingWebSocket[] = [];
  const client = new DshCdpClient({ connectionTimeoutMs: 30,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => { const socket = new HangingWebSocket(); sockets.push(socket); return socket as unknown as WebSocket; } });
  try {
    await client.connect();
    sockets[0].hang = true;
    await assert.rejects(client.activeSession(), /DSH CDP Runtime.evaluate 超时/);
    assert.equal(client.connected(), false);
    assert.equal(sockets[0].readyState, 3);
    await client.connect();
    const reading = client.activeSession();
    sockets[0].onclose?.();
    assert.equal(await reading, "dsh-session-1");
    assert.equal(client.connected(), true);
    assert.equal(sockets.length, 2);
    assert.equal(sockets.flatMap(socket => socket.sent).some(item => item.method.startsWith("Input.")), false);
  } finally { client.close(); }
});

test("DSH 输入命令回执丢失但草稿已落地时，重连核对后只提交一次", async () => {
  class InsertAckLostWebSocket extends FakeWebSocket {
    readonly dropInsertReply: boolean;
    constructor(dropInsertReply: boolean) { super(); this.dropInsertReply = dropInsertReply; }
    override send(raw: string): void {
      const request = JSON.parse(raw) as { method: string; params: Record<string, unknown> };
      if (this.dropInsertReply && request.method === "Input.insertText") {
        this.sent.push(request);
        this.inserted = String(request.params.text);
        this.state.editorText = this.inserted;
        return;
      }
      super.send(raw);
    }
  }
  const sockets: InsertAckLostWebSocket[] = [];
  const client = new DshCdpClient({ connectionTimeoutMs: 20, timeoutMs: 3000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => {
      const socket = new InsertAckLostWebSocket(sockets.length === 0);
      if (sockets[0]) {
        socket.state = sockets[0].state;
        socket.inserted = sockets[0].inserted;
      }
      sockets.push(socket);
      return socket as unknown as WebSocket;
    } });
  try {
    await client.connect();
    const result = await client.complete({ task: "回执丢失后继续发送" });
    assert.equal(result.text, "桌面模型回复");
    assert.equal(sockets.length, 2);
    assert.equal(sockets.flatMap(socket => socket.sent).filter(item => item.method === "Input.insertText").length, 1);
    assert.equal(sockets[1].sent.filter(item => item.method === "Input.dispatchKeyEvent" && item.params.type === "keyDown").length, 1);
  } finally { client.close(); }
});

test("DSH 输入回执丢失后遇到会话、草稿或任务变化时拒绝提交", async t => {
  const cases = [
    { name: "切换会话", change: (socket: FakeWebSocket) => { socket.state.sessionId = "other"; }, error: /会话已变化/ },
    { name: "输入未生效", change: (socket: FakeWebSocket) => { socket.state.editorText = ""; }, error: /草稿内容未确认/ },
    { name: "草稿被编辑", change: (socket: FakeWebSocket) => { socket.state.editorText += "其他内容"; }, error: /草稿内容未确认/ },
    { name: "开始其他任务", change: (socket: FakeWebSocket) => { socket.state.busy = true; }, error: /原任务状态已变化/ },
    { name: "已有新轮次", change: (socket: FakeWebSocket) => { socket.state.turnCount++; }, error: /原任务状态已变化/ },
    { name: "出现其他附件", change: (socket: FakeWebSocket) => { socket.state.pendingAttachments.push("其他文件.txt"); }, error: /原任务状态已变化/ },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const sockets: FakeWebSocket[] = [];
    class AckLostSocket extends FakeWebSocket {
      override send(raw: string): void {
        const request = JSON.parse(raw);
        if (sockets[0] === this && request.method === "Input.insertText") {
          this.sent.push(request);
          this.state.editorText = String(request.params.text);
          return;
        }
        super.send(raw);
      }
    }
    const client = new DshCdpClient({ connectionTimeoutMs: 20,
      fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
      webSocketFactory: () => {
        const socket = new AckLostSocket();
        if (sockets[0]) { socket.state = { ...sockets[0].state }; item.change(socket); }
        sockets.push(socket);
        return socket as unknown as WebSocket;
      } });
    try {
      await client.connect();
      await assert.rejects(client.complete({ task: "不得误发" }), item.error);
      const commands = sockets.flatMap(socket => socket.sent);
      assert.equal(commands.filter(command => command.method === "Input.insertText").length, 1);
      assert.equal(commands.filter(command => command.method === "Input.dispatchKeyEvent").length, 0);
    } finally { client.close(); }
  });
});

test("DSH 已提交后的 CDP 超时不自动重连或重放输入", async () => {
  class AfterSendWebSocket extends FakeWebSocket {
    submitted = false;
    override send(raw: string): void {
      const request = JSON.parse(raw);
      if (this.submitted && request.method === "Runtime.evaluate") { this.sent.push(request); return; }
      super.send(raw);
      if (request.method === "Input.dispatchKeyEvent" && request.params.type === "keyUp") this.submitted = true;
    }
  }
  let socket!: AfterSendWebSocket;
  let connections = 0;
  const client = new DshCdpClient({ connectionTimeoutMs: 30,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => { connections++; return (socket = new AfterSendWebSocket()) as unknown as WebSocket; } });
  try {
    await client.connect();
    await assert.rejects(client.complete({ task: "不重复提交" }), /DSH CDP Runtime.evaluate 超时/);
    assert.equal(client.connected(), false);
    assert.equal(connections, 1);
    assert.equal(socket.sent.filter(item => item.method === "Input.insertText").length, 1);
    assert.equal(socket.sent.filter(item => item.method === "Input.dispatchKeyEvent" && item.params.type === "keyDown").length, 1);
  } finally { client.close(); }
});

test("DSH 初始页面探测超时后立即退出，不继续轮询失效连接", async () => {
  class UnresponsiveWebSocket extends FakeWebSocket {
    override send(raw: string): void {
      if (JSON.parse(raw).method === "Runtime.evaluate") { this.sent.push(JSON.parse(raw)); return; }
      super.send(raw);
    }
  }
  const client = new DshCdpClient({ connectionTimeoutMs: 30, timeoutMs: 500,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => new UnresponsiveWebSocket() as unknown as WebSocket });
  try {
    await assert.rejects(client.connect(), /DSH CDP Runtime.evaluate 超时/);
    assert.equal(client.connected(), false);
  } finally { client.close(); }
});

test("DSH 等待会话标识超时时准确报告就绪状态", async () => {
  const client = new DshCdpClient({ connectionTimeoutMs: 30,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => { const socket = new FakeWebSocket(); socket.state.sessionId = ""; return socket as unknown as WebSocket; } });
  try {
    await assert.rejects(client.connect(), /DSH 桌面会话标识未就绪/);
    assert.equal(client.connected(), false);
  } finally { client.close(); }
});

test("DSH 原生问题立即回传选项，保留原任务且不等待回复超时", async () => {
  class QuestionWebSocket extends FakeWebSocket {
    questionShown = false;
    override send(raw: string): void {
      const request = JSON.parse(raw);
      if (request.method === "Input.dispatchKeyEvent" && request.params.type === "keyDown") {
        super.send(raw);
        this.questionShown = true;
        this.state.busy = true;
        return;
      }
      if (request.method === "Runtime.evaluate" && request.params.expression.includes("mabDshQuestion")) {
        this.sent.push(request);
        const value = this.questionShown ? { key: "question-1", text: "请选择颜色\n1. 红色\n2. 蓝色" } : null;
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value } } }) }));
        return;
      }
      super.send(raw);
    }
  }
  let socket!: QuestionWebSocket;
  const client = new DshCdpClient({
    timeoutMs: 50,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new QuestionWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    const response = await client.complete({ task: "请先让我选择颜色", sessionId: "dsh-session-1" });
    assert.match(response.text, /请选择颜色[\s\S]*红色[\s\S]*蓝色/);
    assert.equal(response.sessionId, "dsh-session-1");
    assert.equal(socket.sent.filter(item => item.method === "Input.insertText").length, 1);
    assert.equal(socket.state.busy, true, "原任务仍等待用户，不能取消或冒充完成");
  } finally { client.close(); }
});

test("DSH 回答选择后续读原任务，不发送普通消息或增加用户轮次", async () => {
  class AnswerWebSocket extends FakeWebSocket {
    answered = false;
    override send(raw: string): void {
      const request = JSON.parse(raw);
      if (request.method === "Runtime.evaluate" && request.params.expression.includes("mabDshQuestion")) {
        this.sent.push(request);
        const submitting = request.params.expression.includes(', "2",');
        if (submitting) {
          this.answered = true;
          this.state.busy = false;
          this.flowNodes.push({ kind: "assistant-step", part: "response", text: "已选蓝色，原任务继续完成" });
        }
        const value = submitting ? { key: "question-1", text: "请选择颜色", accepted: true }
          : this.answered ? null : { key: "question-1", text: "请选择颜色" };
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value } } }) }));
        return;
      }
      super.send(raw);
    }
  }
  let socket!: AnswerWebSocket;
  const client = new DshCdpClient({ timeoutMs: 3_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new AnswerWebSocket()) as unknown as WebSocket });
  try {
    await client.connect();
    socket.state.busy = true;
    const result = await client.complete({ task: "2", sessionId: "dsh-session-1" });
    assert.equal(result.text, "已选蓝色，原任务继续完成");
    assert.equal(socket.state.turnCount, 1);
    assert.equal(socket.sent.some(item => item.method.startsWith("Input.")), false);
  } finally { client.close(); }
});

test("DSH 工具进展排除旧轮次和计时器，真实输出才改变进度签名", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket });
  try {
    await client.connect();
    const expression = String(socket.sent.find(item => String(item.params?.expression).startsWith("JSON.stringify"))!.params.expression);
    let clock = "10 秒", output = "读取文件", old = "旧任务";
    const tool = (turn: string, body: () => string) => ({ getAttribute: (key: string) => ({ "data-tool": "read_file", "data-state": "running" })[key],
      closest: () => ({ getAttribute: () => turn }),
      cloneNode: () => { let timer = true; return { get textContent() { return body() + (timer ? clock : ""); }, querySelectorAll: () => [{ remove: () => { timer = false; } }] }; } });
    const tools = [tool("1", () => old), tool("2", () => output)];
    const content = { getAttribute: (key: string) => key === "data-conversation-session" ? "session-1" : "active",
      querySelectorAll: (selector: string) => selector.includes("data-tool") ? tools : [],
      querySelector: () => null };
    const document = { querySelector: (selector: string) => selector.includes("data-conversation-content") ? content : null,
      querySelectorAll: () => [] };
    // 当前轮次通过页面真实提供的 data-chat-turn 标识隔离。
    content.querySelectorAll = (selector: string) => selector.includes("data-tool") ? tools as any
      : selector.includes('user') && !selector.includes('assistant-step') ? [{ getAttribute: () => "2" }] as any : [];
    const progress = () => JSON.parse(runInNewContext(expression, { document })).progressText;
    const initial = progress();
    assert.match(initial, /读取文件/);
    assert.doesNotMatch(initial, /旧任务|10 秒/);
    clock = "11 秒"; old = "展开旧历史";
    assert.equal(progress(), initial);
    output = "文件读取完成";
    assert.notEqual(progress(), initial);
  } finally { client.close(); }
});

test("DSH 不强制复用其他通道已绑定的空白页，也不等待生成超时", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    timeoutMs: 30,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    socket.state.blank = true;
    socket.state.turnCount = 0;
    assert.equal(await client.createSession(), "dsh-session-1");
    await assert.rejects(client.createSession(true), /空白会话.*其他通道/);
    assert.equal(socket.sent.some(r => r.method === "Input.insertText"), false);
  } finally { client.close(); }
});

test("DSH 新建会话等待当前回复结束后再切换", async () => {
  class NewSessionWebSocket extends FakeWebSocket {
    override send(raw: string): void {
      const request = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
      if (request.method === "Runtime.evaluate" && String(request.params.expression).includes("new session")) {
        setTimeout(() => {
          this.state.sessionId = "dsh-session-2";
          this.state.blank = true;
          this.state.turnCount = 0;
          this.state.conversationText = "";
        }, 100);
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value: true } } }) }));
        return;
      }
      super.send(raw);
    }
  }
  let socket!: NewSessionWebSocket;
  const client = new DshCdpClient({
    timeoutMs: 3_000,
    connectionTimeoutMs: 20,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new NewSessionWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    socket.state.busy = true;
    setTimeout(() => { socket.state.busy = false; socket.state.turnCount++; }, 25);
    assert.equal(await client.createSession(), "dsh-session-2");
    socket.state.editorText = "尚未发送的草稿";
    await assert.rejects(client.createSession(), /未发送内容或附件/);
    assert.equal(socket.state.editorText, "尚未发送的草稿");
  } finally { client.close(); }
});

test("DSH 生成按钮短暂消失时不会过早点击新建会话", async () => {
  class FlickeringBusyWebSocket extends FakeWebSocket {
    simulateBusy = false;
    stateReads = 0;
    constructor() { super(); }
    override send(raw: string): void {
      const request = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
      const expression = String(request.params.expression ?? "");
      if (this.simulateBusy && request.method === "Runtime.evaluate" && expression.includes("[data-conversation-content]")) {
        this.stateReads++;
        const snapshot = { ...this.state, busy: this.stateReads === 2 ? false : this.stateReads > 4 ? false : this.state.busy };
        if (this.stateReads === 2) { snapshot.turnCount++; this.state.turnCount++; this.state.busy = true; }
        if (this.stateReads > 4) this.state.busy = false;
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value: JSON.stringify(snapshot) } } }) }));
        return;
      }
      if (this.simulateBusy && request.method === "Runtime.evaluate" && expression.includes("new session")) {
        if (!this.state.busy) {
          this.state.sessionId = "dsh-session-2";
          this.state.blank = true;
          this.state.turnCount = 0;
          this.state.conversationText = "";
        }
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value: true } } }) }));
        return;
      }
      super.send(raw);
    }
  }
  let socket!: FlickeringBusyWebSocket;
  const client = new DshCdpClient({
    timeoutMs: 3_000,
    connectionTimeoutMs: 3_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FlickeringBusyWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    socket.simulateBusy = true;
    socket.state.busy = true;
    assert.equal(await client.createSession(), "dsh-session-2");
    assert.ok(socket.stateReads >= 5);
  } finally { client.close(); }
});

test("DSH CDP 只连接 DSH 会话页，并将用户原文提交到可见历史", async () => {
  let socket: FakeWebSocket | undefined;
  const client = new DshCdpClient({
    port: 9226,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "DeepSeek Harness", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  await client.connect();
  assert.equal(await client.activeSession(), "dsh-session-1");
  const request: AgentRequest = { task: "请只回答：CDP历史可见" };
  const result = await client.complete(request);
  assert.equal(socket?.inserted, request.task);
  assert.equal(result.text, "桌面模型回复");
  assert.ok(socket?.sent.some(item => item.method === "Input.dispatchKeyEvent" && item.params.key === "Enter"));
  client.close();
});

test("DSH 发送前校验请求目标会话，避免人工切换后投错任务", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    await assert.rejects(client.complete({ task: "不能投到另一任务", sessionId: "dsh-session-other" }), /目标任务.*不一致/);
    assert.equal(socket.sent.some(item => item.method === "Input.insertText"), false);
  } finally { client.close(); }
});

test("DSH 通道支持文件回传时，普通对话仍按原文发送且不创建回传目录", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-plain-chat-"));
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
    readDeliveryState: async () => ({ cwd, sequence: 0, presented: [] }),
  });
  try {
    await client.connect();
    await client.complete({ task: "天气适合钓鱼吗？", attachmentOutput: true });
    assert.equal(socket.inserted, "天气适合钓鱼吗？");
    assert.deepEqual(await readdir(cwd), []);
  } finally { client.close(); await rm(cwd, { recursive: true, force: true }); }
});

test("DSH 文件上传未完成时等待发送按钮，上传失败时不发送", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    timeoutMs: 3_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    socket.state.sendEnabled = false;
    socket.state.attachmentError = "上传失败，点击重试";
    await assert.rejects(client.complete({
      task: "读取附件",
      attachments: [{ kind: "file", filename: "待上传.txt", contentType: "text/plain", data: Buffer.from("测试内容") }],
    }), /附件上传失败/);
    assert.equal(socket.sent.some(item => item.method === "Input.dispatchKeyEvent" && item.params.key === "Enter"), false);
  } finally { client.close(); }
});

test("DSH 回传本轮 present 的工作区文件并保留源文件，不依赖任务关键词", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-native-present-"));
  const path = join(cwd, "结果.txt");
  await writeFile(path, "实际交付内容");
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
    readDeliveryState: async () => ({ cwd, sequence: socket.inserted ? 2 : 0, presented: socket.inserted ? [{ sequence: 2, cwd, paths: ["结果.txt"] }] : [] }),
  });
  try {
    await client.connect();
    const result = await client.complete({ task: "把刚才的结果给我", attachmentOutput: true });
    assert.equal(socket.inserted, "把刚才的结果给我");
    assert.equal(Buffer.from(result.attachments![0].data).toString(), "实际交付内容");
    await access(path);
  } finally { client.close(); await rm(cwd, { recursive: true, force: true }); }
});

test("DSH CDP 持续收到流式输出时重置无进展超时", async () => {
  class StreamingWebSocket extends FakeWebSocket {
    override send(raw: string): void {
      const request = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
      if (request.method !== "Input.dispatchKeyEvent" || request.params.type !== "keyDown" || request.params.key !== "Enter") {
        super.send(raw);
        return;
      }
      this.state.editorText = "";
      this.state.busy = true;
      this.state.conversationText = `${this.messages.join("\\n\\n")}\\n${this.inserted}`;
      this.flowNodes.push({ kind: "user", text: this.inserted, userText: this.inserted });
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: {} }) }));
      for (const [index, part] of ["正在查找插件", "正在读取插件配置", "已确认插件信息"].entries()) {
        setTimeout(() => {
          this.flowNodes.push({ kind: "assistant-step", part: "response", text: part });
          this.state.conversationText += `\\n\\n${part}`;
          if (index === 2) {
            this.state.busy = false;
            this.state.turnCount++;
            this.state.conversationText += "\\n\\n桌面模型回复";
            this.flowNodes.push({ kind: "assistant-step", part: "response", text: "桌面模型回复" }, { kind: "turn-tail", text: "完成" });
          }
        }, 500 * (index + 1));
      }
    }
  }
  let socket: StreamingWebSocket | undefined;
  const client = new DshCdpClient({
    timeoutMs: 1_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => (socket = new StreamingWebSocket()) as unknown as WebSocket,
  });
  await client.connect();
  const startedAt = Date.now();
  const result = await client.complete({ task: "流式进度测试" });
  assert.match(result.text, /桌面模型回复$/);
  assert.ok(Date.now() - startedAt > 1_000);
  client.close();
});

test("DSH 生成中切换桌面后按原轮次回传回复，不重发也不切回", async () => {
  let socket!: FakeWebSocket;
  let reads = 0;
  const client = new DshCdpClient({
    timeoutMs: 4_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
    readTaskState: async (sessionId: string, after: number, task: string) => {
      assert.equal(sessionId, "dsh-session-1");
      if (!task) return { sequence: 10 };
      assert.equal(after, 10);
      assert.equal(task, "原任务");
      return { sequence: 11 + ++reads, task: { turn: 2, sequence: 11, text: "原任务的正确回复", ...(reads >= 2 ? { end: "completed" } : {}) } };
    },
  } as any);
  try {
    await client.connect();
    const timer = setTimeout(() => { socket.state.sessionId = "dsh-session-2"; socket.flowNodes = [{ kind: "assistant-step", text: "另一会话的回复", part: "response" }]; }, 100);
    try {
      assert.deepEqual(await client.complete({ task: "原任务" }), { text: "原任务的正确回复" });
      assert.equal(await client.activeSession(), "dsh-session-2");
      assert.equal(socket.sent.filter(r => r.method === "Input.insertText").length, 1);
      assert.equal(socket.sent.some(r => String(r.params.expression).includes("const id =")), false);
    } finally { clearTimeout(timer); }
  } finally { client.close(); }
});

test("DSH 模型流失败记录原任务诊断，不重发且不记录用户正文", async () => {
  class FailureSocket extends FakeWebSocket {
    override send(raw: string): void {
      super.send(raw);
      const request = JSON.parse(raw);
      if (request.method === "Input.dispatchKeyEvent" && request.params.type === "keyDown") {
        this.state.taskError = "本轮运行失败 DeepSeek Messages stream ended before message_stop";
      }
    }
  }
  let socket!: FailureSocket;
  const logs: unknown[] = [];
  const failure = { sequence: 4, time: "2026-12-11T04:26:33.620Z", turn: 7, step: 5, code: "STREAM_CLOSED", provider: "deepseek-account", model: "deepseek-flash", streamEvents: 1 };
  const client = new DshCdpClient({ timeoutMs: 2000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FailureSocket()) as unknown as WebSocket,
    readTaskState: async (_id, _after, task) => task ? { sequence: 5, task: { turn: 7, sequence: 2, text: "", end: "error", failure } } : { sequence: 1 },
    onTaskFailure: diagnostic => logs.push(diagnostic),
  });
  try {
    await client.connect();
    await assert.rejects(client.complete({ task: "不应出现在诊断中的正文" }), /STREAM_CLOSED/);
    assert.equal(socket.sent.filter(item => item.method === "Input.insertText").length, 1);
    assert.deepEqual(logs, [{ sessionId: "dsh-session-1", ...failure }]);
    assert.ok(!JSON.stringify(logs).includes("不应出现在诊断中的正文"));
  } finally { client.close(); }
});

test("DSH 诊断读取或记录失败时保留原错误，不重发任务", async () => {
  class FailureSocket extends FakeWebSocket {
    override send(raw: string): void {
      super.send(raw);
      const request = JSON.parse(raw);
      if (request.method === "Input.dispatchKeyEvent" && request.params.type === "keyDown") this.state.taskError = "本轮运行失败 STREAM_CLOSED";
    }
  }
  let socket!: FailureSocket;
  const logs: unknown[] = [];
  const client = new DshCdpClient({ timeoutMs: 2000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FailureSocket()) as unknown as WebSocket,
    readTaskState: async (_id, _after, task) => { if (task) throw new Error("不应输出的读取错误细节"); return { sequence: 1 }; },
    onTaskFailure: diagnostic => { logs.push(diagnostic); throw new Error("诊断回调失败"); },
  });
  try {
    await client.connect();
    await assert.rejects(client.complete({ task: "原始任务" }), /DSH 桌面任务失败：[\s\S]*STREAM_CLOSED/);
    assert.deepEqual(logs, [{ sessionId: "dsh-session-1", diagnosticReadError: "原任务日志读取失败" }]);
    assert.equal(socket.sent.filter(item => item.method === "Input.insertText").length, 1);
  } finally { client.close(); }
});

test("DSH 切换后原任务被取消时明确报错，不采用其他会话的成功回复", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    timeoutMs: 2_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
    readTaskState: async (_id: string, _after: number, task: string) => task ? { sequence: 3, task: { turn: 1, sequence: 1, text: "未完成的部分回复", end: "aborted" } } : { sequence: 0 },
  } as any);
  try {
    await client.connect();
    const timer = setTimeout(() => { socket.state.sessionId = "dsh-session-2"; }, 100);
    try { await assert.rejects(client.complete({ task: "取消验收" }), /原任务.*aborted/); }
    finally { clearTimeout(timer); }
  } finally { client.close(); }
});

test("DSH 切换桌面后完成才读取原任务 present 的文件，保留源文件", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-detached-file-"));
  let socket!: FakeWebSocket;
  const directory = cwd;
  let reads = 0;
  const client = new DshCdpClient({
    timeoutMs: 4_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
    readDeliveryState: async () => ({ cwd, sequence: 0, presented: reads >= 2 ? [{ sequence: 3, paths: [join(directory, "报告.txt")] }] : [] }),
    readTaskState: async (_id, _after, task) => {
      if (!task) return { sequence: 0 };
      await access(directory);
      if (++reads === 2) await writeFile(join(directory, "报告.txt"), "原任务生成的真实文件");
      return { sequence: reads + 1, task: { turn: 1, sequence: 1, text: "文件已生成", ...(reads >= 2 ? { end: "completed", endSequence: 4 } : {}) } };
    },
  });
  try {
    await client.connect();
    const timer = setTimeout(() => { socket.state.sessionId = "dsh-session-2"; }, 100);
    try {
      const result = await client.complete({ task: "生成文件", attachmentOutput: true });
      assert.equal(result.text, "文件已生成");
      assert.equal(result.attachments?.[0].filename, "报告.txt");
      assert.equal(Buffer.from(result.attachments![0].data).toString(), "原任务生成的真实文件");
      await access(join(directory, "报告.txt"));
      assert.equal(await client.activeSession(), "dsh-session-2");
    } finally { clearTimeout(timer); }
  } finally { client.close(); await rm(cwd, { recursive: true, force: true }); }
});

test("DSH 输入期间发生切换时拒绝发送，避免把原任务提交到另一会话", async () => {
  class SwitchingSocket extends FakeWebSocket {
    override send(raw: string): void {
      super.send(raw);
      if (JSON.parse(raw).method === "Input.insertText") this.state.sessionId = "dsh-session-2";
    }
  }
  let socket!: SwitchingSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new SwitchingSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    await assert.rejects(client.complete({ task: "不应发到另一会话" }), /输入期间会话发生变化/);
    assert.equal(socket.sent.some(r => r.method === "Input.dispatchKeyEvent"), false);
  } finally { client.close(); }
});

test("DSH CDP 推理流变化也会续期超时，但不混入回复正文", async () => {
  class ReasoningWebSocket extends FakeWebSocket {
    override send(raw: string): void {
      const request = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
      if (request.method !== "Input.dispatchKeyEvent" || request.params.type !== "keyDown" || request.params.key !== "Enter") return super.send(raw);
      this.state.editorText = "";
      this.state.busy = true;
      this.state.conversationText = `${this.messages.join("\\n\\n")}\\n${this.inserted}`;
      this.flowNodes.push({ kind: "user", text: this.inserted, userText: this.inserted });
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: {} }) }));
      for (const [index, part] of ["分析步骤一", "分析步骤二"].entries()) setTimeout(() => {
        this.flowNodes.push({ kind: "assistant-step", part: "reasoning", text: part });
        this.state.conversationText += `\\n\\n${part}`;
        if (index === 1) setTimeout(() => {
          this.flowNodes.push({ kind: "assistant-step", part: "response", text: "最终回复" }, { kind: "turn-tail", text: "完成" });
          this.state.busy = false;
          this.state.turnCount++;
          this.state.conversationText += "\\n\\n最终回复";
        }, 500);
      }, 500 * (index + 1));
    }
  }
  let socket: ReasoningWebSocket | undefined;
  const client = new DshCdpClient({
    timeoutMs: 800,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => (socket = new ReasoningWebSocket()) as unknown as WebSocket,
  });
  await client.connect();
  const result = await client.complete({ task: "推理流测试" });
  assert.equal(result.text, "最终回复");
  client.close();
});

test("DSH CDP 通过桌面文件控件上传真实附件", async () => {
  let socket: FakeWebSocket | undefined;
  const client = new DshCdpClient({
    port: 9226,
    timeoutMs: 3_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  await client.connect();
  const result = await client.complete({
    task: "请分析这个文件",
    attachments: [{ kind: "file", filename: "说明.txt", contentType: "text/plain", data: Buffer.from("真实文件内容") }],
  });
  assert.deepEqual(socket?.state.pendingAttachments, ["说明.txt"]);
  assert.equal(socket?.inserted, "请分析这个文件");
  assert.ok(socket?.sent.some(item => item.method === "DOM.setFileInputFiles"));
  assert.equal(result.text, "桌面模型回复");
  client.close();
});

test("DSH 同时识别桌面文件引用和图片附件，校验正文时排除引用标签", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    const expression = String(socket.sent.find(item => item.method === "Runtime.evaluate")!.params.expression);
    const plain = { textContent: "读取附件说明.txt", querySelectorAll: (selector: string) => selector.includes("reference") ? [{ remove: () => { plain.textContent = "读取附件"; } }] : [] };
    const node = (attributes: Record<string, string>) => ({ getAttribute: (key: string) => attributes[key] ?? null });
    const editor = { innerText: "读取附件说明.txt", cloneNode: () => plain, querySelectorAll: (selector: string) => selector.includes("reference") ? [node({ title: "说明.txt" })] : [] };
    const content = { getAttribute: (key: string) => key === "data-conversation-session" ? "s1" : "history", querySelectorAll: () => [] };
    const pending = { innerText: "", querySelectorAll: () => [node({ alt: "照片.png" })] };
    const send = { ...node({ "aria-label": "发送消息" }), disabled: false, title: "", innerText: "" };
    const document = {
      querySelector: (selector: string) => selector.includes("data-conversation-content") ? content : selector.includes("data-composer-input") ? editor : pending,
      querySelectorAll: (selector: string) => selector.includes("data-composer-seat") ? [send] : [],
    };
    const state = JSON.parse(Function("document", `return ${expression}`)(document));
    assert.equal(state.editorText, "读取附件");
    assert.deepEqual(state.pendingAttachments, ["照片.png", "说明.txt"]);
    assert.equal(state.sendEnabled, true);
  } finally { client.close(); }
});

test("DSH CDP 不连接其他 Electron 页面", async () => {
  const client = new DshCdpClient({
    port: 9226,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "设置", url: "dsh-app://shell/update-dialog.html", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/other" }])),
    webSocketFactory: () => { throw new Error("不能连接非 DSH 会话页面"); },
  });
  await assert.rejects(client.connect(), /未找到 DSH 桌面会话页/);
});

test("DSH CDP 可按网页地址连接 Google Chrome 中的 DSH 页面", async () => {
  let connected = false;
  const client = new DshCdpClient({
    pageUrlPrefix: "http://100.103.16.41:64220/",
    fetchImpl: async () => new Response(JSON.stringify([
      { type: "page", url: "http://100.103.16.41:64220/login", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/login" },
      { type: "page", url: "chrome://newtab/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/newtab" },
      { type: "page", url: "http://100.103.16.41:64220/?token=secret", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" },
    ])),
    webSocketFactory: () => { connected = true; return new FakeWebSocket() as unknown as WebSocket; },
  });
  await client.connect();
  assert.equal(connected, true);
  client.close();
});

test("DSH CDP 拒绝多个同地址的 Chrome 聊天标签", async () => {
  const client = new DshCdpClient({
    pageUrlPrefix: "http://100.103.16.41:64220/",
    fetchImpl: async () => new Response(JSON.stringify([1, 2].map(id => ({ type: "page", url: `http://100.103.16.41:64220/?tab=${id}`, webSocketDebuggerUrl: `ws://127.0.0.1:9226/devtools/page/${id}` })))),
    webSocketFactory: () => { throw new Error("不应在重复标签时连接"); },
  });
  await assert.rejects(client.connect(), /发现多个 DSH 页面标签/);
});

test("DSH CDP 点击侧栏 treeitem 恢复已有会话，并保护当前草稿和任务", async () => {
  let socket: FakeWebSocket | undefined;
  const client = new DshCdpClient({
    timeoutMs: 100,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  try {
    await client.connect();
    socket!.state.editorText = "用户未发送的草稿";
    await assert.rejects(client.activateSession("dsh-session-2"), /未发送内容或附件/);
    assert.equal(await client.activeSession(), "dsh-session-1");
    socket!.state.editorText = "";
    socket!.state.busy = true;
    await assert.rejects(client.activateSession("dsh-session-2"), /等待超时.*未切换会话.*busy=true/);
    socket!.state.busy = false;
    await client.activateSession("dsh-session-2");
    assert.equal(await client.activeSession(), "dsh-session-2");
    await assert.rejects(client.activateSession("不存在的会话"), /未找到可切换的会话/);
  } finally { client.close(); }
});

test("DSH 切换等待生成结束，轮数已计入时仍可恢复目标会话且不发送消息", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    timeoutMs: 3_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  await client.connect();
  socket.state.busy = true;
  const switching = client.activateSession("dsh-session-2");
  const timer = setTimeout(() => { socket.state.busy = false; }, 100);
  try {
    await switching;
    assert.equal(await client.activeSession(), "dsh-session-2");
    assert.equal(socket.state.turnCount, 1);
    assert.equal(socket.sent.some(item => item.method.startsWith("Input.")), false);
  } finally { clearTimeout(timer); client.close(); }
});

test("DSH 新建等待结束不要求轮数再次增加，等待中出现草稿时不点击", async () => {
  for (const draft of [false, true]) {
    let socket!: FakeWebSocket;
    const client = new DshCdpClient({
      timeoutMs: 3_000,
      fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
      webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
    });
    await client.connect();
    socket.state.busy = true;
    const created = client.createSession();
    const timer = setTimeout(() => { socket.state.busy = false; if (draft) socket.state.editorText = "用户草稿"; }, 100);
    try {
      if (draft) {
        await assert.rejects(created, /未发送内容或附件/);
        assert.equal(await client.activeSession(), "dsh-session-1");
        assert.equal(socket.state.editorText, "用户草稿");
      } else assert.equal(await created, "dsh-session-2");
    } finally { clearTimeout(timer); client.close(); }
  }
});

test("DSH 实际页面状态表达式排除已停止、隐藏及禁用按钮，识别有效停止入口", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  await client.connect();
  const expression = String(socket.sent.find(item => item.method === "Runtime.evaluate")!.params.expression);
  const button = (label: string, options: { hidden?: boolean; ancestorHidden?: boolean; disabled?: boolean; ariaDisabled?: boolean; visibility?: string } = {}) => ({
    title: "", innerText: label, disabled: Boolean(options.disabled),
    getAttribute: (key: string) => key === "aria-label" ? label : key === "aria-disabled" ? String(Boolean(options.ariaDisabled)) : null,
    getClientRects: () => options.hidden ? [] : [{}],
    closest: () => options.ancestorHidden ? {} : null,
    visibility: options.visibility ?? "visible",
  });
  function busy(buttons: ReturnType<typeof button>[]) {
    const document = {
      querySelector: () => null,
      querySelectorAll: (selector: string) => selector === 'button,[role="button"]' ? buttons : [],
    };
    return JSON.parse(Function("document", "getComputedStyle", `return ${expression}`)(document, (node: ReturnType<typeof button>) => ({ visibility: node.visibility }))).busy;
  }
  try {
    assert.equal(busy([button("已停止"), button("停止", { hidden: true }), button("Stop", { ancestorHidden: true }), button("停止", { disabled: true }), button("停止", { ariaDisabled: true }), button("停止", { visibility: "hidden" })]), false);
    assert.equal(busy([button("停止生成")]), true);
    assert.equal(busy([button("Stop generating")]), true);
    assert.equal(busy([button("Interrupt")]), true);
  } finally { client.close(); }
});

test("DSH CDP 会展开收起的工作区和历史会话列表后再切换", async () => {
  let socket: FakeWebSocket | undefined;
  const client = new DshCdpClient({
    timeoutMs: 500,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => {
      socket = new FakeWebSocket();
      socket.hiddenSession = true;
      socket.workspaceExpanded = false;
      socket.overflowExpanded = false;
      return socket as unknown as WebSocket;
    },
  });
  try {
    await client.connect();
    await client.activateSession("dsh-session-2");
    assert.equal(socket!.workspaceExpanded, true);
    assert.equal(socket!.overflowExpanded, true);
    assert.equal(await client.activeSession(), "dsh-session-2");
  } finally { client.close(); }
});

test("DSH CDP 等待展开后的会话条目异步渲染", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    connectionTimeoutMs: 2_000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => {
      socket = new FakeWebSocket();
      socket.sessionRows.splice(1);
      socket.workspaceExpanded = false;
      return socket as unknown as WebSocket;
    },
  });
  await client.connect();
  const timer = setTimeout(() => socket.sessionRows.push("dsh-session-2"), 350);
  try {
    await client.activateSession("dsh-session-2");
    assert.equal(await client.activeSession(), "dsh-session-2");
  } finally { clearTimeout(timer); client.close(); }
});

test("DSH CDP 展开历史期间出现用户草稿时停止切换", async () => {
  let socket!: FakeWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => {
      socket = new FakeWebSocket();
      socket.hiddenSession = true;
      socket.workspaceExpanded = false;
      socket.overflowExpanded = false;
      return socket as unknown as WebSocket;
    },
  });
  await client.connect();
  const timer = setTimeout(() => { socket.state.editorText = "用户正在编辑"; }, 50);
  try {
    await assert.rejects(client.activateSession("dsh-session-2"), /未发送内容或附件/);
    assert.equal(await client.activeSession(), "dsh-session-1");
    assert.equal(socket.state.editorText, "用户正在编辑");
    assert.equal(socket.overflowExpanded, false);
    assert.equal(socket.sent.some(item => item.method === "Input.insertText"), false);
  } finally { clearTimeout(timer); client.close(); }
});

test("DSH 新建允许桌面复用已确认的空白会话，拒绝复用历史会话", async () => {
  let socket: FakeWebSocket | undefined;
  const client = new DshCdpClient({
    timeoutMs: 100,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9226/devtools/page/dsh" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
  });
  await client.connect();
  assert.equal(await client.createSession(), "dsh-session-2");
  socket!.state.blank = true;
  socket!.state.turnCount = 0;
  socket!.state.conversationText = "探索未至之境";
  assert.equal(await client.createSession(), "dsh-session-2");
  client.close();
});

class HistoryWebSocket extends FakeWebSocket {
  document: any;
  afterRead?: () => void;
  override send(raw: string): void {
    const request = JSON.parse(raw);
    const expression = String(request.params?.expression ?? "");
    if (request.method !== "Runtime.evaluate" || !/const (entries|turns) =/.test(expression)) return super.send(raw);
    this.sent.push(request);
    let result;
    try {
      result = { result: { value: Function("document", `return ${expression}`)(this.document) } };
      this.afterRead?.();
    } catch (error) { result = { exceptionDetails: { text: String(error) } }; }
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) }));
  }
}

function historyClient() {
  let socket!: HistoryWebSocket;
  const client = new DshCdpClient({
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new HistoryWebSocket()) as unknown as WebSocket,
  });
  return { client, socket: () => socket };
}

test("DSH 最近任务执行真实侧栏读取表达式，保留标题和时间说明且不点击", async () => {
  const f = historyClient();
  await f.client.connect();
  const socket = f.socket();
  const row = (id: string, title: string, updated: string) => ({
    innerText: `${title}\n${updated}`,
    getAttribute: (key: string) => key === "data-row-key" ? `session:${id}` : null,
    querySelector: () => ({ getAttribute: () => `会话“${title}”的操作` }),
  });
  socket.document = { querySelectorAll: (selector: string) => {
    assert.equal(selector, '[data-row-key^="session:"]');
    return [row("dsh-session-1", "第一项", "3分钟"), row("dsh-session-2", "另一任务", "昨天"), row("dsh-session-2", "另一任务", "昨天")];
  } };
  try {
    assert.equal(typeof (f.client as any).listSessions, "function", "缺少最近任务查询入口");
    assert.deepEqual(await (f.client as any).listSessions(), [
      { id: "dsh-session-1", title: "第一项", updatedLabel: "3分钟", active: true },
      { id: "dsh-session-2", title: "另一任务", updatedLabel: "昨天", active: false },
    ]);
    assert.equal(socket.sent.some(item => /click\(|Input\./.test(JSON.stringify(item))), false);
    socket.document = { querySelectorAll: () => [] };
    await assert.rejects(f.client.listSessions(), /没有可验证的任务条目/);
  } finally { f.client.close(); }
});

test("DSH 只读当前任务正文，排除推理与工具，身份变化或生成中明确失败", async () => {
  const f = historyClient();
  await f.client.connect();
  const socket = f.socket();
  socket.document = { querySelector: () => ({
    getAttribute: () => socket.state.sessionId,
    querySelectorAll: (selector: string) => {
      assert.equal(selector, '[data-chat-flow-kind="user"], [data-chat-flow-kind="assistant-step"][data-chat-group-part="response"]');
      return [
        { innerText: "含时间的用户行", getAttribute: () => "user", querySelector: () => ({ innerText: "用户原文" }) },
        { innerText: "模型正文", getAttribute: () => "assistant-step" },
      ];
    },
  }) };
  try {
    assert.equal(typeof (f.client as any).readSessionHistory, "function", "缺少任务正文读取入口");
    const read = (id = "dsh-session-1") => (f.client as any).readSessionHistory(id);
    assert.deepEqual(await read(), [{ role: "user", text: "用户原文" }, { role: "assistant", text: "模型正文" }]);
    await assert.rejects(read("dsh-session-2"), /当前.*会话|当前.*任务/);
    socket.state.busy = true;
    await assert.rejects(read(), /生成/);
    socket.state.busy = false;
    socket.afterRead = () => { socket.state.sessionId = "dsh-session-2"; };
    await assert.rejects(read(), /变化|不一致/);
    assert.equal(socket.sent.some(item => /click\(|Input\./.test(JSON.stringify(item))), false);
  } finally { f.client.close(); }
});

test("DSH 同一会话页面缺少结束标记时按原生完成记录回传，不等待超时", async () => {
  class MissingTailSocket extends FakeWebSocket {
    override send(raw: string): void {
      super.send(raw);
      const request = JSON.parse(raw);
      if (request.method === "Input.dispatchKeyEvent" && request.params.type === "keyDown") this.state.turnCount = 0;
    }
  }
  let socket!: MissingTailSocket;
  const messages: string[] = [];
  const client = new DshCdpClient({ timeoutMs: 1800,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new MissingTailSocket()) as unknown as WebSocket,
    readTaskState: async (sessionId, after, task) => {
      assert.equal(sessionId, "dsh-session-1");
      if (!task) return { sequence: 10 };
      assert.equal(after, 10); assert.equal(task, "原请求调用豆包");
      return { sequence: 14, task: { turn: 1, sequence: 11, text: "豆包已经回复", end: "completed", endSequence: 14 } };
    },
  });
  try {
    await client.connect(); socket.state.turnCount = 0;
    assert.deepEqual(await client.complete({ task: "原请求调用豆包", onMessage: async text => { messages.push(text); } }), { text: "豆包已经回复" });
    assert.deepEqual(messages, ["豆包已经回复"]);
    assert.equal(socket.sent.filter(item => item.method === "Input.insertText").length, 1);
  } finally { client.close(); }
});

test("DSH 原生同轮新增正文立即通知通道，重复快照不重复回传", async () => {
  let socket!: FakeWebSocket, reads = 0;
  const messages: string[] = [];
  const client = new DshCdpClient({ timeoutMs: 4000,
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "dsh-app://app/", webSocketDebuggerUrl: "ws://test" }])),
    webSocketFactory: () => (socket = new FakeWebSocket()) as unknown as WebSocket,
    readTaskState: async (_session, _after, task) => {
      if (!task) return { sequence: 10 };
      reads++;
      if (reads === 3) assert.deepEqual(messages, ["正在调用豆包"]);
      return { sequence: 11 + reads, task: { turn: 2, sequence: 11, text: reads < 3 ? "正在调用豆包" : "豆包已返回结果", ...(reads >= 3 ? { end: "completed", endSequence: 14 } : {}) } };
    },
  });
  try {
    await client.connect(); socket.state.busy = false;
    // 页面标记一直显示运行中，完成依据必须来自原请求对应的原生轮次。
    const running = client.complete({ task: "验证回传", onMessage: async text => { messages.push(text); } });
    socket.state.busy = true;
    assert.deepEqual(await running, { text: "豆包已返回结果" });
    assert.deepEqual(messages, ["正在调用豆包", "豆包已返回结果"]);
    assert.equal(socket.sent.filter(item => item.method === "Input.insertText").length, 1);
  } finally { client.close(); }
});

import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRequest } from "../src-ts/agent";
import { DshCdpClient } from "../src-ts/plugins/dsh/cdp-client";

class FakeWebSocket {
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  state = { sessionId: "dsh-session-1", editorText: "", conversationText: "已有历史", progressText: "", busy: false, turnCount: 1, blank: false, pendingAttachments: [] as string[] };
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
      ? expression.includes("[data-conversation-content]")
        ? JSON.stringify({ ...this.state, conversationText: expression.includes('[data-chat-flow-kind="user"]')
          ? this.flowNodes.filter(node => (node.kind === "user" || node.kind === "assistant-step") && node.part !== "reasoning").map(node => node.kind === "user" && expression.includes("conversation.user.text.node") ? node.userText : node.text).join("\n\n")
          : this.flowNodes.map(node => node.text).join("\n\n"), progressText: this.flowNodes.filter(node => node.kind === "assistant-step").map(node => node.text).join("\n\n"), pendingAttachments: expression.includes(`aria-label*=\"${this.pendingAttachmentLabel}\"`) ? this.state.pendingAttachments : [] })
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
  assert.match(socket?.inserted ?? "", /请读取本条已上传附件：说明\.txt/);
  assert.ok(socket?.sent.some(item => item.method === "DOM.setFileInputFiles"));
  assert.equal(result.text, "桌面模型回复");
  client.close();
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
    await assert.rejects(client.activateSession("dsh-session-2"), /正在生成回复/);
    socket!.state.busy = false;
    await client.activateSession("dsh-session-2");
    assert.equal(await client.activeSession(), "dsh-session-2");
    await assert.rejects(client.activateSession("不存在的会话"), /未找到可切换的会话/);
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
  await assert.rejects(client.createSession(), /新会话状态未确认/);
  socket!.state.blank = true;
  socket!.state.turnCount = 0;
  socket!.state.conversationText = "探索未至之境";
  assert.equal(await client.createSession(), "dsh-session-1");
  client.close();
});

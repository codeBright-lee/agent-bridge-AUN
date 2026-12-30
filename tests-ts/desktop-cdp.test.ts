import assert from "node:assert/strict";
import test from "node:test";
import { DesktopCdp } from "../src-ts/desktop-cdp";

class Socket {
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: Array<{ id: number; method: string }> = [];
  constructor() { queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }); }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  reply(id: number, value: string) { this.onmessage?.({ data: JSON.stringify({ id, result: value }) }); }
  close() { this.readyState = 3; this.onclose?.(); }
}

function fixture(waitForTargets = Promise.resolve(), page = { id: "one" }) {
  const sockets: Socket[] = [];
  const lifecycle = new AbortController();
  const cdp = new DesktopCdp({
    label: "测试桌面", port: 9227, select: targets => targets.find(target => target.type === "page"),
    fetchImpl: async () => {
      await waitForTargets;
      return new Response(JSON.stringify([{ id: page.id, type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:9227/devtools/page/${page.id}` }]));
    },
    webSocket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; },
  }, lifecycle.signal);
  return { cdp, sockets, lifecycle };
}

test("宿主合并同实例的建连，其中一个调用方取消不影响其他调用方", async () => {
  const { cdp, sockets } = fixture();
  const request = new AbortController();
  const first = cdp.connect({ timeoutMs: 1000, signal: request.signal });
  const second = cdp.connect({ timeoutMs: 1000 });
  request.abort(new Error("取消首个等待"));
  await assert.rejects(first, /取消首个等待/);
  await second;
  assert.equal(sockets.length, 1);
  cdp.disconnect();
});

test("首个调用方到期后其他调用方继续等待共享连接", async () => {
  let release!: () => void;
  const { cdp, sockets } = fixture(new Promise<void>(resolve => { release = resolve; }));
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const short = cdp.connect({ timeoutMs: 10 });
    const long = cdp.connect({ timeoutMs: 1000 });
    await assert.rejects(short, { name: "TimeoutError" });
    assert.equal(sockets.length, 0);
    release();
    await long;
    assert.equal(sockets.length, 1);
  } finally { clearInterval(keepAlive); release(); cdp.disconnect(); }
});

test("有副作用的命令超时使连接失效，旧连接回包不会交给下一次命令", async () => {
  const { cdp, sockets, lifecycle } = fixture();
  await cdp.connect({ timeoutMs: 1000 });
  await assert.rejects(cdp.command("Runtime.evaluate", {}, 10), /Runtime.evaluate 超时/);
  assert.equal(cdp.connected(), false);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].sent.length, 1);
  await cdp.connect({ timeoutMs: 1000 });
  const result = cdp.command("Runtime.evaluate", {}, 1000);
  const id = sockets[1].sent[0].id;
  sockets[0].reply(id, "旧连接");
  sockets[1].reply(id, "原任务回执");
  assert.equal((await result).result, "原任务回执");
  const pending = cdp.command("Runtime.evaluate", {}, 1000);
  lifecycle.abort(new Error("插件已重载"));
  await assert.rejects(pending, /插件已重载/);
  assert.equal(cdp.connected(), false);
});

test("原任务回查拒绝替代页面，恢复原页面后才可读取", async () => {
  const page = { id: "one" };
  const { cdp, sockets, lifecycle } = fixture(Promise.resolve(), page);
  try {
    await cdp.connect({ timeoutMs: 1000 });
    cdp.disconnect();
    page.id = "two";
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(cdp.connect({ timeoutMs: 1000, sameTarget: true }), /原桌面实例或页面目标已变化/);
    }
    assert.equal(sockets[1].sent.length, 0);
    assert.equal(cdp.connected(), false);
    page.id = "one";
    await cdp.connect({ timeoutMs: 1000, sameTarget: true });
    assert.equal(cdp.connected(), true);
  } finally { lifecycle.abort(); }
});

test("WebSocket 打开后初始化命令可在连接状态发布前执行", async () => {
  const sockets: Socket[] = [];
  const controller = new AbortController();
  let cdp!: DesktopCdp;
  cdp = new DesktopCdp({
    label: "测试桌面", port: 9227, select: targets => targets.find(target => target.type === "page"),
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9227/devtools/page/one" }])),
    webSocket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; },
    initialize: async (_signal, command): Promise<void> => {
      assert.equal(cdp.connected(), false);
      const result = command("Runtime.enable", {}, 1000);
      await Promise.resolve();
      sockets[0].reply(sockets[0].sent[0].id, "enabled");
      assert.equal((await result).result, "enabled");
    },
  }, controller.signal);
  await cdp.connect({ timeoutMs: 1000 });
  assert.equal(cdp.connected(), true);
  assert.deepEqual(sockets[0].sent.map(({ method }) => method), ["Runtime.enable"]);
  controller.abort();
});

test("初始化命令失败时关闭未完成的共享连接", async () => {
  const sockets: Socket[] = [];
  const failing = new DesktopCdp({
    label: "测试桌面", port: 9227, select: targets => targets.find(target => target.type === "page"),
    fetchImpl: async () => new Response(JSON.stringify([{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9227/devtools/page/one" }])),
    webSocket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; },
    initialize: async (_signal, command) => { await command("Runtime.enable", {}, 1000); throw new Error("初始化失败"); },
  }, new AbortController().signal);
  const connecting = failing.connect({ timeoutMs: 1000 });
  await new Promise<void>(resolve => setImmediate(resolve));
  sockets[0].reply(sockets[0].sent[0].id, "enabled");
  await assert.rejects(connecting, (error: Error) => error.cause instanceof Error && error.cause.message === "初始化失败");
  assert.equal(failing.connected(), false);
  assert.equal(sockets[0].readyState, 3);
});

test("只读回查在命令超时后重连原页面，不重放提交", async () => {
  const { cdp, sockets, lifecycle } = fixture();
  try {
    await cdp.connect({ timeoutMs: 1000 });
    const sent = cdp.command("Input.dispatchKeyEvent", { key: "Enter" }, 1000);
    sockets[0].reply(sockets[0].sent[0].id, "已提交");
    await sent;
    let reads = 0;
    const result = cdp.read(() => {
      const pending = cdp.command("Runtime.evaluate", {}, 10);
      if (++reads === 2) sockets[1].reply(sockets[1].sent[0].id, "原任务结果");
      return pending;
    }, 1000);
    assert.equal((await result).result, "原任务结果");
    assert.equal(sockets.flatMap(socket => socket.sent).filter(item => item.method === "Input.dispatchKeyEvent").length, 1);
  } finally { lifecycle.abort(); }
});

test("只读回查只恢复一次，替代页面或二次中断返回结果未知", async () => {
  for (const replace of [true, false]) {
    const page = { id: "one" };
    const { cdp, sockets, lifecycle } = fixture(Promise.resolve(), page);
    try {
      await cdp.connect({ timeoutMs: 1000 });
      let reads = 0;
      await assert.rejects(cdp.read(() => {
        reads++;
        if (replace) page.id = "two";
        return cdp.command("Runtime.evaluate", {}, 10);
      }, 1000), { code: "DESKTOP_CDP_RESULT_UNKNOWN" });
      assert.equal(reads, replace ? 1 : 2);
      assert.equal(sockets.length, 2);
    } finally { lifecycle.abort(); }
  }
});

test("同目标重连重新安装幂等页面初始化", async () => {
  let initialized = 0;
  const cdp = new DesktopCdp({ label: "测试桌面", port: 9227, select: targets => targets[0],
    fetchImpl: async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: "ws://127.0.0.1:9227/devtools/page/one" }])),
    webSocket: () => new Socket() as unknown as WebSocket,
    initialize: async () => { initialized++; },
  }, new AbortController().signal);
  try {
    await cdp.connect({ timeoutMs: 1000 });
    cdp.disconnect();
    await cdp.connect({ timeoutMs: 1000, sameTarget: true });
    assert.equal(initialized, 2);
  } finally { cdp.disconnect(); }
});

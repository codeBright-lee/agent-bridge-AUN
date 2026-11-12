import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { normalizeAunMessage } from "../src-ts/plugins/aun/messages";

test("个人助理停止命令越过队列，仅取消同来源旧批次，停止后的消息可以执行", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-pa-stop-"));
  let receive!: (payload: unknown) => void;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const statuses: Array<{ status: string; ref_message_id?: string; text?: string }> = [];
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class {
      on(event: string, handler: typeof receive) { if (event === "message.received") receive = handler; return { unsubscribe() {} }; }
      async connect() {} async close() {} async call() { return { status: "delivered" }; }
      async notify(_method: string, params: typeof statuses[number]) { statuses.push(params); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
    const m = message as any;
    events.push(`${message.peerId}:${message.text}`);
    if (message.text === "长任务") await blocked;
    if (message.text === "/stop") m.cancelPending?.();
  } } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], bindings: { "local.agentid.cn": "personal-assistant" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    const send = (text: string, id: string, peer = "peer.agentid.cn", thread?: string) => receive({ from: peer, message_id: id, payload: { text, ...(thread ? { thread_id: thread } : {}) } });
    send("长任务", "first");
    await new Promise<void>(resolve => setImmediate(resolve));
    send("旧排队", "queued");
    send("/status", "status");
    send("/new", "busy-new");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(events.includes("peer.agentid.cn:/status"), "状态命令无需等长任务");
    assert.ok(events.includes("peer.agentid.cn:/new"), "个人助理新建命令由核心准入并提示停止方式");
    send("/stop", "other-stop", "other.agentid.cn");
    send("独立任务", "other-task", "other.agentid.cn");
    send("/stop", "stop");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(events.includes("peer.agentid.cn:/stop"), "停止必须立即到达核心");
    send("新任务", "new");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(events.includes("peer.agentid.cn:新任务"));
    release();
    await plugin.deactivate("stop");
    assert.equal(events.includes("peer.agentid.cn:旧排队"), false);
    assert.ok(events.includes("other.agentid.cn:独立任务"));
    assert.equal(statuses.some(item => item.ref_message_id === "first" && item.status === "completed"), false, "停止不能报告原任务成功完成");
    assert.ok(statuses.some(item => item.ref_message_id === "first" && item.status === "error" && /已停止/.test(item.text ?? "")));
  } finally { release(); await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN SDK 回调立即返回，不让一个 Peer 的长任务阻塞其他 Peer，仍保持同会话顺序", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-receive-queue-"));
  let receive!: (payload: unknown) => void | Promise<void>;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      on(event: string, handler: typeof receive) { if (event === "message.received") receive = handler; return { unsubscribe() {} }; }
      async connect() {}
      async close() { events.push("关闭连接"); }
      async call() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
    events.push(`开始${message.text}`);
    if (message.text === "一") await blocked;
    events.push(`完成${message.text}`);
  } } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], bindings: { "local.agentid.cn": "dsh" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    const first = receive({ from: "first.agentid.cn", message_id: "first-1", payload: { text: "一" } });
    assert.equal(first, undefined, "SDK 不能等待桌面任务执行完成");
    receive({ from: "first.agentid.cn", message_id: "first-2", payload: { text: "二" } });
    receive({ from: "other.agentid.cn", message_id: "other-1", payload: { text: "三" } });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events, ["开始一", "开始三", "完成三"]);
    const stopping = plugin.deactivate("stop");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(events.includes("关闭连接"), false);
    release();
    await stopping;
    assert.deepEqual(events, ["开始一", "开始三", "完成三", "完成一", "开始二", "完成二", "关闭连接"]);
  } finally {
    release();
    await plugin.deactivate("stop");
    await rm(root, { recursive: true, force: true });
  }
});

for (const sendMode of ["正常", "失败", "阻塞"] as const) {
  test(`AUN 同会话排队立即反馈、每分钟报告等待，通知${sendMode}不阻塞任务`, async t => {
    const root = await mkdtemp(join(tmpdir(), "aun-queue-feedback-"));
    let receive!: (payload: unknown) => void | Promise<void>;
    let release!: () => void;
    let releaseNotice!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const noticeBlocked = new Promise<void>(resolve => { releaseNotice = resolve; });
    const events: string[] = [];
    const sent: Array<{ to: string; encrypt: boolean; payload: Record<string, unknown> }> = [];
    const warnings: unknown[] = [];
    const sdk = {
      AIDStore: class {
        list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; }
        load(aid: string) { return { ok: true, data: { aid } }; }
        close() {}
      },
      AUNClient: class {
        on(event: string, handler: typeof receive) { if (event === "message.received") receive = handler; return { unsubscribe() {} }; }
        async connect() {}
        async close() { events.push("关闭连接"); }
        async call(method: string, params: typeof sent[number]) {
          if (method !== "message.send") return;
          sent.push(params);
          if (sendMode === "失败") throw new Error("通知网络断开");
          if (sendMode === "阻塞") await noticeBlocked;
        }
      },
    } as unknown as AunSdk;
    const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
      events.push(`开始${message.text}`);
      if (message.text === "一") await blocked;
      if (message.text === "二") await message.reply("第二条结果");
    } } });
    try {
      await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], bindings: { "local.agentid.cn": "dsh" } }, logger: { info() {}, warn(_text, data) { warnings.push(data); }, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
      const first = { from: "peer.agentid.cn", message_id: "one", payload: { text: "一", thread_id: "topic-1" } };
      assert.equal(receive(first), undefined);
      await new Promise<void>(resolve => setImmediate(resolve));
      const second = { from: "peer.agentid.cn", message_id: "two", payload: { text: "二", thread_id: "topic-1" } };
      assert.equal(receive(second), undefined);
      receive({ ...second, message_id: "three", payload: { text: "三", thread_id: "topic-2" } });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(events, ["开始一", "开始三"]);
      assert.equal(sent.length, 1, "等待期间立即通知，未排队的不同话题不提示排队");
      assert.match(String(sent[0].payload.text), /已排队/);
      assert.equal(sent[0].to, "peer.agentid.cn");
      assert.equal(sent[0].encrypt, true);
      assert.equal(sent[0].payload.type, "notice");
      assert.equal(sent[0].payload.ref_message_id, "two");
      assert.equal(sent[0].payload.thread_id, "topic-1");
      assert.equal(normalizeAunMessage({ from: "local.agentid.cn", payload: sent[0].payload }, "peer.agentid.cn"), undefined, "排队提示不能触发对端 Agent 互答");
      receive(second);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(sent.length, 1, "补投的重复消息不重复排队或提示");
      t.mock.timers.tick(60_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (sendMode === "阻塞") assert.equal(sent.length, 1, "同一等待通知未送完，不堆积后续通知");
      else assert.match(String(sent.at(-1)!.payload.text), /仍在排队.*60 秒/);
      release();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(events.includes("开始二"), "通知未完成或失败不能挡住任务执行");
      assert.ok(sent.some(item => /结束.*排队/.test(String(item.payload.text))));
      const count = sent.length;
      t.mock.timers.tick(120_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(sent.length, count, "轮到处理后停止发送等待提示");
      const stopping = plugin.deactivate("stop");
      await new Promise<void>(resolve => setImmediate(resolve));
      if (sendMode === "阻塞") assert.equal(events.includes("关闭连接"), false, "停用等在途发送排空");
      releaseNotice();
      await stopping;
      if (sendMode === "失败") assert.match(JSON.stringify(warnings), /通知网络断开/);
    } finally {
      release(); releaseNotice();
      await plugin.deactivate("stop");
      t.mock.timers.reset();
      await rm(root, { recursive: true, force: true });
    }
  });
}

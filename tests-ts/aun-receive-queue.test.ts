import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";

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
    await plugin.activate({ dataDir: root, config: { bindings: { "local.agentid.cn": "dsh" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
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

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";

test("AUN 忙碌身份经 HTTP 确认立即解绑，旧队列及回复不会在重绑后复活，桌面任务不被取消", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-unbind-"));
  const aid = "local.agentid.cn", other = "other.agentid.cn";
  const handlers = new Map<string, (payload: unknown) => void>();
  const routes = new Map<string, any>();
  const sent: any[] = [], executed: string[] = [];
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const running = new Promise<void>(resolve => { started = resolve; });
  let signal: AbortSignal | undefined;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [aid, other].map(aid => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; } close() {}
    },
    AUNClient: class {
      constructor(private aid: string) {}
      on(event: string, handler: (payload: unknown) => void) { if (event === "message.received") handlers.set(this.aid, handler); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async call(_method: string, params: any) { sent.push({ aid: this.aid, ...params }); return { status: "delivered" }; }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
    executed.push(message.text);
    if (message.text === "长任务") { signal = message.signal; started(); await gate; }
    await message.reply(message.text);
  } } });
  const receive = (text: string, id: string, target = aid) => receiveAunMessage(plugin, handlers.get(target)!, { from: "peer.agentid.cn", message_id: id, payload: { text } });
  const unbind = async (body: unknown) => {
    const response = { statusCode: 0, body: {} as any, setHeader() {}, end(value: string) { this.body = JSON.parse(value); } };
    await routes.get("POST /api/plugins/aun/unbind")((async function* () { yield Buffer.from(JSON.stringify(body)); })(), response);
    return response;
  };
  let first: Promise<void> | undefined, queued: Promise<void> | undefined;
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: [aid, other], bindings: { [aid]: "qwenwork", [other]: "qwenwork" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register(...args: any[]) { const { method, path, handler } = args[0]; routes.set(`${method} ${path}`, handler); }, unregister() {} } });
    const save = (plugin as any).persist;
    let finishBinding!: () => void, bindingStarted!: () => void;
    const bindingGate = new Promise<void>(resolve => { finishBinding = resolve; });
    const bindingReady = new Promise<void>(resolve => { bindingStarted = resolve; });
    (plugin as any).persist = async () => { bindingStarted(); await bindingGate; await save.call(plugin); };
    const binding = plugin.identity.bind("qwenwork", aid, 0);
    try {
      await bindingReady;
      assert.equal((await unbind({ aid, force: true })).statusCode, 409, "关联尚未完成时不得交错解绑");
    } finally { finishBinding(); await binding; (plugin as any).persist = save; }
    const connect = (plugin as any).connectAid;
    let finishConnect!: () => void, connectStarted!: () => void;
    const connectGate = new Promise<void>(resolve => { finishConnect = resolve; });
    const connectReady = new Promise<void>(resolve => { connectStarted = resolve; });
    (plugin as any).clients.delete(aid);
    (plugin as any).connectAid = async (target: string) => { connectStarted(); await connectGate; return connect.call(plugin, target); };
    const reconnecting = plugin.identity.bind("qwenwork", aid, 0);
    try {
      await connectReady;
      assert.equal((await unbind({ aid: other, force: true })).statusCode, 200);
    } finally { finishConnect(); await reconnecting; (plugin as any).connectAid = connect; }
    assert.equal(((await plugin.health()).details?.bindings as Record<string, string>)[other], undefined, "另一身份的旧绑定不得被重连恢复");
    await plugin.identity.bind("qwenwork", other, 0);
    first = receive("长任务", "busy-1");
    await running;
    queued = receive("旧队列", "busy-2");
    await new Promise(resolve => setImmediate(resolve));
    const warning = await unbind({ aid });
    assert.equal(warning.statusCode, 409);
    assert.equal(warning.body.code, "AUN_AID_BUSY");
    assert.equal((await unbind({ aid, force: "true" })).statusCode, 400);
    const persist = (plugin as any).persist;
    let writes = 0;
    const connection = (plugin as any).clients.get(aid), association = (plugin as any).bindingTimes[aid];
    (plugin as any).persist = async () => { if (++writes === 2) throw new Error("模拟解绑配置保存失败"); await persist.call(plugin); };
    try {
      assert.equal((await unbind({ aid, force: true })).statusCode, 400);
      assert.equal(((await plugin.health()).details?.bindings as Record<string, string>)[aid], "qwenwork");
      assert.equal(writes, 2);
      assert.equal((plugin as any).clients.get(aid), connection);
      assert.equal((plugin as any).bindingTimes[aid], association);
      assert.equal((plugin as any).pendingMessages.size, 1);
      assert.notEqual(signal?.aborted, true);
    } finally { (plugin as any).persist = persist; }
    const result = await unbind({ aid, force: true });
    assert.equal(result.statusCode, 200);
    assert.deepEqual((await plugin.health()).details?.bindings, { [other]: "qwenwork" });
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).bindings[aid], undefined);
    assert.notEqual(signal?.aborted, true, "解绑不得中断桌面任务");
    await receive("解绑后消息", "busy-3");
    await plugin.identity.bind("qwenwork", aid, 0);
    await receive("新绑定消息", "busy-4");
    assert.deepEqual(executed, ["长任务", "新绑定消息"], "新绑定消息不应等待旧桌面任务");
    release();
    await Promise.all([first, queued]);
    assert.deepEqual(executed, ["长任务", "新绑定消息"]);
    assert.deepEqual(sent.map(item => item.payload.text), ["新绑定消息"], "旧连接的回复不得通过新连接回传");
    await receive("其它身份消息", "busy-5", other);
    assert.deepEqual(sent.map(item => item.payload.text), ["新绑定消息", "其它身份消息"]);
  } finally {
    release();
    await Promise.allSettled([first, queued]);
    await plugin.deactivate("stop");
    await rm(root, { recursive: true, force: true });
  }
});

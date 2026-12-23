import assert from "node:assert/strict";
import test from "node:test";
import { AunPlugin } from "../src-ts/plugins/aun";

for (const mode of ["valid", "plain", "peer", "thread", "request", "binding"] as const) test(`AUN 中断 ${mode}：仅原调用者的原请求可越过队列`, async () => {
  const plugin = new AunPlugin() as any;
  const self = "doubao.agentid.cn", peer = "manager.agentid.cn", thread = "thread-original";
  const sent: unknown[][] = [];
  let calls = 0;
  plugin.acceptingMessages = true;
  plugin.bindings = { [self]: "doubao" }; plugin.bindingTimes = { [self]: "binding" };
  plugin.clients.set(self, {});
  plugin.menu = { allowsChat: async () => true };
  plugin.context = { logger: { info() {}, warn() {} } };
  plugin.sendText = async (...args: unknown[]) => { sent.push(args); };
  const output = plugin.nativeTaskOutput(self, { peerId: peer, requestId: "original" }, { threadId: thread }, new AbortController().signal, async () => {
    if (mode === "binding") throw new Error("任务绑定已变化");
  });
  plugin.nativeTopics = { interrupt: async (ctx: { providerAid: string; callerAid: string }, request: string, _signal: AbortSignal, guard: () => Promise<void>) => {
    await guard(); calls++;
    assert.equal(ctx.providerAid, self); assert.equal(ctx.callerAid, peer); assert.equal(request, "original");
    await output.close();
    await guard();
    return { sessionId: "123", interrupted: true };
  } };
  try {
    await plugin.receiveMessage({ from: mode === "peer" ? "other.agentid.cn" : peer, to: self, encrypted: mode !== "plain", payload: {
      type: "text", text: "", request_id: "interrupt-one", thread_id: mode === "thread" ? "other-thread" : thread,
      task_interrupt: { requestId: mode === "request" ? "other-request" : "original" },
    } }, self);
    assert.equal(calls, mode === "valid" ? 1 : 0);
    if (mode === "valid") { assert.equal((sent[0] as unknown[])[3], thread); assert.deepEqual(JSON.parse(sent[0][2] as string), { requestId: "original", sessionId: "123", interrupted: true }); }
    else assert.ok(sent.length === 0 || String(sent[0][2]).startsWith("中断未确认"));
  } finally { await output.close(); }
});

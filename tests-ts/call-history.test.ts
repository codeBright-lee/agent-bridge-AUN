import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginManager } from "../src-ts/plugin-manager";
import { ControlServer } from "../src-ts/control-server";
import { AunPeerMessagingStore } from "../src-ts/plugins/aun/peer-messaging";
import { createTaskAbility } from "../src-ts/plugins/agent-task-ability";

test("通话记录持久保存一次执行、零积分和失败时已消耗积分，分页不返回完整正文", async () => {
  const { CallHistory } = require("../src-ts/call-history");
  const root = await mkdtemp(join(tmpdir(), "bridge-calls-"));
  try {
    const file = join(root, "calls.json");
    const calls = new CallHistory(file);
    await calls.track({ direction: "inbound", channel: "aun", pluginId: "workbuddy", peerAid: "peer.agentid.cn", request: "问题".repeat(1000) }, async () => {
      calls.observe({ text: "最终回复", usage: { credits: 0, originalCredits: 0.57, source: "workbuddy", messageId: "reply-1" } });
      calls.observe({ text: "最终回复", usage: { credits: 0, originalCredits: 0.57, source: "workbuddy", messageId: "reply-1" } });
    });
    await assert.rejects(calls.track({ direction: "local", channel: "local", pluginId: "workbuddy", request: "上传失败" }, async () => {
      calls.observe({ text: "已生成", usage: { credits: 1.25, source: "workbuddy" } });
      throw new Error("附件上传失败");
    }), /附件上传失败/);
    const restarted = new CallHistory(file);
    const page = await restarted.page(1);
    assert.equal(page.total, 2);
    assert.equal(page.calls[0].status, "failed");
    assert.equal(page.calls[0].usage.credits, 1.25);
    assert.equal(page.calls[1].usage.credits, 0);
    assert.equal(page.calls[1].request, undefined);
    assert.ok(page.calls[1].requestPreview.length <= 160);
    const record = await restarted.get(page.calls[1].id);
    assert.equal(record.request, "问题".repeat(1000));
    assert.equal(record.response, "最终回复");
    assert.equal(record.usage.originalCredits, 0.57);
    assert.ok(record.durationMs >= 0);
    assert.equal(await restarted.get("missing"), undefined);
    const stored = JSON.parse(await readFile(file, "utf8"));
    stored.calls[0].status = "running";
    await writeFile(file, JSON.stringify(stored));
    assert.equal((await new CallHistory(file).get(stored.calls[0].id)).status, "unknown");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 自定义话题的直调按一次调用记账，流式片段不重复计次，重启后 API 可查", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-call-ingress-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  try {
    for (const id of ["aun", "workbuddy"]) {
      const dir = join(root, id); await mkdir(dir);
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: id === "aun" ? "channel" : "agent", entry: "index.js", apiVersion: "1", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), id === "aun"
        ? "module.exports={activate:async c=>{globalThis.__callIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})}"
        : "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async r=>{await r.onMessage('回',{delta:true});await r.onMessage('复',{delta:true});return {text:'回复',sessionId:r.sessionId,usage:{credits:0,originalCredits:0.57,source:'workbuddy'}}}}"
      );
    }
    await manager.discover(); await manager.start("workbuddy"); await manager.start("aun");
    await (globalThis as any).__callIngress.publish({ channel: "aun", agentPlugin: "workbuddy", peerId: "remote.agentid.cn", recipientId: "local.agentid.cn", messageId: "request-1", threadId: "custom-thread", text: "只回复", reply: async () => {} });
    const address = await server.start();
    const response = await fetch(`http://${address.host}:${address.port}/api/calls`);
    assert.equal(response.status, 200);
    const page = await response.json() as any;
    assert.equal(page.total, 1);
    assert.equal(page.calls[0].peerAid, "remote.agentid.cn");
    assert.equal(page.calls[0].agentAid, "local.agentid.cn");
    assert.equal(page.calls[0].threadId, "custom-thread");
    assert.equal(page.calls[0].usage.credits, 0);
    const restarted = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    const record = await (restarted as any).calls.get(page.calls[0].id);
    assert.equal(record.response, "回复");
    assert.equal(record.status, "completed");
    restarted.desktopLayouts.close();
  } finally {
    delete (globalThis as any).__callIngress;
    await server.stop(); await manager.stop("aun").catch(() => {}); await manager.stop("workbuddy").catch(() => {});
    manager.desktopLayouts.close(); await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("出站同步只更新同一条通话，认证最终回包结束计时且不伪造远端积分", async () => {
  const { CallHistory } = require("../src-ts/call-history");
  const root = await mkdtemp(join(tmpdir(), "bridge-call-outbound-"));
  try {
    const calls = new CallHistory(join(root, "calls.json"));
    let now = 1000;
    const store = await AunPeerMessagingStore.open(join(root, "peers.json"), { now: () => now, onRecord: record => calls.recordPeer(record, "workbuddy") });
    const input = { selfAid: "local.agentid.cn", peerAid: "remote.agentid.cn", requestId: "task-one", payload: { type: "text", text: "测试请求", request_id: "task-one", thread_id: "custom-thread" } };
    await store.send(input, async () => ({ status: "sent" }));
    assert.equal((await calls.page()).total, 1);
    assert.equal((await calls.page()).calls[0].status, "running");
    now = 2250;
    await store.accept(input.selfAid, { from: input.peerAid, to: input.selfAid, encrypted: true, payload: { type: "text", role: "reply", reply_state: "completed", request_id: input.requestId, thread_id: "custom-thread", text: "最终结果" } });
    const page = await calls.page();
    assert.equal(page.total, 1);
    const entry = await calls.get(page.calls[0].id);
    assert.equal(entry.status, "completed");
    assert.equal(entry.durationMs, 1250);
    assert.equal(entry.response, "最终结果");
    assert.equal(entry.usage, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("任务能力附件交付失败时先记录已完成生成的正文和实际积分", async () => {
  let captured: unknown;
  const response = { text: "已生成文件", usage: { credits: 0.25, source: "workbuddy" as const }, attachments: [{ kind: "file" as const, filename: "test.txt", contentType: "text/plain", data: Buffer.from("test") }] };
  const ability = createTaskAbility(async () => response);
  await assert.rejects(ability.handler({ task: "测试" }, { providerAid: "local.agentid.cn", path: "agent/task/run", signal: new AbortController().signal, onResult: result => { captured = result; }, uploadAttachments: async () => { throw new Error("上传失败"); } }), /上传失败/);
  assert.deepEqual(captured, response);
});

test("通话记录接口拒绝远端未认证读取，桌面参数不能传任意路径", async () => {
  const server = new ControlServer({ manager: {} as any });
  const response = { statusCode: 0, setHeader() {}, end() {} };
  await (server as any).handle({ method: "GET", url: "/api/calls", headers: {}, socket: { remoteAddress: "192.168.31.225" } }, response);
  assert.equal(response.statusCode, 401);
  const { validateDesktopInput } = await import("../installer/node/desktop");
  assert.deepEqual(validateDesktopInput("calls-list", {}), {});
  assert.deepEqual(validateDesktopInput("calls-list", { page: 2 }), { page: 2 });
  for (const value of [{ page: 0 }, { page: 1.5 }, { page: "1" }, { page: 1, path: "calls.json" }]) assert.throws(() => validateDesktopInput("calls-list", value));
  assert.throws(() => validateDesktopInput("calls-read", { id: "../outside" }));
});

test("通话记录兼容能力返回的附件引用，不把远端引用当成本地字节", async () => {
  const { CallHistory } = require("../src-ts/call-history");
  const root = await mkdtemp(join(tmpdir(), "bridge-call-attachment-ref-"));
  try {
    const calls = new CallHistory(join(root, "calls.json"));
    await calls.track({ direction: "inbound", channel: "aun", pluginId: "workbuddy", request: "生成文件" }, async () => ({ text: "文件已交付", attachments: [{ filename: "test.txt", content_type: "text/plain", size_bytes: 4, owner_aid: "local.agentid.cn", object_key: "test" }] }));
    const entry = await calls.get((await calls.page()).calls[0].id);
    assert.equal(entry.status, "completed");
    assert.deepEqual(entry.attachments, [{ filename: "test.txt", contentType: "text/plain", sizeBytes: 4 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("通话记录写入失败不阻断原调用，也不覆盖原调用错误", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-call-write-error-"));
  try {
    const errors: unknown[] = [];
    const blocked = join(root, "parent-is-file"); await writeFile(blocked, "保留原文件");
    const calls = new (require("../src-ts/call-history").CallHistory)(join(blocked, "calls.json"), (error: unknown) => errors.push(error));
    assert.equal(await calls.track({ direction: "local", channel: "local", pluginId: "workbuddy", request: "继续执行" }, async () => "业务成功"), "业务成功");
    await assert.rejects(calls.track({ direction: "local", channel: "local", pluginId: "workbuddy", request: "业务失败" }, async () => { throw new Error("原始业务错误"); }), /原始业务错误/);
    assert.equal(errors.length, 4);
    assert.equal(await readFile(blocked, "utf8"), "保留原文件");
  } finally { await rm(root, { recursive: true, force: true }); }
});

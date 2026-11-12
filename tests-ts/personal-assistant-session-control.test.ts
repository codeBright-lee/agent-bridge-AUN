import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginManager } from "../src-ts/plugin-manager";
import type { ChannelIngress, ChannelMessage } from "../src-ts/channel";

test("个人助理停止当前来源，清理旧队列并阻止迟到结果回写，随后仍可续聊", async () => {
  const root = await mkdtemp(join(tmpdir(), "pa-session-control-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const state: { ingress?: ChannelIngress; requests: any[]; start?: () => void; release?: () => void; newControl?: () => Promise<void> } = { requests: [] };
  (globalThis as any).__paSessionControl = state;
  try {
    for (const [id, type, capabilities, code] of [
      ["aun", "channel", ["channel"], "activate:async c=>{globalThis.__paSessionControl.ingress=c.ingress}"],
      ["personal-assistant", "agent", ["chat", "management"], `sessionOperations:['new','history','delete','status'],activate:async()=>{},controlSession:async r=>{if(r.operation==='new')await globalThis.__paSessionControl.newControl?.();return {text:r.operation==='status'?'模型来源：测试':r.operation==='new'?'已新建会话':'已完成',sessionId:r.sessionId}},handle:async r=>{const s=globalThis.__paSessionControl;s.requests.push(r);if(r.task==='长任务'){s.start();await new Promise(resolve=>s.release=resolve)}return {text:'回复:'+r.task}}`],
    ] as const) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", apiVersion: "1", entry: "index.js", capabilities }));
      await writeFile(join(dir, "index.js"), `module.exports={manifest:require('./plugin.json'),deactivate:async()=>{},health:async()=>({status:'ready'}),${code}}`);
    }
    await manager.discover();
    await manager.start("personal-assistant");
    await manager.saveConfig("personal-assistant", { allowedPeers: ["peer.agentid.cn", "other.agentid.cn"], allowedAgents: [] });
    await manager.start("aun");
    const replies: string[] = [];
    const send = (text: string, extra: Partial<ChannelMessage> = {}) => state.ingress!.publish({ channel: "aun", recipientId: "pa.agentid.cn", peerId: "peer.agentid.cn", agentPlugin: "personal-assistant", text, reply: async t => { replies.push(t); }, ...extra });
    await send("第一轮");
    await manager.sessionManagement.saveConfig({ enabled: true, allowFrom: [], grants: [] });
    const previous = (await manager.sessions.list())[0];
    const started = new Promise<void>(resolve => { state.start = resolve; });
    const running = send("长任务");
    const runningResult = running.catch(error => error);
    await started;
    await send("/status");
    assert.match(replies.at(-1)!, /执行中|正在执行/);
    assert.match(replies.at(-1)!, /模型来源：测试/);
    await send("/new 忙时不新建");
    assert.match(replies.at(-1)!, /\/stop.*\/cancel/);
    assert.equal((await manager.sessions.list()).filter(x => x.source === previous.source).length, 1);
    for (const source of [{ recipientId: "another-pa.agentid.cn" }, { threadId: "topic" }, { chatId: "another-chat" }]) {
      await send("/stop", source);
      assert.equal(state.requests.at(-1).signal.aborted, false, "其他来源维度不得停止当前任务");
    }
    let rejectedCancelled = false;
    await send("/stop", { peerId: "outsider.agentid.cn", cancelPending: () => { rejectedCancelled = true; } } as any);
    assert.equal(rejectedCancelled, false);
    assert.equal(state.requests.at(-1).signal.aborted, false);
    await send("/stop", { peerId: "other.agentid.cn" });
    assert.equal(state.requests.at(-1).signal.aborted, false, "其他 Peer 不得停止当前任务");
    let cleared = false;
    await send("/stop", { cancelPending: () => { cleared = true; } } as any);
    assert.equal(cleared, true);
    assert.match(replies.at(-1)!, /已停止|已取消/);
    assert.equal(state.requests.at(-1).signal.aborted, true);
    await runningResult;
    await send("继续");
    assert.equal(state.requests.at(-1).sessionId, previous.sessionId);
    state.release!();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(replies.includes("回复:长任务"), false);
    assert.equal((await manager.sessions.list()).filter(x => x.source === previous.source).length, 1);
    const archived = await manager.sessionManagement.archive.readSession(previous.logicalSessionId);
    assert.equal(archived.turns.some(turn => turn.text.includes("长任务")), false, "取消轮次不得归档");
    const cancelStarted = new Promise<void>(resolve => { state.start = resolve; });
    const cancelled = send("长任务").catch(error => error);
    await cancelStarted;
    await send("/cancel");
    assert.equal(state.requests.at(-1).signal.aborted, true);
    await cancelled;
    state.release!();
    await send("新会话消息");
    assert.notEqual(state.requests.at(-1).sessionId, previous.sessionId);
    await send("/switch " + previous.logicalSessionId);
    await send("切回");
    assert.equal(state.requests.at(-1).sessionId, previous.sessionId);
    const before = state.requests.length;
    await send("/help");
    assert.match(replies.at(-1)!, /\/stop/);
    assert.equal(state.requests.length, before, "会话命令不调用模型");
    const ready = manager.sessionManagement.ready.bind(manager.sessionManagement);
    let prepared!: () => void;
    const preparing = new Promise<void>(resolve => { prepared = resolve; });
    let finishPreparation!: () => void;
    const preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
    manager.sessionManagement.ready = async () => { prepared(); await preparation; };
    const waiting = send("准备中的任务").catch(error => error);
    await preparing;
    const stopping = send("/stop");
    try {
      await Promise.race([stopping, new Promise((_, reject) => setTimeout(() => reject(new Error("停止被准备阶段阻塞")), 500))]);
    } finally { finishPreparation(); manager.sessionManagement.ready = ready; }
    await waiting;
    assert.equal(state.requests.length, before, "取消准备阶段不能再调用模型");
    const sessionCommand = manager.sessionManagement.command.bind(manager.sessionManagement);
    let summaryStarted!: () => void;
    const summarizing = new Promise<void>(resolve => { summaryStarted = resolve; });
    let releaseSummary!: () => void;
    manager.sessionManagement.command = async () => { summaryStarted(); await new Promise<void>(resolve => { releaseSummary = resolve; }); return "迟到总结"; };
    const summary = send("/sessions today --summary").catch(error => error);
    await summarizing;
    try {
      await Promise.race([send("/stop"), new Promise((_, reject) => setTimeout(() => reject(new Error("停止被总结阶段阻塞")), 500))]);
    } finally { releaseSummary(); manager.sessionManagement.command = sessionCommand; }
    await summary;
    assert.equal(replies.includes("迟到总结"), false);
    let newStarted!: () => void;
    const creating = new Promise<void>(resolve => { newStarted = resolve; });
    let releaseNew!: () => void;
    state.newControl = async () => { newStarted(); await new Promise<void>(resolve => { releaseNew = resolve; }); };
    const newRequest = send("/new 应被停止");
    await creating;
    await send("/stop");
    await newRequest;
    assert.match(replies.at(-1)!, /已停止/);
    releaseNew();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal((await manager.sessions.current({ channel: "aun", recipientId: "pa.agentid.cn", peerId: "peer.agentid.cn", text: "", reply: async () => {} }, "personal-assistant")).logicalSessionId, previous.logicalSessionId, "停止新建后不得迟到切换绑定");
  } finally {
    state.release?.();
    for (const id of ["aun", "personal-assistant"]) if (manager.get(id)?.instance) await manager.stop(id);
    await manager.logs.flush();
    delete (globalThis as any).__paSessionControl;
    await rm(root, { recursive: true, force: true });
  }
});

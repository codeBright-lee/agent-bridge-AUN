import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { AgentRequest } from "../src-ts/agent";
import type { PluginAbilityDefinition } from "../src-ts/plugin";
import { receiveAunMessage } from "./aun-test-helpers";
import { mainTopicId, type ThreadRecord } from "../src-ts/plugins/aun/thread-types";

const self = "local.agentid.cn", owner = "owner.agentid.cn";
const other = "other.agentid.cn";

test("Codex 同步故障的文字和任务状态回执均携带主机、原生线程、发生时间及错误码", async () => {
  const startedAt = Date.now();
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (params.sessionId === "native-a" && params.cursor) throw Object.assign(new Error("原生事件访问被拒绝"), { code: "CODEX_RPC_-32600" });
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  try {
    const topic = "thread-1794473502500-6332-0e1d";
    await (f.plugin as any).restoreCodexSyncs();
    for (let i = 0; i < 100 && !f.sent.some(item => item.payload.text?.includes("Codex 会话同步失败")); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const receipt = f.notified.find(item => item.params.status === "error")?.params;
    assert.ok(receipt);
    assert.equal(receipt.thread_id, topic);
    assert.equal(receipt.error_code, "CODEX_RPC_-32600");
    for (const text of [receipt.text, receipt.error_message]) {
      assert.ok(text.includes(`主机：${hostname()}`));
      assert.ok(text.includes("原生 Codex thread ID：native-a"));
      assert.ok(text.includes("错误码：CODEX_RPC_-32600"));
      const occurredAt = /发生时间（UTC）：([^\s]+)/.exec(text)?.[1];
      assert.ok(occurredAt && Date.parse(occurredAt) >= startedAt && Date.parse(occurredAt) <= Date.now());
    }
    assert.ok(f.sent.some(item => item.encrypt && item.payload.thread_id === topic && item.payload.text === receipt.text));
    const log = f.warningEntries.find(entry => entry.message === "Codex 会话同步失败");
    assert.equal(log?.fields?.code, receipt.error_code);
    assert.ok(receipt.text.includes(`发生时间（UTC）：${log?.fields?.occurredAt}`));
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
  } finally { await f.close(); }
});

for (const phase of ["建立", "轮询"]) test(`Codex 同步${phase}失败日志包含主机、AUN 话题与原生线程且不重发任务`, async () => {
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (params.sessionId === "native-a" && (phase === "建立" || params.cursor)) throw Object.assign(new Error("原生事件访问被拒绝"), { code: "CODEX_RPC_-32600" });
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  try {
    const topic = "thread-1794473502500-6332-0e1d";
    await (f.plugin as any).restoreCodexSyncs();
    for (let i = 0; i < 100 && !f.warningEntries.some(entry => entry.message === (phase === "建立" ? "建立 Codex 同步失败" : "Codex 会话同步失败")); i++) await new Promise(resolve => setTimeout(resolve, 10));
    for (const message of phase === "建立" ? ["建立 Codex 同步失败"] : ["Codex 会话同步失败"]) {
      const entry = f.warningEntries.find(entry => entry.message === message);
      assert.ok(entry, `缺少${message}日志`);
      assert.equal(entry.fields?.threadId, topic);
      assert.equal(entry.fields?.sessionId, "native-a");
      assert.equal(entry.fields?.host, hostname());
      assert.match(String(entry.fields?.error), /CODEX_RPC_-32600/);
    }
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
  } finally { await f.close(); }
});

test("归档 Codex 话题停止后台同步，恢复后继续使用原线程", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const token = await f.token(), topic = (await f.options(token)).data[0].value;
    const plugin = f.plugin as any, key = JSON.stringify([self, owner, topic]);
    const setStatus = (topicStatus: string) => f.request({ type: "menu.action", name: "topic", action: "status",
      menu_token: token, args: { target: topic, topicStatus } });
    const reads = () => f.abilityCalls.filter(call => call.path === "agent/session/events" && call.params.sessionId === "native-a").length;
    await plugin.restoreCodexSyncs();
    const watch = plugin.codexGoalWatches.get(key);
    assert.ok(watch);
    await watch.ready;
    assert.equal((await setStatus("archived")).data.topic.topicStatus, "archived");
    for (let i = 0; i < 300 && plugin.codexGoalWatches.has(key); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(plugin.codexGoalWatches.has(key), false);
    assert.equal((await f.query(token, topic)).data.agentSessionId, "native-a");
    const archivedReads = reads();
    await plugin.restoreCodexSyncs();
    assert.equal(reads(), archivedReads);
    assert.ok(!f.notified.some(item => item.params.thread_id === topic && item.params.status === "error"));
    assert.equal((await setStatus("active")).data.topic.topicStatus, "active");
    await plugin.restoreCodexSyncs();
    await plugin.codexGoalWatches.get(key).ready;
    assert.ok(reads() > archivedReads);
  } finally { await f.close(); }
});

test("归档话题不再收下新消息或调用桌面 Agent", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const token = await f.token(), topic = (await f.options(token)).data[0].value;
    const archive = await f.request({ type: "menu.action", name: "topic", action: "status", menu_token: token,
      args: { target: topic, topicStatus: "archived" } });
    assert.equal(archive.data.topic.topicStatus, "archived");
    const before = (await (f.plugin as any).threads.store.read()).records.find((r: any) => r.threadId === topic).messages.length;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "归档后不得执行", thread_id: topic });
    const after = (await (f.plugin as any).threads.store.read()).records.find((r: any) => r.threadId === topic);
    assert.equal(after.messages.length, before);
    assert.equal(after.topicStatus, "archived");
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
    assert.ok(f.sent.some(row => row.encrypt && row.payload.thread_id === topic && row.payload.text.includes("话题已归档")));
  } finally { await f.close(); }
});

test("宿主撤销 AUN 上下文后终止同步且不重新订阅，不向话题发送停机错误", async () => {
  const lifecycle = new AbortController();
  let armed = false, entered = false, rejectRead!: (error: Error) => void;
  const f = await fixture({ pluginId: "codex-tunnel", signal: lifecycle.signal, goalEvents: async params => {
    if (armed && params.cursor) {
      entered = true;
      return new Promise((_, reject) => { rejectRead = reject; });
    }
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    armed = true;
    for (let i = 0; i < 300 && !entered; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(entered);
    lifecycle.abort(new Error("插件已停止，当前调用已取消"));
    rejectRead(lifecycle.signal.reason);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(!f.notified.some(item => item.params.status === "error"));
    const reads = f.abilityCalls.length;
    await (f.plugin as any).restoreCodexSyncs();
    assert.equal(f.abilityCalls.length, reads, "已撤销的 AUN 上下文不得重新建立订阅");
  } finally { rejectRead?.(new Error("测试结束")); await f.close(); }
});

test("AUN 先进入停止状态时不把跨插件取消当成 Codex 执行失败，也不重建订阅", async () => {
  let armed = false, cancelled = false, aunStatus = "ready";
  const f = await fixture({ pluginId: "codex-tunnel", pluginStatus: id => id === "aun" ? aunStatus : "ready", goalEvents: async params => {
    if (armed && params.cursor) {
      cancelled = true; aunStatus = "stopping";
      throw new Error("插件已停止，当前调用已取消");
    }
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    armed = true;
    for (let i = 0; i < 300 && !cancelled; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(cancelled);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(!f.notified.some(item => item.params.status === "error"));
    assert.ok(!f.sent.some(item => item.payload.text?.includes("Codex 会话同步失败")));
    const reads = f.abilityCalls.length;
    await (f.plugin as any).restoreCodexSyncs();
    assert.equal(f.abilityCalls.length, reads);
  } finally { await f.close(); }
});

for (const snapshot of [false, true]) test(`Codex 游标重置在原消费者内按恢复边界交付${snapshot ? "完整快照" : "新增后缀"}，不丢正文或重发任务`, async () => {
  const recovered = snapshot ? "重连前正文，重连后正文。" : "重连后正文。";
  let armed = false, step = 0, reset = false;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (!armed || params.sessionId !== "native-a") return { sessionId: params.sessionId, cursor: "before:0", goalStatus: "none", running: false, events: [] };
    if (!params.cursor) return { sessionId: params.sessionId, cursor: "after:0", goalStatus: "none", running: true, events: [] };
    if (++step === 1) return { sessionId: params.sessionId, cursor: "before:1", goalStatus: "none", running: true, events: [{ type: "text", text: "重连前正文，" }] };
    if (step === 2) { reset = true; throw Object.assign(new Error("事件游标已失效"), { code: "CODEX_EVENTS_RESET" }); }
    return { sessionId: params.sessionId, cursor: "after:1", goalStatus: "none", running: false, events: [{ type: "text", text: recovered }] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    const watches = (f.plugin as any).codexGoalWatches;
    const key = JSON.stringify([self, owner, topic]), original = watches.get(key);
    const runs = f.abilityCalls.filter(call => call.path.endsWith("/run")).length;
    armed = true;
    for (let i = 0; i < 800 && !f.sent.some(item => item.payload.text === recovered); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(reset);
    assert.equal(f.sent.filter(item => item.payload.text === "重连前正文，").length, 1);
    assert.equal(f.sent.filter(item => item.payload.text === recovered).length, 1);
    assert.ok(!f.sent.some(item => item.payload.text === "重连前正文，" + recovered), "匿名事件跨连接不能当作同一正文直接拼接");
    assert.equal(watches.get(key), original, "连接重置不应销毁聚合正文所在的消费者");
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, runs);
    assert.ok(!f.notified.some(item => item.params.status === "error"));
  } finally { await f.close(); }
});

for (const boundary of ["poll", "flush"]) test(`Codex 归属核验网络超时在${boundary === "poll" ? "轮询" : "正文发送前"}恢复，保留原游标和正文`, async () => {
  let armed = false, failed = false, recovering = false, step = 0;
  const cursors: unknown[] = [];
  const f = await fixture({ pluginId: "codex-tunnel", resolveError: () => recovering ? { code: "NETWORK_ERROR", message: "timeout fetching certificate" } : undefined,
    goalEvents: async params => {
      if (params.sessionId !== "native-a" || !armed) return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
      cursors.push(params.cursor);
      if (boundary === "poll" && ++step === 2) {
        failed = true; recovering = true;
        setTimeout(() => { recovering = false; }, 300);
      }
      return { sessionId: params.sessionId, cursor: `fixture:${boundary === "flush" ? 1 : step === 1 ? 1 : 2}`, goalStatus: "none", running: boundary === "poll" && step === 1,
        events: boundary === "flush" ? [{ type: "text", text: "发送前保留正文" }] : step === 1 ? [{ type: "text", text: "网络故障前，" }] : [{ type: "text", text: "恢复后。" }] };
    } });
  if (boundary === "flush") {
    const plugin = f.plugin as any, send = plugin.sendNativeThreadResult.bind(plugin);
    plugin.sendNativeThreadResult = async (...args: any[]) => {
      if (args[3]?.text === "发送前保留正文" && !failed) {
        failed = true; recovering = true;
        setTimeout(() => { recovering = false; }, 300);
      }
      return send(...args);
    };
  }
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    const taskCount = f.abilityCalls.filter(call => call.path.endsWith("/run")).length;
    armed = true;
    const expected = boundary === "flush" ? "发送前保留正文" : "网络故障前，恢复后。";
    for (let i = 0; i < 700 && !f.sent.some(item => item.payload.text === expected); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(failed, "必须真实触发归属核验网络故障");
    assert.equal(f.sent.filter(item => item.payload.text === expected && item.payload.thread_id === topic).length, 1);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, taskCount);
    if (boundary === "poll") assert.deepEqual(cursors.slice(0, 2), ["fixture:0", "fixture:1"], "核验恢复后接着处理已读页，不重建基线");
    assert.ok(!f.notified.some(item => item.params.status === "error"), "临时网络错误不能发送任务失败状态");
    assert.ok(!f.warnings.includes("Codex 会话同步失败"));
  } finally { await f.close(); }
});

test("Codex 归属核验签名错误不作为网络故障重试或发送正文", async () => {
  let armed = false;
  const f = await fixture({ pluginId: "codex-tunnel", resolveError: () => armed ? { code: "SIGNATURE_INVALID", message: "签名核验失败" } : undefined });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    armed = true;
    for (let i = 0; i < 300 && !f.notified.some(item => item.params.status === "error"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.notified.some(item => item.params.status === "error"));
    assert.ok(f.warnings.includes("Codex 会话同步失败"));
  } finally { await f.close(); }
});

test("Codex 新建话题的准入核验网络故障也保留正文，不能误判为撤权", async () => {
  let armed = false, failed = false, recovering = false;
  const f = await fixture({ pluginId: "codex-tunnel", resolveError: () => recovering ? { code: "NETWORK_ERROR", message: "证书暂时不可用" } : undefined,
    goalEvents: async params => {
      if (armed && params.sessionId === "native-a" && !failed) {
        failed = true; recovering = true;
        setTimeout(() => { recovering = false; }, 300);
        return { sessionId: params.sessionId, cursor: "fixture:1", goalStatus: "none", running: false, events: [{ type: "text", text: "新建话题恢复正文" }] };
      }
      return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
    } });
  try {
    const token = await f.token();
    const access = (await f.request({ type: "menu.query", name: "connect", menu_token: token, args: { self, view: "access" } })).data;
    await f.request({ type: "menu.update", name: "connect", menu_token: token, value: "true", args: { self, resource: "allowAllContacts", expectedAccessRevision: access.accessRevision } });
    const threads = (f.plugin as any).threads;
    const topic = await threads.register({ self, peer: owner, threadId: `thread-${randomUUID()}` }, { name: "新建话题" });
    await threads.bindNativeTask(topic, { agentPlugin: "codex-tunnel", association: "binding-v1", state: "ready", sessionId: "native-a" });
    await f.raw({ type: "text", text: "建立同步", thread_id: topic.threadId });
    armed = true;
    for (let i = 0; i < 600 && !f.sent.some(item => item.payload.text === "新建话题恢复正文"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(failed);
    assert.equal(f.sent.filter(item => item.payload.text === "新建话题恢复正文").length, 1);
    assert.ok(!f.notified.some(item => item.params.status === "error"));
  } finally { await f.close(); }
});

test("多个话题只合并进行中的 Owner 核验，下一次仍重新读取且失败不缓存", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const plugin = f.plugin as any, resolve = plugin.store.resolve.bind(plugin.store);
    let reads = 0, failed = false;
    plugin.store.resolve = async (...args: any[]) => {
      reads++; await new Promise(resolve => setTimeout(resolve, 10));
      if (failed) return { ok: false, error: { code: "NETWORK_ERROR", message: "证书暂时不可用" } };
      return resolve(...args);
    };
    assert.deepEqual(await Promise.all([plugin.threadOwner(self), plugin.threadOwner(self)]), [owner, owner]);
    assert.equal(reads, 1);
    failed = true;
    await assert.rejects(plugin.threadOwner(self), { code: "OWNERSHIP_UNAVAILABLE", sdkCode: "NETWORK_ERROR" });
    failed = false;
    assert.equal(await plugin.threadOwner(self), owner);
    assert.equal(reads, 3, "成功及失败结果均不得作为下一次授权缓存");
  } finally { await f.close(); }
});

test("Codex 在归属网络故障等待期间可以取消同步，不阻塞插件退出", async () => {
  let armed = false, failures = 0;
  const f = await fixture({ pluginId: "codex-tunnel", resolveError: () => armed ? (failures++, { code: "NETWORK_ERROR", message: "证书暂时不可用" }) : undefined });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    armed = true;
    for (let i = 0; i < 300 && !failures; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(failures > 0);
    assert.ok(!f.notified.some(item => item.params.status === "error"));
  } finally { await f.close(); }
});

test("仅重载 Codex 插件时暂停两个话题同步，恢复后沿原映射继续且不误报撤权", async () => {
  let status = "ready", epoch = "before", terminal = false;
  const emitted = new Set<string>();
  const f = await fixture({ pluginId: "codex-tunnel", pluginStatus: () => status, goalEvents: async params => {
    assert.equal(status, "ready", "插件停用期间不得继续读取事件");
    if (params.cursor && !String(params.cursor).startsWith(`${epoch}:`)) throw Object.assign(new Error("旧事件连接已变化"), { code: "CODEX_EVENTS_RESET" });
    const id = String(params.sessionId);
    const events = params.cursor && terminal && !emitted.has(id) ? [{ type: "text", text: `恢复正文：${id}` }] : [];
    if (events.length) emitted.add(id);
    return { sessionId: id, cursor: `${epoch}:${emitted.has(id) ? 1 : 0}`, goalStatus: "none", running: false, events };
  } });
  try {
    const topics = (await f.options(await f.token())).data.slice(0, 2).map((item: any) => item.value);
    for (const topic of topics) await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    const taskCount = f.abilityCalls.filter(call => call.path.endsWith("/run")).length;
    status = "stopping";
    await new Promise(resolve => setTimeout(resolve, 1700));
    assert.ok(!f.notified.some(item => item.params.status === "error"), "正常插件重载不能产生任务错误");
    assert.ok(!f.warnings.includes("Codex 会话同步失败"));
    epoch = "after"; status = "ready";
    await (f.plugin as any).restoreCodexSyncs();
    terminal = true;
    for (let i = 0; i < 400 && f.sent.filter(item => item.payload.text?.startsWith("恢复正文：")).length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    for (const [index, topic] of topics.entries()) {
      const id = index ? "native-b" : "native-a";
      assert.equal(f.sent.filter(item => item.payload.text === `恢复正文：${id}` && item.payload.thread_id === topic).length, 1);
    }
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, taskCount, "恢复订阅不能重发原任务");
    assert.ok(!f.notified.some(item => item.params.status === "error"));
  } finally { await f.close(); }
});

test("Codex 事件已读取但尚未发送时发生重载，暂停同步且不误报发送失败", async () => {
  let status = "ready", paused = false, armed = false;
  const f = await fixture({ pluginId: "codex-tunnel", pluginStatus: () => status, goalEvents: async params => {
    if (params.cursor && armed && !paused) {
      paused = true; status = "stopping";
      return { sessionId: params.sessionId, cursor: "fixture:1", goalStatus: "none", running: false, events: [{ type: "text", text: "重载前未发送正文" }] };
    }
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    armed = true;
    for (let i = 0; i < 200 && !paused; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(paused);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(!f.notified.some(item => item.params.status === "error"));
    assert.ok(!f.warnings.includes("Codex 会话同步失败"));
    assert.ok(!f.sent.some(item => item.payload.text === "重载前未发送正文"));
  } finally { await f.close(); }
});

for (const legacy of [false, true]) test(`Codex 快速重载通过${legacy ? "旧错误正文" : "结构化代码"}恢复失效游标，不误报或重发任务`, async () => {
  let epoch = "before", terminal = false, emitted = false, restored = false;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (params.cursor && !String(params.cursor).startsWith(`${epoch}:`)) throw legacy ? new Error("CODEX_EVENTS_RESET：旧事件连接已变化")
      : Object.assign(new Error("旧事件连接已变化"), { code: "CODEX_EVENTS_RESET" });
    if (!params.cursor && epoch === "after" && params.sessionId === "native-a") restored = true;
    const events = params.sessionId === "native-a" && params.cursor && terminal && !emitted ? [{ type: "text", text: "快速重载后的新正文" }] : [];
    if (events.length) emitted = true;
    return { sessionId: params.sessionId, cursor: `${epoch}:${emitted ? 1 : 0}`, goalStatus: "none", running: false, events };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    const taskCount = f.abilityCalls.filter(call => call.path.endsWith("/run")).length;
    epoch = "after";
    for (let i = 0; i < 450 && !restored; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(restored, "必须自动恢复事件订阅");
    terminal = true;
    for (let i = 0; i < 400 && !f.sent.some(item => item.payload.text === "快速重载后的新正文"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.sent.filter(item => item.payload.text === "快速重载后的新正文" && item.payload.thread_id === topic).length, 1);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, taskCount);
    assert.ok(!f.notified.some(item => item.params.status === "error"));
  } finally { await f.close(); }
});

for (const kind of ["本地", "嵌套", "RPC", "旧格式 RPC"]) test(`Codex 只读轮询${kind}超时后保留游标和未发送正文，不重发任务`, async () => {
  let armed = false, step = 0;
  const cursors: unknown[] = [];
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (params.sessionId !== "native-a" || !armed) return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
    cursors.push(params.cursor);
    if (++step === 2) {
      const error = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      throw kind === "嵌套" ? new Error("读取事件超时", { cause: error }) : kind === "RPC"
        ? new Error("嵌套能力错误", { cause: Object.assign(new Error("请求 thread/read 超时"), { code: "CODEX_RPC_TIMEOUT" }) })
        : kind === "旧格式 RPC" ? new Error("CODEX_RPC_TIMEOUT：请求 thread/read 超时") : error;
    }
    return { sessionId: params.sessionId, cursor: `fixture:${step === 1 ? 1 : 2}`, goalStatus: "none", running: step === 1,
      events: step === 1 ? [{ type: "text", text: "超时前正文，" }] : step === 3 ? [{ type: "text", text: "恢复后正文。" }] : [] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    const taskCount = f.abilityCalls.filter(call => call.path.endsWith("/run")).length;
    armed = true;
    for (let i = 0; i < 600 && !f.sent.some(item => item.payload.text === "超时前正文，恢复后正文。"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(cursors.slice(0, 3), ["fixture:0", "fixture:1", "fixture:1"], "超时不能清空或推进游标");
    assert.equal(f.sent.filter(item => item.payload.text === "超时前正文，恢复后正文。" && item.payload.thread_id === topic).length, 1);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, taskCount);
    assert.ok(!f.notified.some(item => item.params.status === "error"));
    assert.ok(!f.warnings.includes("Codex 会话同步失败"));
  } finally { await f.close(); }
});

test("Codex 首次订阅超时后续订同一消费者，等待期间不阻塞其它话题", async () => {
  let fail = true, attempts = 0;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (params.sessionId === "native-a" && !params.cursor) {
      attempts++;
      if (fail) throw Object.assign(new Error("请求 thread/read 超时"), { code: "CODEX_RPC_TIMEOUT" });
    }
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  try {
    const plugin = f.plugin as any;
    await plugin.restoreCodexSyncs();
    const key = JSON.stringify([self, owner, "thread-1794473502500-6332-0e1d"]), watch = plugin.codexGoalWatches.get(key);
    assert.ok(watch, "首次超时必须保留原消费者");
    for (let i = 0; i < 50 && !f.abilityCalls.some(call => call.path === "agent/session/events" && call.params.sessionId === "native-b"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.abilityCalls.some(call => call.path === "agent/session/events" && call.params.sessionId === "native-b"), "一个话题的退避不能阻塞其它话题");
    fail = false;
    await watch.ready;
    assert.equal(plugin.codexGoalWatches.get(key), watch);
    assert.ok(attempts >= 2);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
    assert.ok(!f.notified.some(item => item.params.status === "error"));
  } finally { await f.close(); }
});

test("新建 Codex 首轮已完成时，后台订阅超时不能扣住结果正文", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new", "agent/session/run"], goalEvents: async () => {
    throw Object.assign(new Error("请求 thread/read 超时"), { code: "CODEX_RPC_TIMEOUT" });
  } });
  const request = f.raw({ type: "text", text: "新建并回答", thread_id: `thread-${randomUUID()}` });
  try {
    for (let i = 0; i < 100 && !f.sent.some(item => item.payload.text?.includes("原生回复：新建并回答")); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.sent.some(item => item.payload.text?.includes("原生回复：新建并回答")), "已完成的任务结果不能等待后台订阅恢复");
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 1);
  } finally { await f.close(); await request; }
});

test("Codex 后台事件超时不阻止退出、暂停及状态控制命令", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async () => {
    throw Object.assign(new Error("请求 thread/read 超时"), { code: "CODEX_RPC_TIMEOUT" });
  } });
  try {
    for (const text of ["/exit force", "/goal pause", "/status"]) await f.raw({ type: "text", text, thread_id: "thread-1794473502500-6332-0e1d" });
    assert.deepEqual(f.abilityCalls.filter(call => ["agent/session/exit", "agent/session/goal", "agent/session/status"].includes(call.path)).map(call => call.path), ["agent/session/exit", "agent/session/goal", "agent/session/status"]);
  } finally { await f.close(); }
});

test("Codex 正文投递超时仍保留未知状态，不按只读轮询超时重试", async () => {
  let armed = false, reads = 0, attempts = 0;
  const f = await fixture({ pluginId: "codex-tunnel", beforeSend: async text => {
    if (text === "投递未知正文") { attempts++; throw new DOMException("投递超时", "TimeoutError"); }
  }, goalEvents: async params => {
    if (params.sessionId === "native-a" && armed) reads++;
    return { sessionId: params.sessionId, cursor: armed ? "fixture:1" : "fixture:0", goalStatus: "none", running: false,
      events: armed ? [{ type: "text", text: "投递未知正文" }] : [] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    armed = true;
    for (let i = 0; i < 300 && !f.notified.some(item => item.params.status === "error"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.notified.some(item => item.params.status === "error" && item.params.text?.includes("投递结果可能未知")));
    await (f.plugin as any).restoreCodexSyncs();
    assert.equal(reads, 1);
    assert.equal(attempts, 1);
  } finally { await f.close(); }
});

const deliveredFile = { owner_aid: self, object_key: "shared/report/report.md", filename: "报告.md", content_type: "text/markdown", size_bytes: 12, sha256: "a".repeat(64) };
const localReport = "[报告](/workspace/docs/report.md)", remoteReport = `[报告](https://${self}/shared/report/report.md)`;

for (const intermediate of [false, true]) test(`Codex ${intermediate ? "工具边界正文" : "最终正文"}先交付文件再发送替换链接`, async () => {
  const f = await fixture({ pluginId: "codex-tunnel", runText: `${localReport}\n最终回答`,
    ...(intermediate ? { runStream: async onMessage => { await onMessage?.(`${localReport}\n`, { delta: true }); await onMessage?.("工具调用", { toolCall: { callId: "turn:tool", name: "shell", status: "running", summary: "执行命令" } }); } } : {}),
    fileDelivery: async params => ({ sessionId: params.sessionId, text: String(params.text).replace(localReport, remoteReport), ...(String(params.text).includes(localReport) ? { attachments: [deliveredFile] } : {}) }) });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "生成报告", thread_id: topic });
    assert.equal(f.sent.filter(item => item.payload.type === "file").length, 1);
    assert.ok(f.sent.some(item => item.payload.text?.includes(remoteReport)));
    assert.ok(!f.sent.some(item => item.payload.text?.includes(localReport)));
    const fileCall = f.abilityCalls.find(call => call.path === "agent/session/files");
    assert.equal(fileCall?.params.sessionId, "native-a");
    const file = f.sent.findIndex(item => item.payload.type === "file"), body = f.sent.findIndex(item => item.payload.text?.includes(remoteReport));
    assert.ok(file >= 0 && body > file);
    if (intermediate) assert.ok(f.sent.findIndex(item => item.payload.type === "tool_call") > body);
  } finally { await f.close(); }
});

test("后台同步只交付助理正文中的文件，不处理终端用户输入", async () => {
  let terminal = false, emitted = false;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    const events = params.cursor && terminal && !emitted ? [{ type: "user", text: localReport }, { type: "text", text: localReport }] : [];
    if (events.length) emitted = true;
    return { sessionId: params.sessionId, cursor: `fixture:${emitted ? 1 : 0}`, goalStatus: "none", running: false, events };
  }, fileDelivery: async params => ({ sessionId: params.sessionId, text: remoteReport, attachments: [deliveredFile] }) });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步", thread_id: topic });
    terminal = true;
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload.text === remoteReport); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/files").length, 1);
    assert.ok(f.sent.some(item => item.payload.text === `终端输入：\n${localReport}`));
    assert.ok(f.sent.some(item => item.payload.type === "file"));
    assert.ok(f.sent.some(item => item.payload.text === remoteReport));
  } finally { await f.close(); }
});

test("旧 Codex 没有文件能力时保留正常回答并提示配套升级", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: abilityPaths.filter(path => path !== "agent/session/files"), runText: `任务已完成。${localReport}` });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "生成报告", thread_id: topic });
    const text = f.sent.map(item => item.payload.text ?? "").join("\n");
    assert.match(text, /任务已完成/);
    assert.match(text, /CODEX_FILE_DELIVERY_FAILED.*agent\/session\/files/);
    assert.match(text, /配套更新/);
    assert.doesNotMatch(text, /\[报告\]\(/);
    assert.ok(!f.notified.some(item => item.params.status === "error"));
  } finally { await f.close(); }
});

test("新建 Codex 的首轮中间正文使用刚分配的原生线程交付文件", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new", "agent/session/run"], runText: `${localReport}\n完成`,
    runStream: async onMessage => { await onMessage?.(`${localReport}\n`, { delta: true }); await onMessage?.("工具", { toolCall: { callId: "first:tool", name: "shell", status: "running", summary: "执行命令" } }); },
    fileDelivery: async params => ({ sessionId: params.sessionId, text: String(params.text).replace(localReport, remoteReport), attachments: [deliveredFile] }) });
  try {
    await f.raw({ type: "text", text: "新建并生成报告", thread_id: `thread-${randomUUID()}` });
    assert.equal(f.abilityCalls.find(call => call.path === "agent/session/files")?.params.sessionId, "native-new-1");
    assert.ok(f.sent.some(item => item.payload.type === "file"));
    assert.ok(f.sent.some(item => item.payload.text?.includes(remoteReport)));
  } finally { await f.close(); }
});

test("电脑后台同步保持回复标记且不沿用首次请求编号，历史查询仍精确关联", async () => {
  let terminal = false, emitted = false;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    const events = params.cursor && terminal && !emitted ? [{ type: "text", text: "电脑终端独立新回答" }] : [];
    if (events.length) emitted = true;
    return { sessionId: params.sessionId, cursor: `fixture:${emitted ? 1 : 0}`, goalStatus: "none", running: false, events };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立同步的首条请求", thread_id: topic, request_id: "first-request" });
    assert.ok(f.sent.some(item => item.payload.role === "reply" && item.payload.request_id === "first-request"));
    terminal = true;
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload.text === "电脑终端独立新回答"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const reply = f.sent.find(item => item.payload.text === "电脑终端独立新回答");
    assert.ok(reply);
    assert.equal(reply.payload.role, "reply");
    assert.equal(reply.payload.request_id, undefined);
    await f.raw({ type: "text", text: "/hs", thread_id: topic, request_id: "history-request" });
    assert.ok(f.sent.some(item => item.payload.request_id === "history-request" && item.payload.role === "reply"));
  } finally { await f.close(); }
});
const testImage = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const abilityPaths = ["agent/task/recent", "agent/task/read", "agent/session/changes", "agent/task/switch", "agent/task/run", "agent/session/status", "agent/session/stop", "agent/session/exit", "agent/session/goal", "agent/session/events", "agent/session/files"];
const definitions = abilityPaths.map(path => ({ path, name: path, summary: "测试桌面任务能力。",
  params_schema: { type: "object" }, result_schema: { type: "object" }, effects: ["state.read"],
  auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"],
  aggregation: "none", dedupe_retention_seconds: 60 })) as PluginAbilityDefinition[];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function claudeIngress(text: string): { peer: string; route: string[]; body: string } {
  const match = text.match(/^\u001ecc-tunnel-peer:([^\n]+)\n\u001ecc-tunnel-route:([A-Za-z0-9_-]+)\n([\s\S]*)$/);
  assert.ok(match, "Claude 普通来信必须携带受管来源和稳定话题路由");
  return { peer: match[1], route: JSON.parse(Buffer.from(match[2], "base64url").toString("utf8")), body: match[3] };
}

async function fixture(options: { inputAttachment?: { data: Uint8Array; contentType: string }; interaction?: import("../src-ts/agent-interaction").AgentInteraction; interactionResponse?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>; signal?: AbortSignal; resolveError?: () => { code: string; message: string } | undefined; fileDelivery?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>; pluginId?: string; pluginStatus?: (id: string) => string; ingressStream?: (reply: (text: string) => Promise<void>) => Promise<void>; beforeSend?: (text: string) => Promise<void>; failTools?: boolean; beforeToolSend?: () => Promise<void>; goalEvents?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>; available?: string[]; withoutBindingTime?: boolean; repeatChanges?: boolean; failEncrypted?: boolean; nativeCwd?: string; runAttachments?: Array<Record<string, unknown>>; runText?: string; runStream?: (onMessage?: AgentRequest["onMessage"]) => Promise<void>; readResult?: Record<string, unknown>; beforeAbilityStart?: (path: string) => Promise<void>; beforeSwitch?: () => Promise<void>; beforeRun?: (params: Record<string, unknown>, signal: AbortSignal) => Promise<void> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-native-contract-"));
  const sent: Array<Record<string, any>> = [];
  const notified: Array<Record<string, any>> = [];
  const abilityCalls: Array<{ path: string; params: Record<string, unknown>; callerAid?: string }> = [];
  const ingressCalls: string[] = [];
  const ingressAttachments: Array<unknown> = [];
  const warnings: string[] = [];
  const warningEntries: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  let receive!: (raw: unknown) => Promise<void>;
  let bindingTime = "binding-v1";
  const pluginId = options.pluginId ?? "workbuddy";
  let selected = "";
  const sessions = [
    { id: "native-a", title: "原生任务甲", updatedAt: "2026-11-17T10:00:00.000Z", ...(options.nativeCwd === undefined ? {} : { cwd: options.nativeCwd }) },
    { id: "native-b", title: "原生任务乙", updatedAt: "2026-11-17T09:00:00.000Z" },
  ];
  const sdk = { AIDStore: class {
    list() { return { ok: true, data: { identities: [{ aid: self }] } }; }
    load(aid: string) { return { ok: true, data: { aid } }; }
    async resolve() { const error = options.resolveError?.(); if (error) return { ok: false, error }; return { ok: true, data: { agent_md: { aid: self, verification: { status: "verified" },
      content: `---\naid: ${self}\ntype: agent\nowner: ${owner}\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${self}\n---\n` },
      ownership: { status: "consensus", sub_aid: self, owner_aid: owner, cached: false } } }; }
    close() {}
  }, AUNClient: class {
    storage = {
      async stat(path: string) { return { type: "file", path, size: options.inputAttachment?.data.byteLength ?? testImage.byteLength, content_type: options.inputAttachment?.contentType ?? "image/png" }; },
      async readBytes() { return options.inputAttachment?.data ?? testImage; },
    };
    async checkOwnershipConsensus() { return { status: "consensus", sub_aid: self, owner_aid: owner, cached: false }; }
    on(event: string, callback: (raw: unknown) => void | Promise<void>) {
      if (event === "message.received") receive = raw => receiveAunMessage(plugin, callback, raw);
      return { unsubscribe() {} };
    }
    async connect() {}
    async close() {}
    async notify(method: string, params: Record<string, unknown>, options: Record<string, unknown>) { notified.push({ method, params, options }); }
    async call(_method: string, params: Record<string, any>) {
      if (params.payload?.type === "text") await options.beforeSend?.(params.payload.text);
      if (["tool_call", "tool_result"].includes(params.payload?.type)) {
        await options.beforeToolSend?.();
        if (options.failTools) throw new Error("测试工具卡片投递失败");
      }
      sent.push(params);
      if (options.failEncrypted && params.encrypt) throw Object.assign(new Error("测试加密连接不可用"), { name: "E2EEError" });
      return { status: "delivered", message_id: randomUUID() };
    }
  } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
    ingressCalls.push(message.text);
    ingressAttachments.push(message.attachments);
    if (options.ingressStream) await options.ingressStream(text => message.reply(text));
    else await message.reply(`普通回复：${message.text}`);
  } } });
  const activate = () => plugin.activate({ dataDir: root, signal: options.signal, config: {
    created_aids: [self], bindings: { [self]: pluginId }, binding_times: options.withoutBindingTime ? {} : { [self]: bindingTime },
    root_ca_path: join(process.cwd(), "dist/src-ts/plugins/aun/certs/root.crt"),
  }, logger: { info() {}, warn(message: string, fields?: Record<string, unknown>) { warnings.push(message); warningEntries.push({ message, fields }); }, error(message: string) { warnings.push(message); } }, pluginStatus: options.pluginStatus ?? (() => "ready"), pluginVersion: () => "1.0.0",
  callPlugin: async () => ({ text: "" }), listPluginAbilities: async () => [...definitions,
    { ...definitions[0], path: "agent/task/new" }, { ...definitions[0], path: "agent/session/run" }, { ...definitions[0], path: "agent/session/interaction/respond" }].filter(definition => options.available ? options.available.includes(definition.path) : abilityPaths.includes(definition.path)),
  callPluginAbility: async (targetPluginId: string, path: string, rawParams: unknown, invocation: any) => {
    assert.equal(targetPluginId, pluginId);
    const params = rawParams as Record<string, unknown>;
    abilityCalls.push({ path, params, callerAid: invocation.callerAid });
    await options.beforeAbilityStart?.(path);
    await invocation.beforeStart?.();
    if (path === "agent/session/interaction/respond") return options.interactionResponse!(params);
    if (path === "agent/session/files") return options.fileDelivery ? options.fileDelivery(params) : { sessionId: params.sessionId, text: params.text };
    if (path === "agent/session/events") return options.goalEvents ? options.goalEvents(params) : { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "complete", running: false, events: [] };
    if (path === "agent/session/stop") return { sessionId: params.sessionId, text: "当前话题任务已停止，终端及历史保留" };
    if (path === "agent/session/status" || path === "agent/session/exit" || path === "agent/session/goal") return { sessionId: params.sessionId,
      text: path.endsWith("goal") ? `目标操作：${params.action}` : path.endsWith("exit") ? "已退出当前话题，历史保留" : "任务运行中；有终端" };
    if (path === "agent/task/recent") return { scope: "sidebar", sessions, complete: true, missingReasons: [], readAt: new Date().toISOString() };
    if (path === "agent/task/new") {
      selected = `native-new-${abilityCalls.filter(call => call.path === path).length}`;
      return { sessionId: selected, title: "新话题（C:/工作目录/项目）" };
    }
    if (path === "agent/task/read") return { session: { id: params.sessionId, title: "电脑会话" }, turns: [
      { id: "u-1", role: "user", text: "电脑端输入内容" }, { id: "a-1", role: "assistant", text: "Claude 端回答内容" },
    ], scope: "claude-projects:fixture", complete: true, missingReasons: [], readAt: new Date().toISOString(), ...options.readResult };
    if (path === "agent/session/changes") return { session: { id: params.sessionId, title: "电脑会话" }, changes: params.cursor && !options.repeatChanges ? [] : [
      { sourceId: "u-1", blockIndex: 0, role: "user", text: "电脑端输入内容" }, { sourceId: "a-1", blockIndex: 0, role: "assistant", text: "Claude 端回答内容" },
    ], cursor: "changes-cursor", hasMore: false, resetRequired: false, truncatedBefore: false, scope: "claude-projects:fixture", complete: true, missingReasons: [], readAt: new Date().toISOString() };
    if (path === "agent/task/switch") {
      selected = String(params.sessionId);
      await options.beforeSwitch?.();
      return { sessionId: selected, title: sessions.find(session => session.id === selected)?.title ?? "" };
    }
    if (path === "agent/task/run" || path === "agent/session/run") {
      if (path === "agent/session/run") selected = String(params.sessionId);
      await options.beforeRun?.(params, invocation.signal);
      await options.runStream?.(invocation.onMessage);
      return { sessionId: selected, text: options.runText ?? `原生回复：${String(params.task)}`, ...(options.interaction ? { interaction: { ...options.interaction, sessionId: selected } } : {}), ...(options.runAttachments ? { attachments: options.runAttachments } : {}) };
    }
    throw new Error(`未知测试能力：${path}`);
  }, http: { register() {}, unregister() {} },
  } as any);
  await activate();
  if (pluginId === "codex-tunnel") {
    const threads = (plugin as any).threads;
    for (const [index, session] of sessions.entries()) {
      const record = await threads.register({ self, peer: owner, threadId: `thread-${1794473502500 + index}-6332-0e1d` }, {
        name: session.title, message: { msgId: `已有对话-${index}`, dir: "in", from: owner, to: self, timestamp: 1,
          time: new Date(1).toISOString(), msgType: "text", content: "已通过本 AID 使用的会话" },
      });
      await threads.store.transaction((file: any) => Object.assign(file.records.find((r: any) => r.threadId === record.threadId), {
        nativeProjection: true, agentPlugin: pluginId, nativeAssociation: options.withoutBindingTime ? "" : bindingTime,
        agentSessionId: session.id, agentSessionUpdatedAt: Date.parse(session.updatedAt), lastActiveAt: Date.parse(session.updatedAt),
      }));
    }
  }
  assert.ok((plugin as unknown as { clients: Map<string, unknown> }).clients.size, warnings.join("；"));
  const raw = (payload: unknown, overrides: Record<string, unknown> = {}) => receive({
    from: owner, to: self, encrypted: true, message_id: randomUUID(), payload, ...overrides,
  });
  const request = async (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
    const id = typeof payload.id === "string" ? payload.id : randomUUID();
    await raw({ ...payload, id }, overrides);
    return sent.filter(item => item.payload?.id === id).at(-1)?.payload;
  };
  return {
    root, sent, notified, abilityCalls, ingressCalls, ingressAttachments, warnings, warningEntries, plugin, raw, request,
    token: async () => (await request({ type: "menu.token.request" })).data.menu_token as string,
    options: (token: string) => request({ type: "menu.options", name: "topic", menu_token: token, args: { metadataOnly: true } }),
    query: (token: string, target: string) => request({ type: "menu.query", name: "topic", menu_token: token, args: { target } }),
    action: (token: string, action: string, target: string) => request({ type: "menu.action", name: "topic", action, menu_token: token, args: { target } }),
    async changeBinding() { bindingTime = "binding-v2"; await plugin.deactivate("reload"); await activate(); },
    async restart() { await plugin.deactivate("reload"); await activate(); },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

for (const projected of [true, false]) test(`Codex ${projected ? "原生投影" : "新建主话题"}运行时确认解绑，不取消桌面信号且不通过重绑连接回传`, async () => {
  const started = deferred(), gate = deferred();
  let signal: AbortSignal | undefined;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new", "agent/session/run"], beforeRun: async () => { started.resolve(); await gate.promise; } });
  const task = f.raw({ type: "text", text: "运行长任务", thread_id: projected ? "thread-1794473502500-6332-0e1d" : mainTopicId(self, owner) });
  try {
    await started.promise;
    signal = [...(f.plugin as any).threads.runtime.active.values()].flatMap((controllers: any) => [...controllers])[0]?.signal;
    assert.ok(signal instanceof AbortSignal, "必须验证原生任务收到的真实执行信号");
    await (f.plugin as any).unbindIdentity("codex-tunnel", self, true);
    assert.equal(signal.aborted, false);
    await f.plugin.identity.bind("codex-tunnel", self, 0);
    const sent = f.sent.length, notified = f.notified.length;
    gate.resolve();
    await task;
    assert.equal(signal.aborted, false);
    assert.equal(f.sent.length, sent, "旧任务正文、工具卡片和错误回执不得通过新连接发送");
    assert.equal(f.notified.length, notified, "旧任务完成或失败不得通知新连接");
  } finally { gate.resolve(); await task; await f.close(); }
});

test("Codex 话题目录将工作路径独立传至列表和详情，目录名前置且权限不放宽", async () => {
  const cwd = "C:\\Users\\molian\\项目\\agent_bridge";
  const f = await fixture({ pluginId: "codex-tunnel", nativeCwd: cwd });
  try {
    const token = await f.token(), directory = await f.options(token), item = directory.data[0];
    assert.ok(item.label.startsWith("【agent_bridge】"));
    assert.equal(item.workingDirectory, cwd);
    assert.equal(item.preview, `工作目录：${cwd}`);
    const detail = await f.query(token, item.value);
    assert.equal(detail.data.workingDirectory, cwd);
    assert.equal(detail.data.name, item.label);
    const denied = await f.request({ type: "menu.options", name: "topic", menu_token: token, args: { metadataOnly: true } }, { from: other });
    assert.equal(denied.error.code, "NOT_ALLOWED");
    await f.raw({ type: "text", text: "继续", thread_id: item.value });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/switch").at(-1)?.params.sessionId, "native-a");
  } finally { await f.close(); }
});

test("Claude 目录保留完整工作路径，历史别名读取当前话题并加密回传", async () => {
  const cwd = "C:\\Users\\molian\\项目\\claude";
  const cursor = Buffer.from(JSON.stringify({ kind: "recent-read", offset: 2 })).toString("base64url");
  const f = await fixture({ pluginId: "cc-tunnel", nativeCwd: cwd, readResult: { complete: false, nextCursor: cursor } });
  try {
    const directory = await f.options(await f.token()), item = directory.data[0];
    assert.equal(item.workingDirectory, cwd);
    assert.ok(item.label.startsWith("【claude】"));
    f.abilityCalls.length = 0;
    for (const text of ["/hs", "/history", `/resume 2 ${cursor}`, "/cc history"]) {
      await f.raw({ type: "text", text, thread_id: item.value }, { encrypted: false });
    }
    assert.deepEqual(f.abilityCalls.map(call => call.path), Array(4).fill("agent/task/read"));
    assert.deepEqual(f.abilityCalls[2].params, { sessionId: "native-a", limit: 2, cursor });
    assert.ok(f.sent.some(row => row.encrypt && row.payload.thread_id === item.value && row.payload.text?.includes(`/hs 20 ${cursor}`)));
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("Claude 控制命令走精确能力，原生 goal 与目录写入明确拒绝且不落入模型", async () => {
  const f = await fixture({ pluginId: "cc-tunnel" });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    f.abilityCalls.length = 0;
    for (const text of ["/status", "/cc status", "/exit", "/exit force", "/cd"]) await f.raw({ type: "text", text, thread_id: topic });
    assert.deepEqual(f.abilityCalls.map(call => call.path), ["agent/session/status", "agent/session/status", "agent/session/exit", "agent/session/exit", "agent/session/status"]);
    assert.deepEqual(f.abilityCalls[3].params, { sessionId: "native-a", force: true });
    f.abilityCalls.length = 0;
    for (const text of ["/goal 测试", "/cd /tmp", "/compact", "/my-plugin:review", "/mcp__server__prompt", "/command2"]) await f.raw({ type: "text", text, thread_id: topic });
    assert.deepEqual(f.abilityCalls, []);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(f.sent.some(row => row.encrypt && row.payload.text?.includes("Peer socket")));
    assert.ok(f.sent.filter(row => row.payload.thread_id === topic).every(row => row.encrypt));
  } finally { await f.close(); }
});

test("Claude 历史与退出不接受其它身份、已变化绑定或无话题来源", async () => {
  const f = await fixture({ pluginId: "cc-tunnel" });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "/exit", thread_id: topic }, { from: other });
    await f.raw({ type: "text", text: "/history" });
    await f.raw({ type: "text", text: "/history", thread_id: topic, attachments: [{ filename: "a.txt" }] });
    await f.changeBinding();
    await f.raw({ type: "text", text: "/exit force", thread_id: topic });
    assert.deepEqual(f.abilityCalls, []);
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

for (const mapped of ["原生映射", "Owner 投影"]) test(`Codex ${mapped}话题遇到事件 RPC 超时仍处理新消息`, async () => {
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    throw Object.assign(new Error(`请求 thread/read 超时：${String(params.sessionId)}`), { code: "CODEX_RPC_TIMEOUT" });
  } });
  try {
    let topic: string;
    if (mapped === "原生映射") {
      topic = `thread-${randomUUID()}`;
      const record = await (f.plugin as any).threads.register({ self, peer: owner, threadId: topic }, { name: "已有原生会话",
        message: { msgId: randomUUID(), dir: "in", from: owner, to: self, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "已有会话" } });
      await (f.plugin as any).threads.bindNativeTask(record, { agentPlugin: "codex-tunnel", association: "binding-v1", state: "ready", sessionId: "native-a" });
    } else topic = "thread-1794473502500-6332-0e1d";
    await f.raw({ type: "text", text: "继续当前 Codex 会话", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 1);
    assert.ok(f.sent.some(item => item.payload.thread_id === topic && item.payload.text?.includes("原生回复：继续当前 Codex 会话")));
  } finally { await f.close(); }
});

test("Owner 话题目录投影原生会话，并按 thread_id 精确续聊且普通话题仍走 ingress", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    const directory = await f.options(token);
    assert.equal(directory.data.length, 2);
    const first = directory.data[0];
    const second = directory.data[1];
    assert.equal(first.label, "原生任务甲");
    assert.equal((await f.query(token, first.value)).data.agentSessionId, "native-a");
    assert.equal((await f.query(token, second.value)).data.agentSessionId, "native-b");

    await f.raw({ type: "text", text: "继续甲", thread_id: first.value });
    await f.raw({ type: "text", text: "继续乙", thread_id: second.value });
    assert.deepEqual(f.abilityCalls.filter(call => call.path.endsWith("/switch")).map(call => call.params.sessionId), ["native-a", "native-b"]);
    assert.deepEqual(f.abilityCalls.filter(call => call.path.endsWith("/run")).map(call => call.params.task), ["继续甲", "继续乙"]);
    for (const threadId of [first.value, second.value]) {
      const reply = f.sent.find(item => item.payload?.text?.startsWith("原生回复：") && item.payload.thread_id === threadId);
      assert.equal(reply?.encrypt, true);
    }
    assert.deepEqual(f.ingressCalls, []);

    await f.raw({ type: "text", text: "普通话题", thread_id: "thread-1794473502577-6332-0e1d" });
    assert.deepEqual(f.ingressCalls, ["普通话题"]);
    assert.ok(f.sent.some(item => item.payload?.text === "普通回复：普通话题" && item.encrypt === true));
  } finally { await f.close(); }
});

test("Codex 明文新话题创建独立线程，续聊和已投影话题均不走普通线程猜测", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"] });
  try {
    const topic = "thread-1795451643303-8375-e25b";
    await f.raw({ type: "text", text: "新话题首条", thread_id: topic }, { encrypted: false });
    assert.deepEqual(f.abilityCalls.filter(call => call.path !== "agent/session/events").map(call => call.path), ["agent/task/new", "agent/task/run"]);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(f.sent.some(item => item.payload?.thread_id === topic && item.payload.text?.includes("C:/工作目录/项目") && item.encrypt === true));
    await f.raw({ type: "text", text: "原话题续聊", thread_id: topic }, { encrypted: false });
    const directory = await f.options(await f.token());
    const projected = directory.data.find((item: any) => item.agentSessionId === "native-a");
    await f.raw({ type: "text", text: "已有终端续聊", thread_id: projected.value }, { encrypted: false });
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/task/switch").map(call => call.params.sessionId), ["native-new-1", "native-a"]);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(f.sent.some(item => item.payload?.thread_id === projected.value && item.payload.text === "原生回复：已有终端续聊" && item.encrypt === true));
  } finally { await f.close(); }
});

test("Codex 新话题在 AUN 停止期间取消时不发送失败回执", async () => {
  const started = deferred(), gate = deferred();
  let status = "ready";
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"],
    pluginStatus: id => id === "aun" ? status : "ready",
    beforeRun: async () => { started.resolve(); await gate.promise; throw new Error("插件已停止，当前调用已取消"); } });
  const topic = `thread-${randomUUID()}`;
  const task = f.raw({ type: "text", text: "停止期间的新话题", thread_id: topic }, { encrypted: false });
  try {
    await started.promise;
    status = "stopping";
    gate.resolve();
    await task;
    assert.ok(!f.notified.some(item => item.params.status === "error"));
    assert.ok(!f.sent.some(item => item.payload.text?.includes("原生话题执行失败")));
  } finally { gate.resolve(); await task; await f.close(); }
});

test("Codex 目标停止不掩盖 AUN 正文投递失败", async () => {
  let status = "ready", fail = true;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"],
    pluginStatus: id => id === "codex-tunnel" ? status : "ready",
    beforeSend: async text => {
      if (fail && text.includes("原生回复：")) { fail = false; status = "stopping"; throw new DOMException("正文投递结果未知", "TimeoutError"); }
    } });
  try {
    await f.raw({ type: "text", text: "测试正文交付", thread_id: `thread-${randomUUID()}` }, { encrypted: false });
    assert.equal(fail, false);
    assert.ok(f.warnings.includes("AUN 新话题原生任务失败"));
    assert.ok(f.notified.some(item => item.params.status === "error" && item.params.text.includes("AUN 回复投递")));
  } finally { await f.close(); }
});

test("豆包新话题因草稿拒绝后允许原话题重试，成功后续聊复用同一会话", async () => {
  let draft = true;
  const f = await fixture({ pluginId: "doubao", available: [...abilityPaths, "agent/task/new"], beforeAbilityStart: async path => {
    if (draft && path === "agent/task/new") throw new Error("豆包输入框含有未发送内容，不能新建会话");
  } });
  const topic = `thread-${randomUUID()}`;
  try {
    await f.raw({ type: "text", text: "首次请求", thread_id: topic });
    let record = (await (f.plugin as any).threads.store.read()).records.find((r: any) => r.threadId === topic);
    assert.equal(record.nativeTask.state, "unstarted");
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
    assert.ok(f.sent.some(item => item.payload.text?.includes("草稿") && item.payload.text?.includes("NATIVE_TASK_NOT_STARTED")));
    draft = false;
    await f.restart();
    await f.raw({ type: "text", text: "处理草稿后再次请求", thread_id: topic });
    record = (await (f.plugin as any).threads.store.read()).records.find((r: any) => r.threadId === topic);
    assert.equal(record.nativeTask.state, "ready");
    const id = record.nativeTask.sessionId;
    await f.raw({ type: "text", text: "继续聊天", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 2);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 2);
    assert.ok(f.abilityCalls.some(call => call.path.endsWith("/switch") && call.params.sessionId === id));
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

for (const phase of ["new", "run"]) test(`豆包 ${phase} 结果未知时保留原话题保护且不重新创建或发送`, async () => {
  const f = await fixture({ pluginId: "doubao", available: [...abilityPaths, "agent/task/new"], beforeAbilityStart: async path => {
    if (path === `agent/task/${phase}`) throw new Error(phase === "new" ? "新建结果超时" : "豆包输入框含有未发送内容，不能新建会话");
  } });
  const topic = `thread-${randomUUID()}`;
  try {
    await f.raw({ type: "text", text: "首次请求", thread_id: topic });
    const count = f.abilityCalls.length;
    await f.restart();
    await f.raw({ type: "text", text: "再次请求", thread_id: topic });
    assert.equal(f.abilityCalls.length, count);
    const record = (await (f.plugin as any).threads.store.read()).records.find((r: any) => r.threadId === topic);
    assert.equal(record.nativeTask.state, "unknown");
    assert.ok(f.sent.some(item => item.payload.text?.includes("NATIVE_TASK_STATE_UNKNOWN")));
  } finally { await f.close(); }
});

test("豆包旧版话题仅凭已保存的新建前草稿拒绝回执恢复，普通未知状态不恢复", async () => {
  for (const known of [true, false]) {
    const f = await fixture({ pluginId: "doubao", available: [...abilityPaths, "agent/task/new"] });
    const topic = `thread-${randomUUID()}`, threads = (f.plugin as any).threads;
    try {
      const record = await threads.register({ self, peer: owner, threadId: topic }, {
        message: { msgId: randomUUID(), dir: "in", from: owner, to: self, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "旧版首次请求" },
      });
      await threads.bindNativeTask(record, { agentPlugin: "doubao", association: "binding-v1", state: "unknown" }, () => {});
      await threads.store.transaction((file: any) => { delete file.records.find((r: any) => r.threadId === topic).nativeTask.attemptedAt; });
      if (known) await threads.append(record, { msgId: randomUUID(), dir: "out", from: self, to: owner, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "原生话题执行失败（阶段：新建原生任务及首轮执行，错误码：AUN_TASK_FAILED）：桌面 Agent 能力 agent/task/new 调用失败：豆包输入框含有未发送内容，不能新建会话；原因：豆包输入框含有未发送内容，不能新建会话" });
      await f.restart();
      await f.raw({ type: "text", text: "草稿处理后重试", thread_id: topic });
      assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, known ? 1 : 0);
      assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, known ? 1 : 0);
    } finally { await f.close(); }
  }
});

test("豆包旧拒绝回执恢复后新建结果未知且回执未落盘，重启不能再次恢复旧证据", async () => {
  const f = await fixture({ pluginId: "doubao", available: [...abilityPaths, "agent/task/new"], beforeAbilityStart: async path => {
    if (path === "agent/task/new") throw new Error("新建结果未知");
  } });
  const topic = `thread-${randomUUID()}`, threads = (f.plugin as any).threads;
  try {
    const record = await threads.register({ self, peer: owner, threadId: topic }, {
      message: { msgId: randomUUID(), dir: "in", from: owner, to: self, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "旧版首次请求" },
    });
    await threads.bindNativeTask(record, { agentPlugin: "doubao", association: "binding-v1", state: "unknown" }, () => {});
    const refusalId = randomUUID();
    await threads.append(record, { msgId: refusalId, dir: "out", from: self, to: owner, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "原生话题执行失败（阶段：新建原生任务及首轮执行，错误码：AUN_TASK_FAILED）：桌面 Agent 能力 agent/task/new 调用失败：豆包输入框含有未发送内容，不能新建会话；原因：豆包输入框含有未发送内容，不能新建会话" });
    await threads.store.transaction((file: any) => { delete file.records.find((r: any) => r.threadId === topic).nativeTask.attemptedAt; });
    await f.raw({ type: "text", text: "恢复后首次请求", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1);
    await threads.store.transaction((file: any) => {
      const current = file.records.find((r: any) => r.threadId === topic);
      current.messages = current.messages.filter((m: any) => m.dir !== "out" || m.msgId === refusalId);
    });
    await f.restart();
    await f.raw({ type: "text", text: "重启后请求", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
  } finally { await f.close(); }
});

test("豆包删除重建后的未知任务不能凭旧代次草稿拒绝回执恢复", async () => {
  const f = await fixture({ pluginId: "doubao", available: [...abilityPaths, "agent/task/new"] });
  const topic = `thread-${randomUUID()}`, threads = (f.plugin as any).threads;
  try {
    const record = await threads.register({ self, peer: owner, threadId: topic }, {
      message: { msgId: randomUUID(), dir: "in", from: owner, to: self, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "旧代次请求" },
    });
    await threads.append(record, { msgId: randomUUID(), dir: "out", from: self, to: owner, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "原生话题执行失败（阶段：新建原生任务及首轮执行，错误码：AUN_TASK_FAILED）：桌面 Agent 能力 agent/task/new 调用失败：豆包输入框含有未发送内容，不能新建会话；原因：豆包输入框含有未发送内容，不能新建会话" });
    await threads.remove({ self, peer: owner }, topic, false);
    const current = await threads.register({ self, peer: owner, threadId: topic }, {
      message: { msgId: randomUUID(), dir: "in", from: owner, to: self, timestamp: Date.now(), time: new Date().toISOString(), msgType: "text", content: "新代次请求" },
    });
    await threads.bindNativeTask(current, { agentPlugin: "doubao", association: "binding-v1", state: "unknown" }, () => {});
    await threads.store.transaction((file: any) => { delete file.records.find((r: any) => r.threadId === topic).nativeTask.attemptedAt; });
    await f.restart();
    await f.raw({ type: "text", text: "不能采用旧证据", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 0);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
  } finally { await f.close(); }
});

test("Codex 明文新话题仅扩展已确认 Owner 的直接私聊，不扩展群聊或其它插件", async () => {
  for (const [pluginId, overrides] of [
    ["codex-tunnel", { encrypted: false, from: other }],
    ["codex-tunnel", { encrypted: false, group_id: "group-a" }],
    ["codex-tunnel", { encrypted: false, envelope: { from: other } }],
    ["workbuddy", { encrypted: false }],
  ] as const) {
    const f = await fixture({ pluginId, available: [...abilityPaths, "agent/task/new"] });
    try {
      await f.raw({ type: "text", text: "不应新建原生会话", thread_id: "thread-1795451643303-8375-e25b" }, overrides);
      assert.deepEqual(f.abilityCalls, []);
    } finally { await f.close(); }
  }
});

test("Codex 明文新话题在执行期间失去 Owner 身份时不回传结果", async t => {
  let allowed = true;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"], beforeRun: async () => { allowed = false; } });
  t.mock.method(f.plugin as any, "threadOwner", async () => allowed ? owner : other);
  try {
    await f.raw({ type: "text", text: "核对运行中的 Owner", thread_id: "thread-1795451643303-8375-e25b" }, { encrypted: false });
    assert.deepEqual(f.abilityCalls.map(call => call.path), ["agent/task/new", "agent/task/run"]);
    assert.ok(!f.sent.some(item => item.payload?.text?.includes("原生回复：")));
    assert.ok(f.warnings.includes("AUN 新话题原生任务失败"));
  } finally { await f.close(); }
});

test("非 Owner 不能读取原生目录，其他 Agent 的原生话题仍明确拒绝附件", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    const directory = await f.options(token);
    assert.equal(directory.data.length, 2);
    const recentCalls = f.abilityCalls.filter(call => call.path.endsWith("/recent")).length;
    const denied = await f.request({ type: "menu.options", name: "topic", menu_token: token, args: { metadataOnly: true } }, { from: other });
    assert.equal(denied.error.code, "NOT_ALLOWED");
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/recent")).length, recentCalls);

    const topic = directory.data[0].value;
    await f.raw({ type: "text", text: "带附件的原生话题", thread_id: topic, attachments: [{
      owner_aid: owner, object_key: "sample.txt", filename: "sample.txt", content_type: "text/plain", size_bytes: 1,
    }] });
    assert.equal(f.abilityCalls.some(call => call.path.endsWith("/run")), false);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("不支持") && item.payload.thread_id === topic));
  } finally { await f.close(); }
});

for (const pluginId of ["cc-tunnel", "codex-tunnel"]) test(`${pluginId} 原生话题附件按绑定 ID 续聊并传入图片字节`, async () => {
  const f = await fixture({ pluginId });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "image", text: "请看这张图", thread_id: topic, attachments: [{
      owner_aid: owner, object_key: "sample.png", filename: "样图.png", content_type: "image/png", size_bytes: testImage.byteLength,
    }] });
    const switched = f.abilityCalls.find(call => call.path === "agent/task/switch");
    const run = f.abilityCalls.find(call => call.path === "agent/task/run");
    assert.deepEqual(switched?.params, { sessionId: "native-a" });
    assert.deepEqual(run?.params, { task: "请看这张图", attachments: [{
      kind: "image", filename: "样图.png", contentType: "image/png", data: Buffer.from(testImage).toString("base64"),
    }] });
    assert.ok(f.sent.some(item => item.payload?.text === "原生回复：请看这张图" && item.payload.thread_id === topic && item.encrypt));
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

for (const pluginId of ["cc-tunnel", "codex-tunnel"]) test(`${pluginId} 新建原生话题首条消息将附件送入新建会话`, async () => {
  const f = await fixture({ pluginId, available: [...abilityPaths, "agent/task/new"] });
  const topic = "thread-1795651200000-8375-e25b";
  try {
    await f.raw({ type: "image", text: "", thread_id: topic, attachments: [{
      owner_aid: owner, object_key: "sample.png", filename: "新话题.png", content_type: "image/png", size_bytes: testImage.byteLength,
    }] }, { encrypted: false });
    assert.deepEqual(f.abilityCalls.filter(call => call.path !== "agent/session/events").map(call => call.path), ["agent/task/new", "agent/task/run"]);
    const run = f.abilityCalls.find(call => call.path === "agent/task/run")!;
    assert.equal(run.params.task, "请处理这些附件。");
    assert.deepEqual(run.params.attachments, [{
      kind: "image", filename: "新话题.png", contentType: "image/png", data: Buffer.from(testImage).toString("base64"),
    }]);
    assert.ok(f.sent.some(item => item.payload?.thread_id === topic && item.payload?.text?.endsWith("原生回复：请处理这些附件。") && item.encrypt));
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("Codex 新话题 Markdown 附件转入正文，后续消息仍使用同一会话", async () => {
  const data = Buffer.from("# 跨 Agent 任务\n请核对原消息类型。\n");
  const f = await fixture({ pluginId: "codex-tunnel", inputAttachment: { data, contentType: "text/markdown" }, available: [...abilityPaths, "agent/task/new", "agent/session/run"] });
  const topic = "thread-1797497089534-3276-99b4";
  try {
    await f.raw({ type: "text", text: "读取这份说明", thread_id: topic, attachments: [{
      owner_aid: owner, object_key: "sample.md", filename: "任务说明.md", content_type: "text/markdown", size_bytes: data.byteLength,
    }] }, { encrypted: false });
    const run = f.abilityCalls.find(call => call.path === "agent/session/run")!;
    assert.ok(run, JSON.stringify({ calls: f.abilityCalls, replies: f.sent.map(item => item.payload?.text) }));
    assert.equal(run.params.attachments, undefined, "普通文件不能传入图片专用契约");
    assert.ok(String(run.params.task).includes("任务说明.md"));
    assert.ok(String(run.params.task).includes(data.toString("utf8")), "Markdown 原文必须进入 Codex 任务正文");
    await f.raw({ type: "text", text: "继续处理", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1);
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/run").map(call => call.params.sessionId), ["native-new-1", "native-new-1"]);
  } finally { await f.close(); }
});

test("Codex 新会话首轮失败仍保存已创建的会话 ID，重试不重复新建", async () => {
  let attempts = 0;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new", "agent/session/run"], beforeRun: async () => {
    if (++attempts === 1) throw new Error("本轮参数校验失败，尚未投递正文");
  } });
  const topic = "thread-1797497089534-3276-99b4";
  try {
    await f.raw({ type: "text", text: "首次请求", thread_id: topic });
    const stored = (await (f.plugin as any).threads.store.read()).records.find((r: any) => r.threadId === topic);
    assert.equal(stored.nativeTask.sessionId, "native-new-1");
    assert.equal(stored.nativeTask.state, "ready");
    await f.raw({ type: "text", text: "重试", thread_id: topic });
    assert.equal(attempts, 2);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1);
    assert.ok(f.sent.some(item => item.payload.text === "原生回复：重试"));
  } finally { await f.close(); }
});

test("Codex 精确原生话题传入图片，校验失败不执行或切换会话", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/session/run"] });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    const attachment = { owner_aid: owner, object_key: "sample.png", filename: "样图.png", content_type: "image/png", size_bytes: testImage.byteLength };
    await f.raw({ type: "image", text: "只看图片", thread_id: topic, attachments: [attachment] });
    assert.deepEqual(f.abilityCalls.find(call => call.path === "agent/session/run")?.params, {
      sessionId: "native-a", task: "只看图片", attachments: [{ kind: "image", filename: "样图.png", contentType: "image/png", data: Buffer.from(testImage).toString("base64") }],
    });
    const count = f.abilityCalls.length;
    await f.raw({ type: "image", text: "损坏附件不能仅发正文", thread_id: topic, attachments: [{ ...attachment, sha256: "0".repeat(64) }] });
    assert.equal(f.abilityCalls.length, count);
    assert.ok(f.sent.some(item => /SHA|哈希|校验/.test(item.payload?.text ?? "") && item.payload.thread_id === topic));
  } finally { await f.close(); }
});

test("没有原生任务能力的普通 Agent 仍可读取既有话题目录", async () => {
  const f = await fixture({ available: [] });
  try {
    await f.raw({ type: "text", text: "普通会话", thread_id: "thread-1794473502577-6332-0e1d" });
    const token = await f.token();
    const directory = await f.options(token);
    assert.equal(directory.error, undefined);
    assert.equal(directory.data.length, 1);
    assert.equal(directory.data[0].agentSessionId, null);
    assert.deepEqual(f.abilityCalls, []);
  } finally { await f.close(); }
});

test("Codex 状态和强制退出绕过原话题长任务队列，只操作 Owner 当前精确线程", async () => {
  const running = deferred(), release = deferred();
  const f = await fixture({ pluginId: "codex-tunnel", beforeRun: async () => { running.resolve(); await release.promise; } });
  let work: Promise<void> | undefined;
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0].value;
    f.abilityCalls.length = 0;
    work = f.raw({ type: "text", text: "长任务", thread_id: topic });
    await running.promise;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([f.raw({ type: "text", text: "/status", thread_id: topic }, { encrypted: false }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("状态命令被长任务阻塞")), 1000); })]);
    } finally { clearTimeout(timer); }
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/status").at(-1)?.params, { sessionId: "native-a" });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/status").at(-1)?.path, "agent/session/status");
    await f.raw({ type: "text", text: "/goal pause", thread_id: topic });
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/goal").at(-1), { path: "agent/session/goal", params: { sessionId: "native-a", action: "pause" }, callerAid: owner });
    const before = f.abilityCalls.length;
    await f.raw({ type: "text", text: "/exit force", thread_id: topic }, { from: other });
    assert.equal(f.abilityCalls.length, before, "非 Owner 不能关闭终端");
    await f.raw({ type: "text", text: "/exit force", thread_id: topic });
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/exit").at(-1), { path: "agent/session/exit", params: { sessionId: "native-a", force: true }, callerAid: owner });
    assert.ok(f.sent.some(item => item.encrypt && item.payload.thread_id === topic && item.payload.text?.includes("历史保留")));
    assert.deepEqual(f.ingressCalls, []);
  } finally { release.resolve(); await work; await f.close(); }
});

test("App 的 stop 优先中断当前话题并取消待发消息，保留其它话题和后续续聊", async () => {
  const running = deferred(), release = deferred();
  let block = true;
  let nativeSignal: AbortSignal | undefined;
  const f = await fixture({ pluginId: "codex-tunnel", beforeRun: async (_params, signal) => {
    nativeSignal = signal;
    if (block) { running.resolve(); await release.promise; }
  }, beforeAbilityStart: async path => {
    if (path === "agent/session/stop") assert.equal(nativeSignal?.aborted, false, "显式停止前不能由取消信号重复中断原生轮次");
  } });
  const work: Promise<void>[] = [];
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    work.push(f.raw({ type: "text", text: "长任务", thread_id: topic }, { message_id: "original-stop-request" }));
    await running.promise;
    work.push(f.raw({ type: "text", text: "停止前的排队消息", input_mode: "follow_up", thread_id: topic }));
    for (let i = 0; i < 100 && !f.notified.some(item => item.params.status === "queued"); i++) await new Promise(resolve => setTimeout(resolve, 5));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([f.raw({ type: "text", text: "/stop", thread_id: topic }, { encrypted: false }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("stop 被原任务阻塞")), 1000); })]);
    } finally { clearTimeout(timer); }
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/stop"), [
      { path: "agent/session/stop", params: { sessionId: "native-a" }, callerAid: owner },
    ]);
    assert.ok(f.sent.some(item => item.encrypt && item.payload.thread_id === topic && /已停止/.test(item.payload.text)));
    assert.ok(f.notified.some(item => item.params.task_id === "original-stop-request" && item.params.status === "completed"));
    block = false; release.resolve(); await Promise.all(work);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 1);
    await f.raw({ type: "text", text: "原话题继续", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).at(-1)?.params.task, "原话题继续");
    assert.deepEqual(f.ingressCalls, []);
  } finally { release.resolve(); await Promise.allSettled(work); await f.close(); }
});

for (const projected of [true, false]) test(`Codex ${projected ? "已有" : "新建"}话题新消息默认立即打断旧任务，在同一原生线程继续`, async () => {
  const entered = deferred(), release = deferred();
  let nativeSignal: AbortSignal | undefined;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new", "agent/session/run"],
    beforeRun: async (params, signal) => { if (params.task === "未完成旧任务") { nativeSignal = signal; entered.resolve(); await release.promise; } },
    beforeAbilityStart: async path => { if (path === "agent/session/stop") {
      assert.equal(nativeSignal?.aborted, false, "立即插入必须只经停止能力中断原生轮次");
      release.resolve();
    } },
  });
  let first: Promise<void> | undefined;
  try {
    const topic = projected ? (await f.options(await f.token())).data[0].value : `thread-${randomUUID()}`;
    first = f.raw({ type: "text", text: "未完成旧任务", thread_id: topic });
    await entered.promise;
    const original = f.abilityCalls.find(call => call.path === "agent/session/run")?.params.sessionId;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([f.raw({ type: "text", text: "立即插入的新指令", thread_id: topic, ...(projected ? {} : { input_mode: "interrupt" }) }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("新消息仍在等待旧任务自然完成")), 1500); })]);
    } finally { clearTimeout(timer); }
    await first;
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/stop").map(call => call.params), [{ sessionId: original }]);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/run").at(-1)?.params.sessionId, original);
    assert.ok(f.sent.some(item => item.payload.text === "原生回复：立即插入的新指令"));
    assert.ok(!f.sent.some(item => item.payload.text === "原生回复：未完成旧任务"));
    assert.ok(!f.notified.some(item => item.params.status === "queued"));
  } finally { release.resolve(); await first; await f.close(); }
});

test("Codex 明确 follow_up 时仍排队，默认打断不影响其它话题", async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/session/run"], beforeRun: async params => {
    if (params.task === "排队前任务") { entered.resolve(); await release.promise; }
  } });
  const work: Promise<void>[] = [];
  try {
    const [one, two] = (await f.options(await f.token())).data;
    work.push(f.raw({ type: "text", text: "排队前任务", thread_id: one.value })); await entered.promise;
    work.push(f.raw({ type: "text", text: "明确排队", input_mode: "follow_up", thread_id: one.value }));
    await f.raw({ type: "text", text: "另一话题立即处理", thread_id: two.value });
    assert.ok(!f.abilityCalls.some(call => call.path === "agent/session/stop"));
    assert.ok(!f.abilityCalls.some(call => call.params.task === "明确排队"));
    release.resolve(); await Promise.all(work);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/run").at(-1)?.params.task, "明确排队");
  } finally { release.resolve(); await Promise.allSettled(work); await f.close(); }
});

test("App 明确立即插入也能停止重载前的原生任务，不依赖本机排队记录", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/session/run"] });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "重载后立即插入", input_mode: "interrupt", thread_id: topic });
    const actions = f.abilityCalls.filter(call => ["agent/session/stop", "agent/session/run"].includes(call.path));
    assert.deepEqual(actions.map(call => call.path), ["agent/session/stop", "agent/session/run"]);
    assert.ok(actions.every(call => call.params.sessionId === "native-a"));
  } finally { await f.close(); }
});

test("Codex 立即插入遇到停止结果未知时不投递新消息，也不重试中断", async () => {
  const entered = deferred(), release = deferred();
  let nativeSignal: AbortSignal | undefined;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/session/run"], beforeRun: async (_params, signal) => { nativeSignal = signal; entered.resolve(); await release.promise; },
    beforeAbilityStart: async path => { if (path === "agent/session/stop") throw new Error("停止状态未知，等待原任务回执"); },
  });
  let first: Promise<void> | undefined;
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    first = f.raw({ type: "text", text: "旧任务", thread_id: topic }); await entered.promise;
    await f.raw({ type: "text", text: "不得投递新指令", thread_id: topic });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/stop").length, 1);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/run").length, 1);
    assert.equal(nativeSignal?.aborted, false, "停止状态未知时不能再经取消信号重发中断");
    assert.ok(f.sent.some(item => item.payload.reply_state === "failed" && /立即插入未确认/.test(item.payload.text)));
  } finally { release.resolve(); await first; await f.close(); }
});

test("Codex 没有显式停止接管时，话题取消仍传递给原生执行", async () => {
  const entered = deferred(), release = deferred();
  let nativeSignal: AbortSignal | undefined;
  const f = await fixture({ pluginId: "codex-tunnel", beforeRun: async (_params, signal) => { nativeSignal = signal; entered.resolve(); await release.promise; } });
  let task: Promise<void> | undefined;
  try {
    const topicId = (await f.options(await f.token())).data[0].value;
    task = f.raw({ type: "text", text: "等待取消", thread_id: topicId }); await entered.promise;
    const threads = (f.plugin as any).threads;
    threads.runtime.interrupt((await threads.store.read()).records.find((record: ThreadRecord) => record.threadId === topicId));
    assert.equal(nativeSignal?.aborted, true);
    assert.ok(!f.abilityCalls.some(call => call.path === "agent/session/stop"));
  } finally { release.resolve(); await task; await f.close(); }
});

test("Codex 手动停止与立即插入共用停止顺序，迟到停止不能中断后来的任务", async () => {
  const entered = deferred(), stopped = deferred(), releaseStop = deferred(), releaseRun = deferred();
  let stopCalls = 0;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/session/run"], beforeRun: async params => {
    if (params.task === "原任务") { entered.resolve(); await releaseRun.promise; }
  }, beforeAbilityStart: async path => { if (path === "agent/session/stop") {
    if (++stopCalls === 1) { stopped.resolve(); await releaseStop.promise; }
    releaseRun.resolve();
  } } });
  const work: Promise<void>[] = [];
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    work.push(f.raw({ type: "text", text: "原任务", thread_id: topic })); await entered.promise;
    work.push(f.raw({ type: "text", text: "/stop", thread_id: topic })); await stopped.promise;
    work.push(f.raw({ type: "text", text: "立即插入", thread_id: topic }));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(stopCalls, 1, "前一个停止未完成时不能再次发中断");
    assert.ok(!f.abilityCalls.some(call => call.params.task === "立即插入"));
    releaseStop.resolve(); await Promise.all(work);
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).at(-1)?.params.task, "立即插入");
  } finally { releaseStop.resolve(); releaseRun.resolve(); await Promise.allSettled(work); await f.close(); }
});

test("Codex 会话命令由 AUN 处理或明确拒绝，不作为模型输入", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    f.abilityCalls.length = 0;
    for (const text of ["/new", "/slist", "/session abc", "/rename 新标题", "/del abc", "/compact", "/fork", "/rewind", "/renew", "/repair", "/clear", "/stop extra"]) {
      await f.raw({ type: "text", text, thread_id: topic });
    }
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
    assert.deepEqual(f.ingressCalls, []);
    const before = f.abilityCalls.filter(call => call.path === "agent/session/stop").length;
    await f.raw({ type: "text", text: "/stop", thread_id: topic }, { from: other });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/stop").length, before);
    await f.raw({ type: "text", text: "/cancel", thread_id: topic });
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/stop").at(-1)?.params, { sessionId: "native-a" });
  } finally { await f.close(); }
});

test("App 会话命令目录由 AUN 返回实际能力，停止及历史别名清晰可见", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const token = await f.token();
    const all = await f.request({ type: "menu.query", name: "slash-commands", menu_token: token, args: { view: "commands", level: "all" } });
    assert.equal(all.error, undefined);
    assert.ok(all.data.commands.some((item: any) => item.command === "/stop" && item.aliases.includes("/cancel")));
    assert.ok(all.data.commands.some((item: any) => item.command === "/hs" && item.aliases.includes("/resume")));
    assert.ok(!all.data.commands.some((item: any) => item.command === "/compact"));
    const common = await f.request({ type: "menu.query", name: "slash-commands", menu_token: token, args: { view: "commands" } });
    assert.ok(common.data.commands.every((item: any) => item.common));
    const invalid = await f.request({ type: "menu.query", name: "slash-commands", menu_token: token, args: { view: "commands", level: "bad" } });
    assert.equal(invalid.error.code, "INVALID_ARGUMENT");
  } finally { await f.close(); }
});

test("Codex /goal 透传到当前原生线程，支持查看、设置、修改、暂停、恢复、完成和清除", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0].value;
    f.abilityCalls.length = 0;
    for (const [text, expected] of [
      ["/goal", { sessionId: "native-a", action: "get" }],
      ["/goal 完成迁移", { sessionId: "native-a", action: "set", objective: "完成迁移" }],
      ["/goal edit 保持测试通过", { sessionId: "native-a", action: "edit", objective: "保持测试通过" }],
      ["/goal pause", { sessionId: "native-a", action: "pause" }],
      ["/goal resume", { sessionId: "native-a", action: "resume" }],
      ["/goal complete", { sessionId: "native-a", action: "complete" }],
      ["/goal clear", { sessionId: "native-a", action: "clear" }],
    ] as const) {
      await f.raw({ type: "text", text, thread_id: topic }, { encrypted: false });
      assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/goal").at(-1), { path: "agent/session/goal", params: expected, callerAid: owner });
    }
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/goal").length, 7);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(f.sent.filter(item => item.payload?.thread_id === topic).every(item => item.encrypt === true));
    assert.ok(f.sent.some(item => item.payload?.thread_id === topic && item.payload?.text?.includes("目标操作：pause")));
  } finally { await f.close(); }
});

test("Codex /help 按当前目标分层展示命令并支持返回上一级，不进入模型", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    f.abilityCalls.length = 0;
    const texts = () => f.sent.filter(item => item.payload?.thread_id === topic && item.payload?.type === "text").map(item => String(item.payload.text));
    await f.raw({ type: "text", text: "/help", thread_id: topic });
    const root = texts().at(-1)!;
    assert.match(root, /\/help goal/);
    assert.match(root, /\/help all/);
    await f.raw({ type: "text", text: "/help goal", thread_id: topic });
    assert.match(texts().at(-1)!, /\/goal <目标正文>/);
    await f.raw({ type: "text", text: "/help history", thread_id: topic });
    assert.match(texts().at(-1)!, /\/hs|\/history/);
    await f.raw({ type: "text", text: "/help session", thread_id: topic });
    assert.match(texts().at(-1)!, /\/status/);
    await f.raw({ type: "text", text: "/help all", thread_id: topic });
    assert.match(texts().at(-1)!, /\/stop/);
    await f.raw({ type: "text", text: "/help ..", thread_id: topic });
    assert.equal(texts().at(-1), root);
    await f.raw({ type: "text", text: "/help back", thread_id: topic });
    assert.equal(texts().at(-1), root);
    await f.raw({ type: "text", text: "/help unknown", thread_id: topic });
    assert.match(texts().at(-1)!, /\/help goal/);
    await f.raw({ type: "text", text: "/help all", thread_id: topic }, { from: other });
    assert.ok(!f.sent.some(item => item.to === other && item.payload?.text?.includes("/goal <目标正文>")));
    assert.deepEqual(f.abilityCalls, []);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(texts().every(text => text.length > 0));
  } finally { await f.close(); }
});

test("Codex 新话题首条 /goal 先开独立终端并绑定原生线程，再设置目标", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"] });
  const freshTopic = "thread-1795533704813-1722-0cdb";
  try {
    await f.raw({ type: "text", text: "/goal 不得触发", thread_id: freshTopic, topicName: "新 Goal", topicStatus: "active" }, { from: other });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 0, "非 Owner 不能新开 Codex 终端");
    await f.raw({ type: "text", text: "/goal 检查新话题的状态", thread_id: freshTopic, topicName: "新 Goal", topicStatus: "active" });

    assert.equal(f.abilityCalls[0]?.path, "agent/task/new", JSON.stringify(f.sent.map(item => item.payload)));
    assert.deepEqual(f.abilityCalls.find(call => call.path === "agent/session/goal"), {
      path: "agent/session/goal", params: { sessionId: "native-new-1", action: "set", objective: "检查新话题的状态" }, callerAid: owner,
    });
    assert.ok(!f.abilityCalls.some(call => call.path === "agent/task/run"), "Goal 正文不能被当作普通任务发送");
    const detail = await f.query(await f.token(), freshTopic);
    assert.equal(detail.data.agentSessionId, "native-new-1");
    assert.ok(f.sent.some(item => item.encrypt && item.payload.thread_id === freshTopic && item.payload.text?.includes("目标操作：set")));
  } finally { await f.close(); }
});

test("Codex 新话题开终端结果未知后不重复创建", async () => {
  let fail = true;
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"], beforeAbilityStart: async path => {
    if (path === "agent/task/new" && fail) { fail = false; throw new Error("终端创建回执未知"); }
  } });
  const freshTopic = "thread-1795533704814-1722-0cdb";
  try {
    await f.raw({ type: "text", text: "/goal 检查", thread_id: freshTopic, topicName: "新 Goal", topicStatus: "active" });
    await f.raw({ type: "text", text: "/goal 检查", thread_id: freshTopic });

    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1, JSON.stringify(f.sent.map(item => item.payload)));
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/goal").length, 0);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("创建状态未知") || item.payload?.text?.includes("状态未知")));
  } finally { await f.close(); }
});

test("Codex 主话题设置 Goal 新开专属终端，后续命令和聊天复用该终端", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"], runAttachments: [
    { owner_aid: self, object_key: "result.txt", filename: "主话题.txt", content_type: "text/plain", size_bytes: 1, sha256: "a".repeat(64) },
  ] });
  try {
    await f.raw({ type: "text", text: "/goal 主话题目标" }, { encrypted: false });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1);
    assert.deepEqual(f.abilityCalls.find(call => call.path === "agent/session/goal")?.params,
      { sessionId: "native-new-1", action: "set", objective: "主话题目标" });
    await f.raw({ type: "text", text: "/goal pause", thread_id: mainTopicId(self, owner) });
    await f.restart();
    await f.raw({ type: "text", text: "/hs" });
    await f.raw({ type: "text", text: "继续主话题" });
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 1);
    assert.ok(f.abilityCalls.some(call => call.path === "agent/task/read" && call.params.sessionId === "native-new-1"));
    assert.ok(f.abilityCalls.some(call => call.path === "agent/task/switch" && call.params.sessionId === "native-new-1"));
    assert.ok(f.sent.some(item => item.payload.text?.includes("目标操作：set")));
    assert.ok(f.sent.some(item => item.payload.type === "file"));
    assert.ok(f.sent.every(item => item.encrypt && item.payload.thread_id === undefined));
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("Codex 空主话题查询只提示创建方法，不误开终端或调用其它线程", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"] });
  try {
    await f.raw({ type: "text", text: "/goal" });
    assert.deepEqual(f.abilityCalls, []);
    assert.ok(f.sent.some(item => item.payload.text?.includes("/goal <目标正文>")));
    assert.ok(!f.sent.some(item => item.payload.text?.includes("NOT_FOUND")));
  } finally { await f.close(); }
});

test("Codex 旧空投影不能通过命令或消息绕过话题隔离", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const threads = (f.plugin as any).threads;
    const record = (await threads.store.read()).records.find((r: any) => r.agentSessionId === "native-a");
    await threads.store.transaction((file: any) => { file.records.find((r: any) => r.threadId === record.threadId).messages = []; });
    await f.raw({ type: "text", text: "/hs", thread_id: record.threadId });
    await f.raw({ type: "text", text: "不能续聊其它 AID 的线程", thread_id: record.threadId });
    assert.deepEqual(f.abilityCalls, []);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(f.sent.some(item => item.payload.text?.includes("NOT_FOUND")));
    assert.ok(f.sent.some(item => item.payload.text?.includes("请刷新话题目录")));
  } finally { await f.close(); }
});

test("Codex /goal 拒绝非 Owner、缺失话题、附件和超长目标，不交给模型", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "/goal 不能执行", thread_id: topic }, { from: other });
    await f.raw({ type: "text", text: "/goal 不能执行" });
    await f.raw({ type: "text", text: "/goal 不能执行", thread_id: topic, attachments: [{ filename: "a.txt" }] });
    await f.raw({ type: "text", text: `/goal ${"x".repeat(4001)}`, thread_id: topic });
    await f.raw({ type: "text", text: "/goal pause 其它参数", thread_id: topic });
    await f.raw({ type: "text", text: "/goal edit", thread_id: topic });
    assert.deepEqual(f.abilityCalls, []);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("4000")));
  } finally { await f.close(); }
});

test("Codex 原生话题聚合 delta 后只回传一条完整正文", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", runText: "Goal 正在执行，结果已完成", runStream: async onMessage => {
    await onMessage?.("Goal 正在执行，", { delta: true });
    await onMessage?.("结果已完成", { delta: true });
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "继续 Goal", thread_id: topic });
    const texts = f.sent.filter(item => item.encrypt && item.payload?.type === "text" && item.payload.thread_id === topic).map(item => item.payload.text);
    assert.deepEqual(texts, ["Goal 正在执行，结果已完成"]);
  } finally { await f.close(); }
});

test("Codex 普通来信也聚合正文，空白片段保留且完成前不发送", async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ pluginId: "codex-tunnel", ingressStream: async reply => {
    await reply("完整"); await reply(" "); await reply("正文");
    entered.resolve(); await release.promise;
    await reply("。 ");
  } });
  let running: Promise<void> | undefined;
  try {
    running = f.raw({ type: "text", text: "检查普通来信" }, { from: other });
    await entered.promise;
    assert.equal(f.sent.filter(item => item.payload?.type === "text").length, 0);
    release.resolve(); await running;
    assert.deepEqual(f.sent.filter(item => item.payload?.type === "text").map(item => item.payload.text), ["完整 正文。 "]);
  } finally { release.resolve(); await running; await f.close(); }
});

for (const nativeProjection of [true, false]) test(`Codex ${nativeProjection ? "目录原生" : "新建映射"}话题重试活动 Goal 时恢复正文监听，不重复提交任务`, async () => {
  const f = await fixture({ pluginId: "codex-tunnel", beforeRun: async () => {
    throw Object.assign(new Error("目标正在自动执行"), { code: "CODEX_GOAL_ACTIVE" });
  }, goalEvents: async params => ({ sessionId: params.sessionId, cursor: params.cursor ? "fixture:1" : "fixture:0",
    goalStatus: params.cursor ? "complete" : "active", running: !params.cursor,
    events: params.cursor ? [{ type: "text", text: "旧 Goal 继续执行的真实正文" }] : [] }) });
  try {
    let topic: string;
    if (nativeProjection) topic = (await f.options(await f.token())).data[0].value;
    else {
      const threads = (f.plugin as any).threads;
      const record = await threads.register({ self, peer: owner, threadId: `thread-${randomUUID()}` }, { name: "已有 Goal" });
      await threads.bindNativeTask(record, { agentPlugin: "codex-tunnel", association: "binding-v1", state: "ready", sessionId: "native-a" });
      topic = record.threadId;
    }
    await f.raw({ type: "text", text: "重试继续", thread_id: topic }, { encrypted: false });
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload?.text === "Codex 目标已完成。"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.sent.some(item => item.payload?.text === "旧 Goal 继续执行的真实正文"), JSON.stringify(f.sent.map(item => item.payload)));
    assert.ok(f.sent.some(item => item.payload?.text?.includes("本条未作为新任务提交")));
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/run").length, 1);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/new").length, 0);
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/session/goal").map(call => call.params), [{ sessionId: "native-a", action: "get" }]);
    assert.ok(f.sent.filter(item => item.payload?.type === "text").every(item => item.encrypt && item.payload.thread_id === topic));
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("Codex 长任务尚未完成时正文已经回到原话题，提问和最终余文均保留", async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ pluginId: "codex-tunnel", runText: "第一段\n最终结果", runStream: async onMessage => {
    await onMessage!("第一段", { delta: true });
    await onMessage!("请选择：1 或 2");
    entered.resolve();
    await release.promise;
  } });
  let running: Promise<void> | undefined;
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    running = f.raw({ type: "text", text: "继续", thread_id: topic });
    await entered.promise;
    const texts = () => f.sent.filter(item => item.payload?.type === "text" && item.payload.text && item.payload.thread_id === topic).map(item => item.payload.text);
    assert.deepEqual(texts(), ["第一段", "请选择：1 或 2"]);
    release.resolve(); await running;
    assert.deepEqual(texts(), ["第一段", "请选择：1 或 2", "\n最终结果"]);
  } finally { release.resolve(); await running; await f.close(); }
});

test("Codex 聚合期间结果改写时发送完整最终正文，不发送旧片段", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"], runText: "被改写的结果", runStream: async onMessage => {
    await onMessage!("已经发送的正文", { delta: true });
  } });
  try {
    const topic = `thread-${Date.now()}-6332-0e1d`;
    await f.raw({ type: "text", text: "新话题", thread_id: topic });
    const texts = f.sent.filter(item => item.payload?.type === "text" && item.payload.thread_id === topic).map(item => item.payload.text);
    assert.ok(!texts.includes("已经发送的正文"));
    assert.equal(texts.length, 1);
    assert.ok(texts[0].endsWith("被改写的结果"));
  } finally { await f.close(); }
});

test("Goal 跨轮询聚合正文，每轮完成才发送，提问立即回传", async () => {
  const waiting = deferred(), release = deferred();
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    const cursor = params.cursor;
    if (!cursor) return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "active", running: true, events: [] };
    if (cursor === "fixture:0") return { sessionId: params.sessionId, cursor: "fixture:1", goalStatus: "active", running: true,
      events: [{ type: "text", text: "第一段 " }] };
    if (cursor === "fixture:1") {
      waiting.resolve(); await release.promise;
      return { sessionId: params.sessionId, cursor: "fixture:2", goalStatus: "active", running: true,
        events: [{ type: "text", text: "完整正文" }, { type: "status", text: "Codex 本轮完成，目标状态继续由 Codex 管理" },
          { type: "input", text: "请选择：1 或 2" }] };
    }
    return { sessionId: params.sessionId, cursor: "fixture:3", goalStatus: "complete", running: false,
      events: [{ type: "text", text: "最终" }, { type: "text", text: "结果" }] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    const texts = () => f.sent.filter(item => item.payload?.type === "text" && item.payload.thread_id === topic).map(item => item.payload.text);
    await f.raw({ type: "text", text: "/goal 测试正文聚合", thread_id: topic });
    await waiting.promise;
    assert.ok(!texts().includes("第一段 "));
    release.resolve();
    for (let i = 0; i < 400 && !texts().includes("Codex 目标已完成。"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(texts().slice(1), ["第一段 完整正文", "请选择：1 或 2", "最终结果", "Codex 目标已完成。"]);
  } finally { release.resolve(); await f.close(); }
});

test("Goal 后台正文和提问加密返回原话题，完成状态不能丢失最终正文", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => ({ sessionId: params.sessionId,
    cursor: params.cursor ? "fixture:3" : "fixture:0", goalStatus: params.cursor ? "complete" : "none", running: false,
    events: params.cursor ? [{ type: "text", text: "后台目标的实际正文" }, { type: "input", text: "请选择：1. 当前目录" }, { type: "text", text: "目标最终结果" }] : [] }) });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "/goal 完成只读检查", thread_id: topic });
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload?.text === "Codex 目标已完成。"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const texts = f.sent.filter(item => item.payload?.type === "text" && item.payload?.thread_id === topic);
    for (const text of ["后台目标的实际正文", "请选择：1. 当前目录", "目标最终结果", "Codex 目标已完成。"]) assert.ok(texts.some(item => item.encrypt && item.payload.text === text), text);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/goal").length, 1);
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("重复查询 Goal 保留旧监听，不能跳过尚未投递的正文", async () => {
  const entered = deferred(), release = deferred();
  let reads = 0;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (!params.cursor) return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "active", running: true, events: [] };
    if (++reads === 1) { entered.resolve(); await release.promise; }
    return { sessionId: params.sessionId, cursor: "fixture:1", goalStatus: "complete", running: false, events: [{ type: "text", text: "尚未投递的重要正文" }] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "/goal 验证", thread_id: topic });
    await entered.promise;
    await f.raw({ type: "text", text: "/goal", thread_id: topic });
    release.resolve();
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload?.text === "Codex 目标已完成。"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/events" && !call.params.cursor).length, 1);
    assert.equal(f.sent.filter(item => item.payload?.text === "尚未投递的重要正文").length, 1);
  } finally { release.resolve(); await f.close(); }
});

test("同时到达的 Goal 命令也只能建立一个话题监听", async () => {
  const release = deferred(); let baselines = 0;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (!params.cursor) { baselines++; await new Promise(resolve => setImmediate(resolve)); }
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "active", running: true, events: [] };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await Promise.all([f.raw({ type: "text", text: "/goal 检查", thread_id: topic }), f.raw({ type: "text", text: "/goal", thread_id: topic })]);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/session/events" && call.params.cursor).length, 1);
    assert.equal(baselines, 1);
  } finally { release.resolve(); await f.close(); }
});

test("旧 Goal 发送完成回执期间设置新目标，监听仍继续工作", async () => {
  const entered = deferred(), release = deferred(); let controls = 0, emitted = false;
  const f = await fixture({ pluginId: "codex-tunnel", beforeSend: async text => { if (text === "Codex 目标已完成。") { entered.resolve(); await release.promise; } },
    beforeAbilityStart: async path => { if (path === "agent/session/goal") controls++; },
    goalEvents: async params => {
      const events = params.cursor && controls > 1 && !emitted ? [{ type: "text", text: "新目标的真实正文" }, { type: "status", text: "Codex 本轮完成" }] : [];
      if (events.length) emitted = true;
      return { sessionId: params.sessionId, cursor: `fixture:${emitted ? 1 : 0}`, goalStatus: controls > 1 ? "active" : "complete", running: controls > 1, events };
    } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "/goal", thread_id: topic }); await entered.promise;
    await f.raw({ type: "text", text: "/goal 新目标", thread_id: topic }); release.resolve();
    for (let i = 0; i < 250 && !f.sent.some(item => item.payload?.text === "新目标的真实正文"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.sent.some(item => item.payload?.text === "新目标的真实正文"));
  } finally { release.resolve(); await f.close(); }
});

test("Goal 回传真正读取失败时明确报错，绑定变化后不向旧话题发送", async () => {
  let changed!: () => void;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (params.cursor) { changed(); return { sessionId: params.sessionId, cursor: "fixture:1", goalStatus: "active", running: true, events: [{ type: "text", text: "禁止发送旧正文" }] }; }
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  changed = () => { (f.plugin as any).bindingTimes[self] = "binding-v2"; };
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "/goal 检查", thread_id: topic });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(f.sent.some(item => item.payload?.text?.includes("禁止发送旧正文")), false);
  } finally { await f.close(); }
  const failure = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    if (params.cursor) throw Object.assign(new Error("原生事件访问被拒绝"), { code: "CODEX_RPC_-32600" });
    return { sessionId: params.sessionId, cursor: "fixture:0", goalStatus: "none", running: false, events: [] };
  } });
  try {
    const topic = (await failure.options(await failure.token())).data[0].value;
    await failure.raw({ type: "text", text: "/goal 检查", thread_id: topic });
    for (let i = 0; i < 100 && !failure.sent.some(item => item.payload?.text?.includes("CODEX_RPC_-32600")); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(failure.sent.some(item => item.payload?.text?.includes("会话同步失败") && item.payload.text.includes("CODEX_RPC_-32600")));
  } finally { await failure.close(); }
});

test("Codex 目标调用前绑定变化时不执行，失败返回具体阶段和原因", async () => {
  let changed!: () => Promise<void>;
  const f = await fixture({ pluginId: "codex-tunnel", beforeAbilityStart: async path => { if (path === "agent/session/goal") await changed(); } });
  changed = async () => { (f.plugin as any).bindingTimes[self] = "binding-v2"; };
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "/goal pause", thread_id: topic });
    assert.deepEqual(f.abilityCalls.filter(call => call.path !== "agent/session/events").map(call => call.path), ["agent/session/goal"]);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(!f.sent.some(item => item.payload?.text?.includes("目标操作")));
  } finally { await f.close(); }
  const failure = await fixture({ pluginId: "codex-tunnel", beforeAbilityStart: async path => {
    if (path === "agent/session/goal") throw new Error("CODEX_RPC_TIMEOUT：请求 thread/goal/set 超时；状态未知，不会自动重发");
  } });
  try {
    const topic = (await failure.options(await failure.token())).data[0].value;
    await failure.raw({ type: "text", text: "/goal pause", thread_id: topic });
    assert.ok(failure.sent.some(item => item.encrypt && item.payload.thread_id === topic && item.payload.text?.includes("Codex 原生目标接口") && item.payload.text.includes("CODEX_RPC_TIMEOUT")));
  } finally { await failure.close(); }
});

test("Codex 历史命令只读当前话题，默认最近 20 条且 resume 可读取更早页", async () => {
  const cursor = `codex-recent:${"a".repeat(64)}:2`;
  const f = await fixture({ pluginId: "codex-tunnel", readResult: { complete: false, nextCursor: cursor } });
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "/history", thread_id: topic });
    assert.deepEqual(f.abilityCalls.map(call => [call.path, call.params]), [["agent/task/read", { sessionId: "native-a", limit: 20 }]]);
    const first = f.sent.filter(item => item.payload?.thread_id === topic && item.payload?.type === "text");
    assert.ok(first.some(item => item.payload.text.includes("用户输入") && item.payload.text.includes("电脑端输入内容")));
    assert.ok(first.some(item => item.payload.text.includes("Codex 回答") && item.payload.text.includes("历史记录")));
    assert.ok(first.some(item => item.payload.text.includes(`/hs 20 ${cursor}`)));
    assert.ok(first.every(item => item.encrypt === true));
    await f.raw({ type: "text", text: `/resume 2 ${cursor}`, thread_id: topic });
    assert.deepEqual(f.abilityCalls.at(-1)?.params, { sessionId: "native-a", limit: 2, cursor });
    assert.ok(f.abilityCalls.every(call => call.path === "agent/task/read"));
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("未加密的 Owner 历史命令也读取精确话题，正文只加密回传", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "/history", thread_id: topic }, { encrypted: false });
    assert.deepEqual(f.abilityCalls.map(call => call.path), ["agent/task/read"]);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("电脑端输入内容") && item.payload.thread_id === topic && item.encrypt === true));
    assert.ok(f.sent.every(item => item.encrypt === true));
    await f.raw({ type: "text", text: "/history", thread_id: topic }, { encrypted: false, from: other });
    await f.raw({ type: "text", text: "/history", thread_id: topic }, { encrypted: false, group_id: "group-a" });
    assert.equal(f.abilityCalls.length, 1);
    assert.equal(f.ingressCalls.length, 0);
  } finally { await f.close(); }
});

test("hs 简写沿用历史分页和身份校验，不进入模型", async () => {
  const cursor = "codex-page:YWJj";
  const f = await fixture({ pluginId: "codex-tunnel", readResult: { complete: false, nextCursor: cursor } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "/hs", thread_id: topic }, { encrypted: false });
    assert.deepEqual(f.abilityCalls.map(call => call.params), [{ sessionId: "native-a", limit: 20 }]);
    assert.ok(f.sent.some(item => item.encrypt && item.payload.thread_id === topic && item.payload.text?.includes(`/hs 20 ${cursor}`)));
    await f.raw({ type: "text", text: `/HS 2 ${cursor}`, thread_id: topic });
    assert.deepEqual(f.abilityCalls.at(-1)?.params, { sessionId: "native-a", limit: 2, cursor });
    await f.raw({ type: "text", text: "/hs 0", thread_id: topic });
    await f.raw({ type: "text", text: "/hs", thread_id: topic }, { from: other });
    assert.equal(f.abilityCalls.length, 2);
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("Codex 分页遇到无文字的小页仍返回更早页命令", async () => {
  const cursor = "codex-page:YWJj";
  const f = await fixture({ pluginId: "codex-tunnel", readResult: { turns: [], complete: false, nextCursor: cursor } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "/history", thread_id: topic });
    assert.ok(f.sent.some(item => item.encrypt && item.payload.thread_id === topic && item.payload.text?.includes(`/hs 20 ${cursor}`)));
  } finally { await f.close(); }
});

test("Codex 历史命令支持已有新话题映射，不会新建或继续执行任务", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const service = (f.plugin as any).threads;
    const topic = await service.register({ self, peer: owner, threadId: `thread-${randomUUID()}` }, { name: "已有新话题" });
    await service.bindNativeTask(topic, { agentPlugin: "codex-tunnel", association: "binding-v1", state: "ready", sessionId: "native-b" });
    await f.raw({ type: "text", text: "/resume", thread_id: topic.threadId });
    assert.deepEqual(f.abilityCalls.map(call => [call.path, call.params]), [["agent/task/read", { sessionId: "native-b", limit: 20 }]]);
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("Codex 历史拒绝非 Owner、无映射、附件及错误参数，不把命令交给模型", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: "/history", thread_id: topic }, { from: other });
    await f.raw({ type: "text", text: "/history" });
    await f.raw({ type: "text", text: "/history 0", thread_id: topic });
    await f.raw({ type: "text", text: "/history 101", thread_id: topic });
    await f.raw({ type: "text", text: "/resume 2 extra extra", thread_id: topic });
    await f.raw({ type: "text", text: "/history 2 eyJraW5kIjoicmVhZCJ9", thread_id: topic });
    await f.raw({ type: "text", text: "/history\n其它内容", thread_id: topic });
    await f.raw({ type: "text", text: "/history", thread_id: topic, attachments: [{ owner_aid: owner, object_key: "sample.txt", filename: "sample.txt", content_type: "text/plain", size_bytes: 1 }] });
    assert.deepEqual(f.abilityCalls, []);
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(!f.sent.some(item => item.payload?.text?.includes("电脑端输入内容")));
    assert.ok(f.sent.some(item => item.payload?.text?.includes("NOT_ALLOWED")));
    assert.ok(f.sent.some(item => item.payload?.text?.includes("话题")));
  } finally { await f.close(); }
});

test("Codex 历史为空或读取失败时给出具体原因，分片前再次验证绑定", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", readResult: { turns: [] } });
  try {
    const directory = await f.options(await f.token()), topic = directory.data[0].value;
    await f.raw({ type: "text", text: "/history", thread_id: topic });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("Codex") && item.payload.text.includes("没有")));
  } finally { await f.close(); }
  const failure = await fixture({ pluginId: "codex-tunnel", beforeAbilityStart: async path => { if (path === "agent/task/read") throw new Error("CODEX_RPC_TIMEOUT：thread/read 超时"); } });
  try {
    const directory = await failure.options(await failure.token()), topic = directory.data[0].value;
    await failure.raw({ type: "text", text: "/history", thread_id: topic });
    assert.ok(failure.sent.some(item => item.payload?.text?.includes("CODEX_RPC_TIMEOUT") && item.payload.text.includes("读取")));
  } finally { await failure.close(); }
  let changed!: () => Promise<void>;
  const invalidated = await fixture({ pluginId: "codex-tunnel", beforeAbilityStart: async path => { if (path === "agent/task/read") await changed(); } });
  changed = async () => { (invalidated.plugin as any).bindingTimes[self] = "binding-v2"; };
  try {
    const directory = await invalidated.options(await invalidated.token()), topic = directory.data[0].value;
    await invalidated.raw({ type: "text", text: "/history", thread_id: topic });
    assert.ok(!invalidated.sent.some(item => item.payload?.text?.includes("电脑端输入内容")));
  } finally { await invalidated.close(); }
});

test("Codex 长历史分片加密回到原话题，不混入其它话题", async () => {
  const longText = "较长的真实回答。".repeat(1500);
  const f = await fixture({ pluginId: "codex-tunnel", readResult: { turns: [
    { id: "long-a", role: "assistant", text: longText },
  ] } });
  try {
    const directory = await f.options(await f.token()), topic = directory.data[0].value;
    await f.raw({ type: "text", text: "/history", thread_id: topic });
    const replies = f.sent.filter(item => item.payload?.type === "text" && item.payload?.text?.includes("历史分片"));
    assert.ok(replies.length > 1);
    assert.ok(replies.every(item => item.encrypt === true && item.to === owner && item.payload.thread_id === topic && Buffer.byteLength(item.payload.text, "utf8") < 12000));
    assert.deepEqual(f.abilityCalls.filter(call => call.path !== "agent/task/recent").map(call => call.path), ["agent/task/read"]);
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("Codex 历史回传重连期间 Owner 改变时不得重试发送正文", async () => {
  const f = await fixture({ pluginId: "codex-tunnel" });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    const plugin = f.plugin as any;
    const client = plugin.clients.get(self).client;
    let attempts = 0, reconnects = 0;
    client.call = async () => {
      attempts++;
      throw Object.assign(new Error("client is not connected"), { name: "ConnectionError" });
    };
    client.connect = async () => { reconnects++; plugin.threadOwner = async () => other; };
    await f.raw({ type: "text", text: "/history", thread_id: topic });
    assert.equal(reconnects, 1);
    assert.equal(attempts, 1);
  } finally { await f.close(); }
});

test("Claude 历史保留独立游标并提示更早分页，拒绝 Codex 游标", async () => {
  const cursor = "eyJraW5kIjoicmVhZCJ9";
  const f = await fixture({ pluginId: "cc-tunnel", readResult: { complete: false, nextCursor: cursor } });
  try {
    const directory = await f.options(await f.token()), topic = directory.data[0].value;
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: `/cc history 2 ${cursor}`, thread_id: topic });
    assert.deepEqual(f.abilityCalls.map(call => call.params), [{ sessionId: "native-a", limit: 2, cursor }]);
    assert.ok(f.sent.some(item => item.payload?.text?.includes(`读取命令：/hs 20 ${cursor}`)));
    f.abilityCalls.length = 0;
    await f.raw({ type: "text", text: `/cc history 2 codex-recent:${"a".repeat(64)}:2`, thread_id: topic });
    assert.deepEqual(f.abilityCalls, []);
    assert.deepEqual(f.ingressCalls, []);
  } finally { await f.close(); }
});

test("cc-tunnel 原生话题可展示历史并把普通输入交给原 Claude 进程", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: abilityPaths });
  try {
    const token = await f.token();
    const directory = await f.options(token);
    assert.equal(directory.data.length, 2);
    const topic = directory.data[0];
    assert.equal((await f.query(token, topic.value)).data.agentSessionId, "native-a");

    await f.raw({ type: "text", text: "/cc status", thread_id: topic.value });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("任务运行中；有终端") && item.payload.thread_id === topic.value && item.encrypt === true));
    await f.raw({ type: "text", text: "/cc history 2", thread_id: topic.value });
    assert.deepEqual(f.abilityCalls.filter(call => call.path === "agent/task/read").map(call => call.params), [{ sessionId: "native-a", limit: 2 }]);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("电脑端输入内容") && item.payload.thread_id === topic.value && item.encrypt === true));
    assert.ok(f.sent.some(item => item.payload?.text?.includes("Claude 端回答内容") && item.payload.thread_id === topic.value && item.encrypt === true));

    const callsBeforeText = f.abilityCalls.length;
    await f.raw({ type: "text", text: "请继续写代码", thread_id: topic.value });
    const directCalls = f.abilityCalls.slice(callsBeforeText);
    assert.deepEqual(directCalls.map(call => call.path), ["agent/task/switch", "agent/task/run"]);
    assert.deepEqual(directCalls[0].params, { sessionId: "native-a" });
    assert.deepEqual(directCalls[1].params, { task: "请继续写代码" });
    assert.deepEqual(f.ingressCalls, []);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("原生回复：请继续写代码") && item.payload.thread_id === topic.value && item.encrypt === true));

    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value, request_id: "mirror-request" });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("镜像已开启") && item.payload.thread_id === topic.value && item.encrypt === true));
    const mirrored = f.sent.filter(item => item.payload?.text?.includes("实时镜像") && item.payload.thread_id === topic.value);
    assert.equal(mirrored.length, 2);
    assert.ok(mirrored.every(item => item.payload.role === "reply" && item.payload.request_id === undefined), "后台镜像不沿用开启命令的请求编号");
    assert.ok(f.sent.some(item => item.payload?.text?.includes("镜像已开启") && item.payload.request_id === "mirror-request"));
    await f.raw({ type: "text", text: "/cc mirror status", thread_id: topic.value });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("Claude 会话镜像：已开启") && item.payload.thread_id === topic.value));
    await f.raw({ type: "text", text: "/cc mirror off", thread_id: topic.value });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("镜像已关闭") && item.payload.thread_id === topic.value && item.encrypt === true));
  } finally { await f.close(); }
});

test("cc-tunnel 普通 AUN 话题向 ingress 传递真实 Peer 和原始附件", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: abilityPaths });
  try {
    const threadId = "thread-1794473502577-6332-0e1d";
    await f.raw({ type: "text", text: "请直接回答", thread_id: threadId });
    await f.raw({ type: "text", text: "同一话题中的后续消息", thread_id: threadId });
    const calls = f.ingressCalls.map(claudeIngress);
    assert.deepEqual(calls.map(call => [call.peer, call.body]), [[owner, "请直接回答"], [owner, "同一话题中的后续消息"]]);
    assert.deepEqual(calls[0].route, calls[1].route);
    assert.deepEqual(calls[0].route.slice(0, 4), [self, owner, threadId, "binding-v1"]);
    assert.match(calls[0].route[4], /^[0-9a-f-]{36}$/);
    assert.ok(f.sent.some(item => item.payload?.thread_id === threadId && item.encrypt === true));
    await f.raw({ type: "image", text: "带附件", thread_id: threadId, attachments: [{ owner_aid: owner, object_key: "sample.png", filename: "sample.png", content_type: "image/png", size_bytes: testImage.byteLength }] });
    assert.equal(f.ingressCalls.length, 3);
    assert.deepEqual((f.ingressAttachments.at(-1) as any[])[0], { kind: "image", filename: "sample.png", contentType: "image/png", data: testImage });
  } finally { await f.close(); }
});

test("Claude 新话题来源在失败重试间稳定，多个话题和改绑代次各自隔离", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: [] });
  try {
    const first = "thread-1795418408611-abcd-0001", second = "thread-1795418408611-abcd-0002";
    await f.raw({ type: "text", text: "新建甲", thread_id: first });
    await f.raw({ type: "text", text: "新建乙", thread_id: second });
    await f.raw({ type: "text", text: "重试甲", thread_id: first });
    const calls = f.ingressCalls.map(claudeIngress);
    assert.deepEqual(calls[0].route, calls[2].route);
    assert.notDeepEqual(calls[0].route, calls[1].route);
    assert.notEqual(calls[0].route[4], calls[1].route[4]);
    assert.deepEqual(calls.map(call => call.body), ["新建甲", "新建乙", "重试甲"]);

    await f.changeBinding();
    await f.raw({ type: "text", text: "新关联中的甲", thread_id: first });
    const rebound = claudeIngress(f.ingressCalls[3]);
    assert.deepEqual(rebound.route.slice(0, 3), [self, owner, first]);
    assert.equal(rebound.route[3], "binding-v2");
    assert.notDeepEqual(rebound.route, calls[0].route);
  } finally { await f.close(); }
});

test("cc-tunnel 普通聊天加密发送失败时不得降级明文或重复发送", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", failEncrypted: true });
  try {
    await f.raw({ type: "text", text: "检查加密回传", thread_id: "main:" + [self, owner].sort().join(":") });
    assert.deepEqual(f.ingressCalls.map(claudeIngress).map(call => [call.peer, call.body]), [[owner, "检查加密回传"]]);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].encrypt, true);
    assert.ok(f.warnings.includes("AUN 消息处理失败"));
  } finally { await f.close(); }
});

test("Claude 镜像发送结果未知后暂停，不自动重发；显式 reset 后可重新开启", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: ["agent/task/recent", "agent/task/read", "agent/session/changes"] });
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0];
    const plugin = f.plugin as any;
    const sendText = plugin.sendText.bind(f.plugin);
    let mirrorAttempts = 0;
    plugin.sendText = async (...args: any[]) => {
      if (typeof args[2] === "string" && args[2].includes("实时镜像")) { mirrorAttempts++; throw new Error("投递回执未知"); }
      return sendText(...args);
    };
    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value, request_id: "mirror-request" });
    assert.equal(mirrorAttempts, 1);
    let entry = plugin.ccMirrorStore.list()[0];
    assert.equal(entry.enabled, false);
    assert.equal(entry.unknownSourceId, "u-1:0:0");
    assert.equal(entry.inFlightSourceId, undefined);

    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value });
    assert.equal(mirrorAttempts, 1);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("仍处于暂停状态") && item.payload.thread_id === topic.value));

    await f.raw({ type: "text", text: "/cc mirror reset", thread_id: topic.value });
    entry = plugin.ccMirrorStore.list()[0];
    assert.equal(entry.unknownSourceId, undefined);
    assert.equal(entry.enabled, false);
    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value });
    assert.equal(mirrorAttempts, 1);
    assert.equal(plugin.ccMirrorStore.list()[0].enabled, true);
  } finally { await f.close(); }
});

test("Claude 镜像按源消息分片去重，并在重启恢复时将未确认项暂停", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: ["agent/task/recent", "agent/task/read", "agent/session/changes"], repeatChanges: true });
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0];
    const plugin = f.plugin as any;
    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value });
    let mirrored = f.sent.filter(item => item.payload?.text?.includes("实时镜像") && item.payload.thread_id === topic.value);
    assert.equal(mirrored.length, 2);
    assert.ok(mirrored.every(item => item.encrypt === true));

    await plugin.pollCcMirrors();
    mirrored = f.sent.filter(item => item.payload?.text?.includes("实时镜像") && item.payload.thread_id === topic.value);
    assert.equal(mirrored.length, 2);

    const store = plugin.ccMirrorStore;
    const current = store.list()[0];
    await store.put({ ...current, inFlightSourceId: "crash-pending:0:0" });
    await plugin.pollCcMirrors();
    const recovered = store.get(current.key);
    assert.equal(recovered.enabled, false);
    assert.equal(recovered.unknownSourceId, "crash-pending:0:0");
    assert.equal(recovered.inFlightSourceId, undefined);
    mirrored = f.sent.filter(item => item.payload?.text?.includes("实时镜像") && item.payload.thread_id === topic.value);
    assert.equal(mirrored.length, 2);
  } finally { await f.close(); }
});

test("Claude 镜像遇到 AUN 绑定代次变化后停止同步", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: ["agent/task/recent", "agent/task/read", "agent/session/changes"], repeatChanges: true });
  try {
    const token = await f.token(), directory = await f.options(token), topic = directory.data[0];
    const plugin = f.plugin as any;
    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value });
    const initialCount = f.sent.filter(item => item.payload?.text?.includes("实时镜像") && item.payload.thread_id === topic.value).length;
    assert.equal(initialCount, 2);

    await f.changeBinding();
    await plugin.pollCcMirrors();
    const entry = plugin.ccMirrorStore.list()[0];
    assert.equal(entry.enabled, false);
    assert.equal(entry.pauseReason, "authorization_changed");
    const afterRebindCount = f.sent.filter(item => item.payload?.text?.includes("实时镜像") && item.payload.thread_id === topic.value).length;
    assert.equal(afterRebindCount, initialCount);
  } finally { await f.close(); }
});

test("原生话题 switch/run 期间的逐次确认能力调用排在同一队列", async () => {
  const entered = deferred(), release = deferred();
  let blocked = false;
  const f = await fixture({ beforeSwitch: async () => {
    if (blocked) return;
    blocked = true;
    entered.resolve();
    await release.promise;
  } });
  try {
    const token = await f.token();
    const directory = await f.options(token);
    const topic = directory.data[0].value;
    const running = f.raw({ type: "text", text: "原生任务", thread_id: topic });
    await entered.promise;
    const otherSwitch = (f.plugin as any).callPluginAbility("workbuddy", "agent/task/switch", { sessionId: "native-b" }, {
      providerAid: self, callerAid: owner, expiresAt: Date.now() + 60_000, beforeStart() {},
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.abilityCalls.filter(call => call.path.endsWith("/switch") || call.path.endsWith("/run")).map(call => [call.path, call.params]), [
      ["agent/task/switch", { sessionId: "native-a" }],
    ]);
    release.resolve();
    await Promise.all([running, otherSwitch]);
    assert.deepEqual(f.abilityCalls.filter(call => call.path.endsWith("/switch") || call.path.endsWith("/run")).map(call => [call.path, call.params]), [
      ["agent/task/switch", { sessionId: "native-a" }],
      ["agent/task/run", { task: "原生任务" }],
      ["agent/task/switch", { sessionId: "native-b" }],
    ]);
  } finally { release.resolve(); await f.close(); }
});

test("桌面 Ability 排队期间绑定变化时，原生话题不会启动旧会话", async () => {
  const entered = deferred(), release = deferred();
  let blocked = false;
  const f = await fixture({ beforeAbilityStart: async path => {
    if (path !== "agent/task/switch" || blocked) return;
    blocked = true;
    entered.resolve();
    await release.promise;
  } });
  try {
    const token = await f.token();
    const directory = await f.options(token);
    const topic = directory.data[0].value;
    const pending = f.raw({ type: "text", text: "不应启动", thread_id: topic });
    await entered.promise;
    (f.plugin as any).bindingTimes[self] = "binding-v2";
    release.resolve();
    await pending;
    assert.equal(f.abilityCalls.filter(call => call.path.endsWith("/run")).length, 0);
  } finally { release.resolve(); await f.close(); }
});

test("没有关联时间的旧配置支持投影与原生 FS 附件回传", async () => {
  const attachment = { owner_aid: self, object_key: "native/result.png", filename: "result.png", content_type: "image/png", size_bytes: 1, sha256: "a".repeat(64) };
  const f = await fixture({ withoutBindingTime: true, runAttachments: [attachment] });
  try {
    const token = await f.token();
    const directory = await f.options(token);
    assert.equal(directory.data.length, 2);
    const topic = directory.data[0].value;
    await f.raw({ type: "text", text: "回传图片", thread_id: topic });
    const reply = f.sent.find(item => item.payload?.type === "image");
    assert.equal(reply?.encrypt, true);
    assert.equal(reply?.payload.thread_id, topic);
    assert.deepEqual(reply?.payload.attachments, [attachment]);
    assert.ok(f.sent.some(item => item.payload?.text === "原生回复：回传图片"));
  } finally { await f.close(); }
});

test("重载先取消原生话题输出，不等待无法取消的底层任务结束", { timeout: 3_000 }, async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ beforeRun: async () => { entered.resolve(); await release.promise; } });
  try {
    const directory = await f.options(await f.token());
    const pending = f.raw({ type: "text", text: "重载中的任务", thread_id: directory.data[0].value });
    await entered.promise;
    await f.changeBinding();
    await pending;
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.some(item => item.payload?.text === "原生回复：重载中的任务"), false);
  } finally { release.resolve(); await f.close(); }
});

test("关联版本变化后旧原生话题不执行，删除期间完成的原生任务不回传迟到回复", async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ beforeRun: async () => { entered.resolve(); await release.promise; } });
  try {
    const token = await f.token();
    const directory = await f.options(token);
    assert.equal(directory.data.length, 2);
    const topic = directory.data[0].value;
    await f.changeBinding();
    const before = f.abilityCalls.length;
    await f.raw({ type: "text", text: "旧关联任务", thread_id: topic });
    assert.equal(f.abilityCalls.length, before);

    const freshToken = await f.token();
    const freshDirectory = await f.options(freshToken);
    const freshTopic = freshDirectory.data[0].value;
    const pending = f.raw({ type: "text", text: "删除中的任务", thread_id: freshTopic });
    await entered.promise;
    const deleted = await f.action(freshToken, "delete", freshTopic);
    assert.deepEqual(deleted.data, { deleted: true });
    release.resolve();
    await pending;
    assert.equal(f.sent.some(item => item.payload?.text === "原生回复：删除中的任务"), false);
  } finally { release.resolve(); await f.close(); }
});

test("Claude 独立话题首轮保留启动终端所需的认证路由", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: [] });
  try {
    const threadId = "thread-1795590938671-abcd-0001";
    await f.raw({ type: "text", text: "仅回复验收标记", thread_id: threadId });
    const match = f.ingressCalls[0]?.match(/^\u001ecc-tunnel-peer:([^\n]+)\n\u001ecc-tunnel-route:([A-Za-z0-9_-]+)\n([\s\S]*)$/);
    assert.ok(match, "缺少话题路由会错误选择已有进程，无法创建 Claude 终端");
    const route = JSON.parse(Buffer.from(match[2], "base64url").toString("utf8"));
    assert.deepEqual(route.slice(0, 4), [self, owner, threadId, "binding-v1"]);
    assert.match(route[4], /^[0-9a-f-]{36}$/);
    assert.equal(match[3], "仅回复验收标记");
  } finally { await f.close(); }
});


for (const status of ["completed", "failed"] as const) test(`原生工具${status}前发送完整进度，任务结束只发送剩余正文`, async () => {
  const entered = deferred(), release = deferred();
  const tool = { callId: "turn:tool-1", name: "shell", status: "running", summary: "执行命令", arguments: '{"command":"git status"}' };
  const f = await fixture({ pluginId: "codex-tunnel", runText: "完整正文", runStream: async onMessage => {
    await onMessage!("完", { delta: true });
    await onMessage!("整", { delta: true });
    await onMessage!("工具调用中", { toolCall: tool } as any);
    await onMessage!("重复工具调用中", { toolCall: tool } as any);
    await onMessage!("工具结束", { toolCall: { ...tool, status } } as any);
    entered.resolve(); await release.promise;
    await onMessage!("正文", { delta: true });
  } });
  let running: Promise<void> | undefined;
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    running = f.raw({ type: "text", text: "检查工具进度", thread_id: topic });
    await entered.promise;
    for (let i = 0; i < 100 && !f.sent.some(item => item.payload?.type === "tool_result"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const cards = f.sent.filter(item => ["tool_call", "tool_result"].includes(item.payload?.type));
    assert.deepEqual(cards.map(item => item.payload.type), ["tool_call", "tool_result"]);
    assert.ok(cards.every(item => item.encrypt && item.to === owner && item.payload.thread_id === topic && item.payload.call_id === tool.callId && item.payload.terminal === false));
    assert.ok(cards.every(item => item.payload.arguments === tool.arguments));
    assert.equal(cards[1].payload.ok, status === "completed");
    assert.deepEqual(f.sent.filter(item => item.payload?.type === "text" && item.payload.text).map(item => item.payload.text), ["完整"]);
    assert.ok(f.sent.findIndex(item => item.payload?.text === "完整") < f.sent.findIndex(item => item.payload?.type === "tool_call"));
    release.resolve(); await running;
    assert.deepEqual(f.sent.filter(item => item.payload?.type === "text" && item.payload.text).map(item => item.payload.text), ["完整", "正文"]);
  } finally { release.resolve(); await running; await f.close(); }
});

test("工具卡片发送失败仍返回最终正文", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", failTools: true, runText: "最终正文", runStream: async onMessage => {
    await onMessage!("工具进度", { toolCall: { callId: "t:1", name: "shell", status: "running", summary: "执行命令" } } as any);
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "检查", thread_id: topic });
    assert.ok(f.warnings.some(text => text.includes("工具卡片")));
    assert.deepEqual(f.sent.filter(item => item.payload?.type === "text").map(item => item.payload.text), ["最终正文"]);
  } finally { await f.close(); }
});

test("Goal 在工具卡片前发送聚合进度，余文和完成状态不丢失", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => ({ sessionId: params.sessionId,
    cursor: params.cursor ? "fixture:1" : "fixture:0", goalStatus: params.cursor ? "complete" : "active", running: !params.cursor,
    events: params.cursor ? [
      { type: "text", text: "完整" },
      { type: "tool", text: "工具调用中", toolCall: { callId: "g:1", name: "shell", status: "running", summary: "执行命令" } },
      { type: "tool", text: "工具完成", toolCall: { callId: "g:1", name: "shell", status: "completed", summary: "执行命令" } },
      { type: "text", text: "正文" },
    ] : [] }) });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "/goal 检查工具进度", thread_id: topic });
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload?.text === "Codex 目标已完成。"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    for (let i = 0; i < 100 && !f.sent.some(item => item.payload?.type === "tool_result"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const cards = f.sent.filter(item => ["tool_call", "tool_result"].includes(item.payload?.type));
    assert.deepEqual(cards.map(item => item.payload.type), ["tool_call", "tool_result"]);
    assert.ok(cards.every(item => item.encrypt && item.payload.thread_id === topic && item.payload.call_id === "g:1"));
    assert.deepEqual(f.sent.filter(item => ["完整", "正文"].includes(item.payload?.text)).map(item => item.payload.text), ["完整", "正文"]);
    assert.ok(f.sent.findIndex(item => item.payload?.text === "完整") < f.sent.findIndex(item => item.payload?.type === "tool_call"));
    assert.ok(f.sent.some(item => item.payload?.text === "Codex 目标已完成。"));
  } finally { await f.close(); }
});

for (const nativeProjection of [true, false]) test(`${nativeProjection ? "目录原生" : "新建映射"}话题失败状态包含阶段、原始错误码及原因`, async () => {
  const f = await fixture({ pluginId: "codex-tunnel", available: [...abilityPaths, "agent/task/new"], beforeRun: async () => {
    throw Object.assign(new Error("连续 1200000 毫秒无进展；原任务可能仍在执行，任务状态未知"), { code: "CODEX_TURN_TIMEOUT" });
  } });
  try {
    const topic = nativeProjection ? (await f.options(await f.token())).data[0].value : `thread-${randomUUID()}`;
    await f.raw({ type: "text", text: "继续", thread_id: topic });
    const failure = f.notified.find(item => item.params.status === "error");
    assert.ok(failure, "失败不能只保存在本地日志");
    assert.equal(failure.params.error_code, "CODEX_TURN_TIMEOUT");
    assert.match(failure.params.text, /阶段：.+错误码：CODEX_TURN_TIMEOUT/);
    assert.match(failure.params.text, /原任务可能仍在执行，任务状态未知/);
    assert.equal(failure.params.thread_id, topic);
    assert.equal(failure.params.text, f.sent.filter(item => item.payload?.type === "text").at(-1)?.payload.text);
    assert.match(failure.params.error_message, /1200000/);
  } finally { await f.close(); }
});

test("原生能力包装保留底层错误码与具体连接原因", async () => {
  const f = await fixture({ pluginId: "codex-tunnel", beforeRun: async () => {
    throw new Error("连接 Codex 失败", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:12345"), { code: "ECONNREFUSED" }) });
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "继续", thread_id: topic });
    const failure = f.notified.find(item => item.params.status === "error");
    assert.equal(failure?.params.error_code, "ECONNREFUSED");
    assert.match(failure?.params.text ?? "", /127\.0\.0\.1:12345/);
  } finally { await f.close(); }
});

for (const goal of [false, true]) test(`${goal ? "Goal" : "普通任务"}的卡片确认延迟不阻塞最终正文`, async () => {
  const release = deferred();
  const events = ["running", "completed"].map(status => ({ type: "tool", text: "执行命令", toolCall: { callId: "slow:1", name: "shell", status, summary: "执行命令" } }));
  const f = await fixture({ pluginId: "codex-tunnel", beforeToolSend: () => release.promise, runText: "完整正文",
    runStream: async onMessage => { for (const event of events) await onMessage!(event.text, { toolCall: event.toolCall } as any); },
    ...(goal ? { goalEvents: async (params: Record<string, unknown>) => ({ sessionId: params.sessionId,
      cursor: params.cursor ? "fixture:1" : "fixture:0", goalStatus: params.cursor ? "complete" : "active", running: !params.cursor,
      events: params.cursor ? [...events, { type: "text", text: "完整正文" }] : [] }) } : {}),
  });
  let running: Promise<void> | undefined;
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    running = f.raw({ type: "text", text: goal ? "/goal 检查" : "检查", thread_id: topic });
    for (let i = 0; i < 100 && !f.sent.some(item => item.payload?.text === "完整正文"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.sent.some(item => item.payload?.text === "完整正文"), "卡片确认不能阻塞正文");
    assert.equal(f.sent.some(item => item.payload?.type === "tool_call"), false);
    release.resolve(); await running;
    for (let i = 0; i < 100 && !f.sent.some(item => item.payload?.type === "tool_result"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(f.sent.filter(item => ["tool_call", "tool_result"].includes(item.payload?.type)).map(item => item.payload.type), ["tool_call", "tool_result"]);
  } finally { release.resolve(); await running; await f.close(); }
});

test("普通 Codex 对话结束后仍把终端新轮次正文和工具回传同一话题", async () => {
  let terminal = false, emitted = false;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    const events = params.cursor && terminal && !emitted ? [
      { type: "text", text: "终端发起后的完整回答" },
      { type: "tool", text: "运行命令", toolCall: { callId: "terminal:tool", name: "exec_command", status: "running", summary: "运行命令", arguments: '{"cmd":"pwd"}' } },
      { type: "status", text: "Codex 本轮完成" },
    ] : [];
    if (events.length) emitted = true;
    return { sessionId: params.sessionId, cursor: `fixture:${emitted ? 3 : 0}`, goalStatus: "none", running: false, events };
  } });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "普通任务", thread_id: topic });
    terminal = true;
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload?.text === "终端发起后的完整回答"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.sent.filter(item => item.payload?.text === "终端发起后的完整回答" && item.payload.thread_id === topic && item.encrypt).length, 1);
    for (let i = 0; i < 100 && !f.sent.some(item => item.payload?.type === "tool_call"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.sent.some(item => item.payload?.type === "tool_call" && item.payload.thread_id === topic));
    await f.plugin.waitForPendingMessages("aun", AbortSignal.timeout(500));
  } finally { await f.close(); }
});

test("Codex 重载恢复已使用话题订阅，未使用的目录投影不自动同步", async () => {
  let terminal = false, emitted = false;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => {
    const events = params.cursor && terminal && !emitted ? [{ type: "text", text: "重载后终端新回答" }] : [];
    if (events.length) emitted = true;
    return { sessionId: params.sessionId, cursor: `fixture:${emitted ? 1 : 0}`, goalStatus: "none", running: false, events };
  } });
  try {
    const threads = (f.plugin as any).threads;
    await threads.store.transaction((file: any) => { file.records[1].messages = []; });
    await f.restart();
    for (let i = 0; i < 350 && !f.abilityCalls.some(call => call.path === "agent/session/events"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    terminal = true;
    for (let i = 0; i < 350 && !f.sent.some(item => item.payload?.text === "重载后终端新回答"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.sent.filter(item => item.payload?.text === "重载后终端新回答").length, 1);
    assert.ok(f.abilityCalls.filter(call => call.path === "agent/session/events").every(call => call.params.sessionId === "native-a"));
  } finally { await f.close(); }
});

test("普通 Codex 同步在权限及映射失效后不发送旧线程内容", async () => {
  let changed = false;
  const f = await fixture({ pluginId: "codex-tunnel", goalEvents: async params => ({ sessionId: params.sessionId, cursor: params.cursor ? "fixture:1" : "fixture:0", goalStatus: "none", running: false,
    events: params.cursor && changed ? [{ type: "text", text: "不能送到旧话题" }] : [] }) });
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    await f.raw({ type: "text", text: "建立普通同步", thread_id: topic });
    (f.plugin as any).bindingTimes[self] = "changed"; changed = true;
    await new Promise(resolve => setTimeout(resolve, 1650));
    assert.ok(!f.sent.some(item => item.payload?.text === "不能送到旧话题"));
  } finally { await f.close(); }
});

for (const pluginId of ["dsh", "doubao", "workbuddy", "qwenwork"]) test(`${pluginId} 原生话题复用 AUN 增量管理，结束前回原话题且只调用一次`, async () => {
  const entered = deferred(), release = deferred();
  const f = await fixture({ pluginId, runText: "第一段最终回复", runStream: async onMessage => {
    await onMessage!("第一段", { delta: true }); entered.resolve(); await release.promise;
  } });
  let running: Promise<void> | undefined;
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    running = f.raw({ type: "text", text: "验证共用回传", thread_id: topic, request_id: "stream-contract-" + pluginId });
    await entered.promise;
    for (let i = 0; i < 200 && !f.sent.some(item => item.payload?.text === "第一段"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const texts = () => f.sent.filter(item => item.payload?.type === "text" && item.payload.text && item.payload.thread_id === topic).map(item => item.payload.text);
    assert.deepEqual(texts(), ["第一段"]);
    release.resolve(); await running;
    assert.deepEqual(texts(), ["第一段", "最终回复"]);
    assert.equal(f.sent.filter(item => item.payload?.reply_state === "completed").length, 1);
    assert.equal(f.sent.find(item => item.payload?.text === "第一段")?.payload.reply_state, "streaming");
    assert.equal(f.abilityCalls.filter(item => item.path === "agent/task/run").length, 1);
    assert.ok(f.sent.filter(item => item.payload?.type === "text").every(item => item.encrypt && item.to === owner));
  } finally { release.resolve(); await running; await f.close(); }
});


test("AUN 结构化确认沿原请求续传，错误与重复响应不进入普通任务", async () => {
  const interaction = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-a", prompt: "是否开始视频生成？", options: [{ optionId: "native-yes", label: "开始生成" }] };
  let continued = 0, announced!: () => void;
  const displayed = new Promise<void>(resolve => { announced = resolve; });
  const f = await fixture({ available: [...abilityPaths, "agent/session/interaction/respond"], interaction, beforeSend: async () => {},
    interactionResponse: async params => { continued++; assert.equal(params.optionId, "native-yes"); return { sessionId: params.sessionId, text: "原视频任务已生成" }; } });
  const originalCall = (f.plugin as any).callAunWithRecovery.bind(f.plugin);
  (f.plugin as any).callAunWithRecovery = async (...args: any[]) => { const result = await originalCall(...args); if (args[1].payload.interaction) announced(); return result; };
  let running: Promise<void> | undefined;
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    running = f.raw({ type: "text", text: "生成视频", thread_id: topic, request_id: "original-video", interaction_mode: "task-bound" });
    await displayed;
    const snapshot = f.sent.find(item => item.payload.interaction)!.payload.interaction;
    const response = { requestId: "original-video", interactionId: snapshot.interactionId, revision: snapshot.revision, sessionId: snapshot.sessionId, optionId: "native-yes", responseId: "response-one" };
    await f.raw({ type: "text", text: "", thread_id: topic, request_id: "response-stale", interaction_response: { ...response, revision: "stale", responseId: "response-stale" } });
    assert.equal(continued, 0);
    await f.raw({ type: "text", text: "", thread_id: topic, request_id: "response-one", interaction_response: response });
    await running;
    await f.raw({ type: "text", text: "", thread_id: topic, request_id: "response-one", interaction_response: response });
    await f.raw({ type: "text", text: "这是不可回落的普通正文", thread_id: topic, request_id: "bad-response", interaction_response: { invalid: true } });
    assert.equal(continued, 1);
    assert.equal(f.abilityCalls.filter(call => call.path === "agent/task/run").length, 1);
    assert.equal(f.ingressCalls.length, 0);
    assert.ok(f.sent.some(item => item.payload.request_id === "original-video" && item.payload.text === "原视频任务已生成"));
    assert.ok(f.sent.some(item => item.payload.request_id === "original-video" && item.payload.reply_state === "completed"));
  } finally { await f.close(); await running; }
});

for (const pluginId of ["workbuddy", "doubao"]) test(`AUN ${pluginId} 将用户输入响应回传为原任务的 input`, async () => {
  const interaction = { interactionId: "interaction-input", revision: "revision-one", sessionId: "native-a", prompt: "如何处理？", options: [
    { optionId: "custom", label: "按用户输入处理", input: true as const },
  ] };
  let continued = 0, announced!: () => void;
  const displayed = new Promise<void>(resolve => { announced = resolve; });
  const f = await fixture({ pluginId, available: [...abilityPaths, "agent/session/interaction/respond"], interaction,
    interactionResponse: async params => {
      continued++;
      assert.equal(params.input, "保留红字并按原段落打印");
      assert.equal(Object.hasOwn(params, "text"), false);
      return { sessionId: params.sessionId, text: "原任务已继续" };
    } });
  const originalCall = (f.plugin as any).callAunWithRecovery.bind(f.plugin);
  (f.plugin as any).callAunWithRecovery = async (...args: any[]) => { const result = await originalCall(...args); if (args[1].payload.interaction) announced(); return result; };
  let running: Promise<void> | undefined;
  try {
    const topic = (await f.options(await f.token())).data[0].value;
    running = f.raw({ type: "text", text: "处理文档", thread_id: topic, request_id: "original-input", interaction_mode: "task-bound" });
    await displayed;
    const snapshot = f.sent.find(item => item.payload.interaction)!.payload.interaction;
    await f.raw({ type: "text", text: "", thread_id: topic, request_id: "response-input", interaction_response: {
      requestId: "original-input", interactionId: snapshot.interactionId, revision: snapshot.revision, sessionId: snapshot.sessionId,
      optionId: "custom", responseId: "response-input", text: "保留红字并按原段落打印",
    } });
    assert.ok(f.sent.some(item => item.payload.text === "原任务确认已接收。"), "AUN 应接收并绑定用户输入响应");
    await running;
    assert.equal(continued, 1);
    assert.equal(f.ingressCalls.length, 0);
    assert.ok(f.sent.some(item => item.payload.request_id === "original-input" && item.payload.text === "原任务已继续"));
  } finally { await f.close(); await running?.catch(() => undefined); }
});

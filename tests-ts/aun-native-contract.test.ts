import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { PluginAbilityDefinition } from "../src-ts/plugin";
import { receiveAunMessage } from "./aun-test-helpers";

const self = "local.agentid.cn", owner = "owner.agentid.cn";
const other = "other.agentid.cn";
const abilityPaths = ["agent/task/recent", "agent/task/read", "agent/session/changes", "agent/task/switch", "agent/task/run"];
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

async function fixture(options: { pluginId?: string; available?: string[]; withoutBindingTime?: boolean; repeatChanges?: boolean; failEncrypted?: boolean; runAttachments?: Array<Record<string, unknown>>; beforeAbilityStart?: (path: string) => Promise<void>; beforeSwitch?: () => Promise<void>; beforeRun?: () => Promise<void> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-native-contract-"));
  const sent: Array<Record<string, any>> = [];
  const abilityCalls: Array<{ path: string; params: Record<string, unknown>; callerAid?: string }> = [];
  const ingressCalls: string[] = [];
  const warnings: string[] = [];
  let receive!: (raw: unknown) => Promise<void>;
  let bindingTime = "binding-v1";
  const pluginId = options.pluginId ?? "workbuddy";
  let selected = "";
  const sessions = [
    { id: "native-a", title: "原生任务甲", updatedAt: "2026-11-17T10:00:00.000Z" },
    { id: "native-b", title: "原生任务乙", updatedAt: "2026-11-17T09:00:00.000Z" },
  ];
  const sdk = { AIDStore: class {
    list() { return { ok: true, data: { identities: [{ aid: self }] } }; }
    load(aid: string) { return { ok: true, data: { aid } }; }
    async resolve() { return { ok: true, data: { agent_md: { aid: self, verification: { status: "verified" },
      content: `---\naid: ${self}\ntype: agent\nowner: ${owner}\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${self}\n---\n` },
      ownership: { status: "consensus", sub_aid: self, owner_aid: owner, cached: false } } }; }
    close() {}
  }, AUNClient: class {
    async checkOwnershipConsensus() { return { status: "consensus", sub_aid: self, owner_aid: owner, cached: false }; }
    on(event: string, callback: (raw: unknown) => void | Promise<void>) {
      if (event === "message.received") receive = raw => receiveAunMessage(plugin, callback, raw);
      return { unsubscribe() {} };
    }
    async connect() {}
    async close() {}
    async call(_method: string, params: Record<string, any>) {
      sent.push(params);
      if (options.failEncrypted && params.encrypt) throw Object.assign(new Error("测试加密连接不可用"), { name: "E2EEError" });
      return { status: "delivered", message_id: randomUUID() };
    }
  } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => {
    ingressCalls.push(message.text);
    await message.reply(`普通回复：${message.text}`);
  } } });
  const activate = () => plugin.activate({ dataDir: root, config: {
    created_aids: [self], bindings: { [self]: pluginId }, binding_times: options.withoutBindingTime ? {} : { [self]: bindingTime },
    root_ca_path: join(process.cwd(), "dist/src-ts/plugins/aun/certs/root.crt"),
  }, logger: { info() {}, warn(message: string) { warnings.push(message); }, error(message: string) { warnings.push(message); } }, pluginStatus: () => "ready", pluginVersion: () => "1.0.0",
  callPlugin: async () => ({ text: "" }), listPluginAbilities: async () => definitions.filter(definition => !options.available || options.available.includes(definition.path)),
  callPluginAbility: async (targetPluginId: string, path: string, rawParams: unknown, invocation: any) => {
    assert.equal(targetPluginId, pluginId);
    const params = rawParams as Record<string, unknown>;
    abilityCalls.push({ path, params, callerAid: invocation.callerAid });
    await options.beforeAbilityStart?.(path);
    invocation.beforeStart?.();
    if (path === "agent/task/recent") return { scope: "sidebar", sessions, complete: true, missingReasons: [], readAt: new Date().toISOString() };
    if (path === "agent/task/read") return { session: { id: params.sessionId, title: "电脑会话" }, turns: [
      { id: "u-1", role: "user", text: "电脑端输入内容" }, { id: "a-1", role: "assistant", text: "Claude 端回答内容" },
    ], scope: "claude-projects:fixture", complete: true, missingReasons: [], readAt: new Date().toISOString() };
    if (path === "agent/session/changes") return { session: { id: params.sessionId, title: "电脑会话" }, changes: params.cursor && !options.repeatChanges ? [] : [
      { sourceId: "u-1", blockIndex: 0, role: "user", text: "电脑端输入内容" }, { sourceId: "a-1", blockIndex: 0, role: "assistant", text: "Claude 端回答内容" },
    ], cursor: "changes-cursor", hasMore: false, resetRequired: false, truncatedBefore: false, scope: "claude-projects:fixture", complete: true, missingReasons: [], readAt: new Date().toISOString() };
    if (path === "agent/task/switch") {
      selected = String(params.sessionId);
      await options.beforeSwitch?.();
      return { sessionId: selected, title: sessions.find(session => session.id === selected)?.title ?? "" };
    }
    if (path === "agent/task/run") {
      await options.beforeRun?.();
      return { sessionId: selected, text: `原生回复：${String(params.task)}`, ...(options.runAttachments ? { attachments: options.runAttachments } : {}) };
    }
    throw new Error(`未知测试能力：${path}`);
  }, http: { register() {}, unregister() {} },
  } as any);
  await activate();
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
    root, sent, abilityCalls, ingressCalls, warnings, plugin, raw, request,
    token: async () => (await request({ type: "menu.token.request" })).data.menu_token as string,
    options: (token: string) => request({ type: "menu.options", name: "topic", menu_token: token, args: { metadataOnly: true } }),
    query: (token: string, target: string) => request({ type: "menu.query", name: "topic", menu_token: token, args: { target } }),
    action: (token: string, action: string, target: string) => request({ type: "menu.action", name: "topic", action, menu_token: token, args: { target } }),
    async changeBinding() { bindingTime = "binding-v2"; await plugin.deactivate("reload"); await activate(); },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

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

test("非 Owner 不能读取原生目录，原生话题附件在桌面任务前明确拒绝", async () => {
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

test("cc-tunnel 原生话题可展示历史并把普通输入交给原 Claude 进程", async () => {
  const f = await fixture({ pluginId: "cc-tunnel", available: abilityPaths });
  try {
    const token = await f.token();
    const directory = await f.options(token);
    assert.equal(directory.data.length, 2);
    const topic = directory.data[0];
    assert.equal((await f.query(token, topic.value)).data.agentSessionId, "native-a");

    await f.raw({ type: "text", text: "/cc status", thread_id: topic.value });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("双向会话") && item.payload.thread_id === topic.value && item.encrypt === true));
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

    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("镜像已开启") && item.payload.thread_id === topic.value && item.encrypt === true));
    const mirrored = f.sent.filter(item => item.payload?.text?.includes("实时镜像") && item.payload.thread_id === topic.value);
    assert.equal(mirrored.length, 2);
    await f.raw({ type: "text", text: "/cc mirror status", thread_id: topic.value });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("Claude 会话镜像：已开启") && item.payload.thread_id === topic.value));
    await f.raw({ type: "text", text: "/cc mirror off", thread_id: topic.value });
    assert.ok(f.sent.some(item => item.payload?.text?.includes("镜像已关闭") && item.payload.thread_id === topic.value && item.encrypt === true));
  } finally { await f.close(); }
});

test("cc-tunnel 普通 AUN 话题向 ingress 传递真实 Peer 并拒绝附件", async () => {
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
    await f.raw({ type: "text", text: "带附件", thread_id: threadId, attachments: [{ owner_aid: owner, object_key: "sample.txt", filename: "sample.txt", content_type: "text/plain", size_bytes: 1 }] });
    assert.equal(f.ingressCalls.length, 2);
    assert.ok(f.sent.some(item => item.payload?.text?.includes("只接收文字")));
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
    await f.raw({ type: "text", text: "/cc mirror on", thread_id: topic.value });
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

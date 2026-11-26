import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRequest } from "../src-ts/agent";
import { CcTunnelPlugin } from "../src-ts/plugins/cc-tunnel";
import { ClaudeSessionReader } from "../src-ts/plugins/cc-tunnel/session-reader";
import { projectClaudeTranscript } from "../src-ts/plugins/cc-tunnel/transcript";
import type { ClaudeInteractiveSession, ClaudeProcessPort } from "../src-ts/plugins/cc-tunnel/running-sessions";

const fixtureRoot = process.env.TMPDIR || tmpdir();
const sessionId = "11111111-1111-4111-8111-111111111111";

test("Claude 文字投影只保留主线程 user/assistant text 并标记未知结构", () => {
  const result = projectClaudeTranscript([
    { type: "user", uuid: "plain", parent_tool_use_id: null, parent_agent_id: null, message: { content: "纯文本用户消息" } },
    { type: "user", uuid: "u1", parent_tool_use_id: null, parent_agent_id: null, message: { content: [{ type: "text", text: "同一句" }, { type: "text", text: "重复" }, { type: "tool_result", content: "secret" }] } },
    { type: "assistant", uuid: "a1", parent_tool_use_id: null, parent_agent_id: null, message: { content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "回答" }, { type: "text", text: "继续" }] } },
    { type: "assistant", uuid: "child", parent_tool_use_id: "tool-1", parent_agent_id: null, message: { content: [{ type: "text", text: "子代理" }] } },
    { type: "system", uuid: "system", parent_tool_use_id: null, parent_agent_id: null, message: { content: [{ type: "text", text: "系统提示" }] } },
    { type: "assistant", uuid: "bad", parent_tool_use_id: null, parent_agent_id: null, message: { content: [{ type: "new-kind", value: "unknown" }] } },
  ]);
  assert.deepEqual(result.turns, [
    { id: "plain", role: "user", text: "纯文本用户消息" },
    { id: "u1", role: "user", text: "同一句\n重复" },
    { id: "a1", role: "assistant", text: "回答\n继续" },
  ]);
  assert.deepEqual(result.changes, [
    { sourceId: "plain", blockIndex: 0, role: "user", text: "纯文本用户消息" },
    { sourceId: "u1", blockIndex: 0, role: "user", text: "同一句" },
    { sourceId: "u1", blockIndex: 1, role: "user", text: "重复" },
    { sourceId: "a1", blockIndex: 1, role: "assistant", text: "回答" },
    { sourceId: "a1", blockIndex: 2, role: "assistant", text: "继续" },
  ]);
  assert.equal(result.complete, false);
  assert.match(result.missingReasons.join(" "), /未知内容/);
  assert.equal(result.revision.length, 64);
});

test("Claude 读取器在白名单项目中分页并使过期游标失效", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-reader-"));
  const project = join(root, "project");
  const configDir = join(root, "claude");
  await mkdir(project);
  await mkdir(configDir);
  let lastModified = 1000;
  let messageRevision = 1;
  const calls: Array<Record<string, unknown>> = [];
  const sdk = {
    async listSessions(options: Record<string, unknown>) {
      calls.push(options);
      return [{ sessionId, summary: "隔离会话", lastModified, cwd: project }];
    },
    async getSessionMessages(id: string, options: Record<string, unknown>) {
      calls.push({ id, ...options });
      return [1, 2, 3].map(index => ({ type: index % 2 ? "user" : "assistant", uuid: `m${index}`, parent_tool_use_id: null, parent_agent_id: null, message: { content: [{ type: "text", text: `正文${index}${messageRevision > 1 && index === 3 ? "更新" : ""}` }] } }));
    },
  };
  try {
    const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
    const reader = await ClaudeSessionReader.create({ projects: [project], claudeConfigDir: configDir }, async () => sdk);
    const list = await reader.listSessions({ limit: 1 });
    assert.equal(list.sessions[0].id, sessionId);
    assert.equal("project" in list.sessions[0], false);
    assert.equal(list.complete, true);
    const first = await reader.readSession({ sessionId, limit: 2 });
    assert.deepEqual(first.turns.map(turn => turn.text), ["正文1", "正文2"]);
    assert.ok(first.nextCursor);
    const second = await reader.readSession({ sessionId, limit: 2, cursor: first.nextCursor });
    assert.deepEqual(second.turns.map(turn => turn.text), ["正文3"]);
    assert.equal(second.nextCursor, undefined);
    await assert.rejects(reader.readSession({ sessionId: "22222222-2222-4222-8222-222222222222", limit: 2 }), /不存在/);
    assert.ok(calls.filter(call => "includeWorktrees" in call).every(call => call.includeWorktrees === false && call.includeProgrammatic === false));
    lastModified++;
    messageRevision++;
    await assert.rejects(reader.readSession({ sessionId, limit: 2, cursor: first.nextCursor }), /游标失效/);
    } finally {
      if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Claude 增量游标允许追加、分页并在锚点前缀变化时要求重建", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-changes-"));
  const project = join(root, "project"), configDir = join(root, "claude");
  await mkdir(project); await mkdir(configDir);
  const row = (uuid: string, text: string | string[]) => ({ type: "assistant", uuid, parent_tool_use_id: null, parent_agent_id: null, message: { content: (Array.isArray(text) ? text : [text]).map(value => ({ type: "text", text: value })) } });
  let rows = [row("m1", "相同正文"), row("m2", ["重复正文第一块", "重复正文第二块"]), row("m3", "第三条")];
  const sdk = {
    async listSessions() { return [{ sessionId, summary: "增量会话", lastModified: 1000, cwd: project }]; },
    async getSessionMessages() { return rows; },
  };
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const reader = await ClaudeSessionReader.create({ projects: [project], claudeConfigDir: configDir }, async () => sdk);
    const initial = await reader.readChanges({ sessionId, limit: 2 });
    assert.deepEqual(initial.changes.map(change => [change.sourceId, change.blockIndex]), [["m2", 0], ["m2", 1], ["m3", 0]]);
    assert.equal(initial.truncatedBefore, true);
    assert.equal(initial.complete, false);

    const unchanged = await reader.readChanges({ sessionId, limit: 2, cursor: initial.cursor });
    assert.deepEqual(unchanged.changes, []);
    assert.equal(unchanged.resetRequired, false);

    rows = [...rows, row("m4", "追加一"), row("m5", "追加二"), row("m6", "追加三")];
    const page = await reader.readChanges({ sessionId, limit: 2, cursor: initial.cursor });
    assert.deepEqual(page.changes.map(change => change.sourceId), ["m4", "m5"]);
    assert.equal(page.hasMore, true);
    const rest = await reader.readChanges({ sessionId, limit: 2, cursor: page.cursor });
    assert.deepEqual(rest.changes.map(change => change.sourceId), ["m6"]);
    assert.equal(rest.hasMore, false);

    rows[0] = row("m1", "分支改写旧内容");
    const changed = await reader.readChanges({ sessionId, limit: 2, cursor: rest.cursor });
    assert.equal(changed.resetRequired, true);
    assert.deepEqual(changed.changes, []);
    assert.match(changed.missingReasons.join(" "), /显式重建/);
  } finally {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude 请求回复读取只接受唯一标记后的 end_turn 助理消息", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-reply-reader-"));
  const project = join(root, "project"), configDir = join(root, "claude");
  await mkdir(project); await mkdir(configDir);
  const requestId = "33333333-3333-4333-8333-333333333333";
  const rows: unknown[] = [
    { type: "user", uuid: "request-user", message: { content: "请求 <!-- cc-tunnel-request:" + requestId + " -->" } },
    { type: "assistant", uuid: "partial", message: { content: [{ type: "text", text: "尚未结束" }], stop_reason: null } },
  ];
  const sdk = {
    async listSessions() { return [{ sessionId, summary: "回复读取", lastModified: Date.now(), cwd: project }]; },
    async getSessionMessages() { return rows; },
  };
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const reader = await ClaudeSessionReader.create({ projects: [project], claudeConfigDir: configDir }, async () => sdk);
    const pending = await reader.readRequestReply(sessionId, requestId, project);
    assert.equal(pending.status, "pending");
    if (pending.status === "pending") assert.match(pending.anchor ?? "", /^[a-f0-9]{64}$/);
    rows[1] = { type: "assistant", uuid: "finished", message: { content: [{ type: "text", text: "最终答复" }], stop_reason: "end_turn" } };
    const result = await reader.readRequestReply(sessionId, requestId, project);
    assert.equal(result.status, "complete");
    if (result.status === "complete") assert.equal(result.text, "最终答复");
    const outOfScope = await reader.readRequestReply(sessionId, requestId, root);
    assert.equal(outOfScope.status, "invalid");
    if (outOfScope.status === "invalid") assert.match(outOfScope.reason, /项目不在白名单/);
  } finally {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude 会话插件声明读取与原生交互能力，配置缺少 Peer 白名单时失败", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-plugin-"));
  const project = join(root, "project");
  const configDir = join(root, "claude");
  await mkdir(project);
  await mkdir(configDir);
  let loaded = 0;
  const plugin = new CcTunnelPlugin(async () => {
    loaded++;
    return { async listSessions() { return []; }, async getSessionMessages() { return []; } };
  });
  try {
    await plugin.activate({ dataDir: root, config: { projects: [project], allowedPeers: ["devproj.agentid.cn"] }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    assert.equal(loaded, 1);
    assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), ["agent/task/recent", "agent/task/read", "agent/session/changes", "agent/task/switch", "agent/task/run", "agent/session/status", "agent/session/exit"]);
    await assert.rejects(plugin.handle({ task: "请修改代码", sessionId: "session" } as AgentRequest), /AUN 调用者身份缺失/);
    assert.deepEqual(await plugin.health(), { status: "ready", message: "Claude Code 通道已就绪", details: { scope: plugin.sessionHistory.scope, writable: true, allowedPeers: 1 } });
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 普通聊天将请求投递到唯一 Claude 交互进程并只返回该回合转录", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-live-"));
  const project = join(root, "project"), configDir = join(root, "claude");
  await mkdir(project); await mkdir(configDir);
  const active: ClaudeInteractiveSession = { pid: 101, sessionId, cwd: project, status: "idle", entrypoint: "cli", kind: "interactive", socket: "socket", procStart: "start-1", version: "2.1.319" };
  let rows: unknown[] = [];
  const sdk = {
    async listSessions() { return [{ sessionId, summary: "隔离终端", lastModified: Date.now(), cwd: project }]; },
    async getSessionMessages() { return rows; },
  };
  const deliveries: Array<{ requestId: string; text: string; caller: string; sessionId: string }> = [];
  const port: ClaudeProcessPort = {
    async listActive() { return [active]; },
    async select(id) { if (id && id !== sessionId) throw new Error("会话不匹配"); return active; },
    async assertCurrent(expected) { if (expected.pid !== active.pid || expected.procStart !== active.procStart) throw new Error("进程变化"); return active; },
    async deliver(target, requestId, text, callerAid) {
      deliveries.push({ requestId, text, caller: callerAid, sessionId: target.sessionId });
      rows = [
        { type: "user", uuid: "user-" + requestId, message: { content: '<aun-message from="' + callerAid + '">\n<!-- cc-tunnel-request:' + requestId + " -->\n" + text + "\n</aun-message>" } },
        { type: "assistant", uuid: "assistant-" + requestId, message: { content: [{ type: "text", text: "由原 Claude 进程生成的答复" }], stop_reason: "end_turn" } },
      ];
    },
  };
  const plugin = new CcTunnelPlugin(async () => sdk, () => port);
  assert.equal(plugin.attachmentInput, true, "宿主必须允许将附件传入 Claude 插件");
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    await plugin.activate({ dataDir: root, config: { projects: [project], allowedPeers: ["devproj.agentid.cn"], pollIntervalMs: 50 }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const response = await plugin.handle({ task: "\u001ecc-tunnel-peer:devproj.agentid.cn\n检查这条通道", sessionId: "22222222-2222-4222-8222-222222222222", newSession: true });
    assert.equal(response.text, "由原 Claude 进程生成的答复");
    assert.equal(response.sessionId, sessionId);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].caller, "devproj.agentid.cn");
    assert.match(String((rows[0] as { message: { content: string } }).message.content), /cc-tunnel-request/);
    await assert.rejects(plugin.handle({ task: "\u001ecc-tunnel-peer:other.agentid.cn\n不允许", sessionId, newSession: false }), /allowedPeers/);
    assert.equal(deliveries.length, 1);
  } finally {
    await plugin.deactivate("stop");
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude 原生话题 switch/run 调用共享 AUN Peer 白名单与原进程回复", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-ability-"));
  const project = join(root, "project"), configDir = join(root, "claude");
  await mkdir(project); await mkdir(configDir);
  let rows: unknown[] = [];
  const sdk = { async listSessions() { return [{ sessionId, summary: "原生话题", lastModified: Date.now(), cwd: project }]; }, async getSessionMessages() { return rows; } };
  const active: ClaudeInteractiveSession = { pid: 102, sessionId, cwd: project, status: "idle", entrypoint: "cli", kind: "interactive", socket: "socket", procStart: "start-2", version: "2.1.319" };
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const file = Buffer.from("附件正文");
  let cleaned = 0;
  const port: ClaudeProcessPort = {
    async listActive() { return [active]; },
    async select(id) { if (id !== sessionId) throw new Error("会话不匹配"); return active; },
    async assertCurrent() { return active; },
    async deliver(target, requestId, text, callerAid, _signal, attachments) {
      assert.deepEqual(attachments, [{ kind: "image", filename: "图片.png", contentType: "image/png", data: new Uint8Array(image) }, { kind: "file", filename: "附件.txt", contentType: "text/plain", data: new Uint8Array(file) }]);
      assert.equal(target.sessionId, sessionId, "附件与消息必须投递到同一个 Claude UUID");
      rows = [
        { type: "user", uuid: "u-" + requestId, message: { content: "<!-- cc-tunnel-request:" + requestId + " -->\n" + text } },
        { type: "assistant", uuid: "a-" + requestId, message: { content: [{ type: "text", text: "原生话题回复" }], stop_reason: "end_turn" } },
      ];
      assert.equal(callerAid, "devproj.agentid.cn");
      assert.equal(target.sessionId, sessionId);
    },
  };
  port.cleanup = async (target) => { assert.equal(target.sessionId, sessionId); cleaned++; };
  const plugin = new CcTunnelPlugin(async () => sdk, () => port);
  assert.equal(plugin.attachmentInput, true, "宿主必须允许将附件传入 Claude 插件");
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    await plugin.activate({ dataDir: root, config: { projects: [project], allowedPeers: ["devproj.agentid.cn"], pollIntervalMs: 50 }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const switchAbility = plugin.abilities.find(item => item.definition.path === "agent/task/switch")!;
    const runAbility = plugin.abilities.find(item => item.definition.path === "agent/task/run")!;
    const signal = new AbortController().signal;
    const switchInvocation = { providerAid: "tunnel.agentid.cn", callerAid: "devproj.agentid.cn", path: "agent/task/switch", signal };
    const runInvocation = { ...switchInvocation, path: "agent/task/run" };
    assert.deepEqual(await switchAbility.handler({ sessionId }, switchInvocation), { sessionId, title: "Claude Code 交互会话" });
    assert.deepEqual(await runAbility.handler({ task: "原生话题输入", attachments: [{
      kind: "image", filename: "图片.png", contentType: "image/png", data: image.toString("base64"),
    }, { kind: "file", filename: "附件.txt", contentType: "text/plain", data: file.toString("base64") }] }, runInvocation), { sessionId, text: "原生话题回复" });
    assert.equal(cleaned, 1, "读取完整回合后清理本轮附件");
  } finally {
    await plugin.deactivate("stop");
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(root, { recursive: true, force: true });
  }
});

for (const reason of ["取消", "超时"]) test(`Claude 请求${reason}后保留原进程可能仍在读取的附件`, async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-retain-"));
  const project = join(root, "project"), configDir = join(root, "claude");
  await mkdir(project); await mkdir(configDir);
  const controller = new AbortController();
  const active: ClaudeInteractiveSession = { pid: 102, sessionId, cwd: project, status: "running", entrypoint: "cli", kind: "interactive", socket: "socket", procStart: "start-2", version: "2.1.319" };
  let delivered = 0, cleaned = 0;
  let rows: unknown[] = [], finish: (() => void) | undefined;
  const port: ClaudeProcessPort = {
    async listActive() { return [active]; }, async select() { return active; }, async assertCurrent() { return active; },
    async deliver(_target, requestId, _text, _callerAid, _signal, attachments) {
      assert.equal(attachments?.length, 1);
      delivered++;
      rows = [{ type: "user", uuid: "u", message: { content: `<!-- cc-tunnel-request:${requestId} -->` } }];
      finish = () => rows.push({ type: "assistant", uuid: "a", message: { content: "读取完成", stop_reason: "end_turn" } });
      if (reason === "取消") controller.abort(new Error("用户取消等待"));
    },
    async cleanup() { cleaned++; },
  };
  const plugin = new CcTunnelPlugin(async () => ({ async listSessions() { return []; }, async getSessionMessages() { return rows; } }), () => port);
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    await plugin.activate({ dataDir: root, config: { projects: [project], allowedPeers: ["devproj.agentid.cn"], pollIntervalMs: 50 }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    await assert.rejects(plugin.handle({ task: "\u001ecc-tunnel-peer:devproj.agentid.cn\n读取附件", sessionId, signal: controller.signal, timeoutMs: 100,
      attachments: [{ kind: "file", filename: "正文.txt", contentType: "text/plain", data: Buffer.from("仍需读取") }] }), reason === "取消" ? /用户取消等待/ : /没有完成该请求/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(delivered, 1);
    assert.equal(cleaned, 0, "通道停止等待不代表 Claude 原回合完成，不能删除附件");
    finish!();
    for (let attempt = 0; attempt < 50 && !cleaned; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(cleaned, 1, "原回合确实结束后应清理附件");
  } finally {
    await plugin.deactivate("stop");
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("取消中间排队请求不会让下一条越过尚未完成的 Claude 回合", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-queue-"));
  const project = join(root, "project");
  await mkdir(project);
  const active: ClaudeInteractiveSession = { pid: 103, sessionId, cwd: project, status: "idle", entrypoint: "cli", kind: "interactive", socket: "socket", procStart: "start-3", version: "2.1.319" };
  let rows: unknown[] = [];
  const deliveries: string[] = [];
  let firstRequestId = "";
  let started!: () => void;
  const firstStarted = new Promise<void>(resolve => { started = resolve; });
  const port: ClaudeProcessPort = {
    async listActive() { return [active]; }, async select() { return active; }, async assertCurrent() { return active; },
    async deliver(_target, requestId, text) {
      deliveries.push(text);
      rows.push({ type: "user", uuid: "u-" + requestId, message: { content: "<!-- cc-tunnel-request:" + requestId + " -->\n" + text } });
      if (text === "第一条") { firstRequestId = requestId; started(); }
      else rows.push({ type: "assistant", uuid: "a-" + requestId, message: { content: "第三条回复", stop_reason: "end_turn" } });
    },
  };
  const sdk = { async listSessions() { return []; }, async getSessionMessages() { return rows; } };
  const plugin = new CcTunnelPlugin(async () => sdk, () => port);
  const task = (text: string, signal?: AbortSignal) => plugin.handle({ task: "\u001ecc-tunnel-peer:devproj.agentid.cn\n" + text, signal });
  try {
    await plugin.activate({ dataDir: root, config: { projects: [project], allowedPeers: ["devproj.agentid.cn"], pollIntervalMs: 50 }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const first = task("第一条");
    await firstStarted;
    const cancel = new AbortController();
    const second = task("第二条", cancel.signal);
    await new Promise(resolve => setImmediate(resolve));
    cancel.abort(new Error("取消第二条"));
    await assert.rejects(second, /取消第二条/);
    const third = task("第三条");
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(deliveries, ["第一条"]);
    rows.push({ type: "assistant", uuid: "a-" + firstRequestId, message: { content: "第一条回复", stop_reason: "end_turn" } });
    assert.equal((await first).text, "第一条回复");
    assert.equal((await third).text, "第三条回复");
    assert.deepEqual(deliveries, ["第一条", "第三条"]);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("插件配置与后台 SDK 配置根不一致时失败关闭", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-config-"));
  const project = join(root, "project");
  await mkdir(project);
  try {
    await assert.rejects(ClaudeSessionReader.create({ projects: [project], claudeConfigDir: join(root, "other") }, async () => { throw new Error("不可调用"); }), /CLAUDE_CONFIG_DIR/);
    await assert.rejects(ClaudeSessionReader.create({ projects: [root, root] }, async () => { throw new Error("不可调用"); }), /重复/);
    await assert.rejects(ClaudeSessionReader.create({ projects: ["relative/path"] }, async () => { throw new Error("不可调用"); }), /白名单/);
    await assert.rejects(ClaudeSessionReader.create({ projects: [project] }, async () => { throw new Error("SDK 加载失败"); }), /SDK 加载失败/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

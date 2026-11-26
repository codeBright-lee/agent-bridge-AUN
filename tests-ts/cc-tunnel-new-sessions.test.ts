import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { claudeTerminalCommand, resolveLinuxClaudeCommand, ClaudeNewSessionStore, parseClaudeTopicRoute, type ClaudeTerminalLauncher } from "../src-ts/plugins/cc-tunnel/new-sessions";
import type { ClaudeInteractiveSession, ClaudeProcessPort } from "../src-ts/plugins/cc-tunnel/running-sessions";
import { CcTunnelPlugin } from "../src-ts/plugins/cc-tunnel";

const rootTemp = process.env.TMPDIR || tmpdir();
const sessionId = "11111111-1111-4111-8111-111111111111";
const topicSessionId = "22222222-2222-4222-8222-222222222222";
const scope = "claude-projects:0123456789abcdef0123456789abcdef";
const project = "/allowed/project";
const peer = "devproj.agentid.cn";
const self = "tunnel.agentid.cn";
const association = "association-1";
const threadId = "thread-1795000000000-abcd-1234";
const route = Buffer.from(JSON.stringify([self, peer, threadId, association, topicSessionId])).toString("base64url");
const sourceText = `\u001ecc-tunnel-route:${route}\n第一条消息`;

function active(id = sessionId): ClaudeInteractiveSession {
  return { pid: id === sessionId ? 100 : 200, sessionId: id, cwd: project, status: "idle", entrypoint: "cli", kind: "interactive", socket: `socket-${id}`, procStart: `start-${id}`, version: "2.1.319" };
}

function processPort(sessions: Map<string, ClaudeInteractiveSession>): ClaudeProcessPort {
  return {
    async listActive() { return [...sessions.values()]; },
    async select(id) {
      const candidates = [...sessions.values()].filter(item => id === undefined || item.sessionId === id);
      if (candidates.length !== 1) throw new Error("目标会话不唯一或不存在");
      return candidates[0];
    },
    async assertCurrent(expected) {
      const current = sessions.get(expected.sessionId);
      if (!current || current.pid !== expected.pid || current.procStart !== expected.procStart || current.socket !== expected.socket) throw new Error("进程实例已变化");
      return current;
    },
    async deliver() {},
  };
}

test("Windows 与 Linux 启动参数保持可见交互模式并校验配置", () => {
  const win = claudeTerminalCommand({ project: "C:\\work space", sessionId }, "win32");
  assert.equal(win.command, "wt.exe");
  assert.deepEqual(win.args, ["new-tab", "--title", `Claude 通道 ${sessionId.slice(0, 8)}`, "--startingDirectory", "C:\\work space", "cmd.exe", "/d", "/k", "claude.cmd", "--session-id", sessionId]);
  assert.ok(!win.args.includes("--dangerously-skip-permissions"));
  const linux = claudeTerminalCommand({ project, sessionId }, "linux");
  assert.equal(linux.command, "x-terminal-emulator");
  assert.deepEqual(linux.args, ["-e", "claude", "--session-id", sessionId], "默认终端可能是 Zutty；不支持的 -T 会使 Claude 命令被忽略");
  assert.throws(() => claudeTerminalCommand({ project: "relative-project", sessionId }, "linux"), /无效/);
  assert.throws(() => claudeTerminalCommand({ project, sessionId }, "darwin"), /不支持/);
});

test("Linux 全局 Claude 占位入口使用同包官方 CLI wrapper", async () => {
  const dir = await mkdtemp(join(rootTemp, "cc-tunnel-cli-wrapper-"));
  try {
    const packageDir = join(dir, "lib", "node_modules", "@anthropic-ai", "claude-code");
    const binDir = join(dir, "bin");
    const plainDir = join(dir, "plain-bin");
    await mkdir(join(packageDir, "bin"), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(plainDir, { recursive: true });
    await writeFile(join(packageDir, "bin", "claude.exe"), "占位入口");
    await writeFile(join(packageDir, "cli-wrapper.cjs"), "module.exports = true;");
    await symlink(join(packageDir, "bin", "claude.exe"), join(binDir, "claude"));
    await writeFile(join(plainDir, "claude"), "native executable");
    assert.deepEqual(resolveLinuxClaudeCommand(`${binDir}${delimiter}/usr/bin`), {
      command: process.execPath,
      args: [join(packageDir, "cli-wrapper.cjs")],
    });
    assert.deepEqual(resolveLinuxClaudeCommand(plainDir), { command: "claude", args: [] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("AUN 话题路由绑定当前 peer、scope 与稳定话题执行代次", () => {
  const parsed = parseClaudeTopicRoute(sourceText, peer, scope)!;
  assert.match(parsed.sourceKey, /^[a-f0-9]{64}$/);
  assert.equal(parsed.threadId, threadId);
  assert.equal(parsed.text, "第一条消息");
  assert.notEqual(parseClaudeTopicRoute(sourceText, peer, scope + "other")!.sourceKey, parsed.sourceKey);
  assert.throws(() => parseClaudeTopicRoute(sourceText, "other.agentid.cn", scope), /不匹配/);
  assert.equal(parseClaudeTopicRoute("普通正文", peer, scope), undefined);
  const forged = Buffer.from(JSON.stringify([self, peer, threadId, association, "invalid"])).toString("base64url");
  assert.throws(() => parseClaudeTopicRoute(`\u001ecc-tunnel-route:${forged}\n正文`, peer, scope), /不匹配/);
});

test("新话题首次启动可见终端，重载后使用同一进程且不会再次开窗", async () => {
  const dir = await mkdtemp(join(rootTemp, "cc-tunnel-new-session-"));
  try {
    const sessions = new Map<string, ClaudeInteractiveSession>([[sessionId, active()]]);
    const port = processPort(sessions);
    let launches = 0;
    const launcher: ClaudeTerminalLauncher = async request => {
      launches++;
      assert.equal(request.project, project);
      sessions.set(request.sessionId, active(request.sessionId));
    };
    const first = await ClaudeNewSessionStore.open(dir, port, launcher, project, 1000, 10);
    const created = await first.selectOrCreate(parseClaudeTopicRoute(sourceText, peer, scope)!.sourceKey, new AbortController().signal);
    assert.notEqual(created.sessionId, sessionId);
    assert.equal(launches, 1);
    await first.close();
    const saved = JSON.parse(await readFile(join(dir, "new-topic-sessions.json"), "utf8"));
    assert.equal(saved.entries[0].sessionId, created.sessionId);
    assert.equal(saved.entries[0].session.pid, 200);

    const afterReload = await ClaudeNewSessionStore.open(dir, port, async () => { launches++; }, project, 1000, 10);
    const reused = await afterReload.selectOrCreate(parseClaudeTopicRoute(sourceText, peer, scope)!.sourceKey, new AbortController().signal);
    assert.equal(reused.sessionId, created.sessionId);
    assert.equal(launches, 1);
    await afterReload.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("多项目必须显式选白名单项目；开窗不确定时同话题不得重复开窗", async () => {
  const dir = await mkdtemp(join(rootTemp, "cc-tunnel-new-session-timeout-"));
  try {
    const sessions = new Map<string, ClaudeInteractiveSession>();
    let launches = 0;
    const port = processPort(sessions);
    const noProject = await ClaudeNewSessionStore.open(dir, port, async () => { launches++; }, undefined, 1000, 10);
    const source = parseClaudeTopicRoute(sourceText, peer, scope)!.sourceKey;
    await assert.rejects(noProject.selectOrCreate(source, new AbortController().signal), /多个项目白名单/);
    assert.equal(launches, 0);
    await noProject.close();

    let launched!: () => void;
    const launchObserved = new Promise<void>(resolve => { launched = resolve; });
    const launcher: ClaudeTerminalLauncher = async () => { launches++; launched(); };
    const store = await ClaudeNewSessionStore.open(dir, port, launcher, project, 1000, 10);
    const started = new AbortController();
    const first = store.selectOrCreate(source, started.signal);
    await launchObserved;
    started.abort(new Error("请求取消"));
    await assert.rejects(first, /请求取消/);
    await assert.rejects(store.selectOrCreate(source, new AbortController().signal), /尚未就绪/);
    assert.equal(launches, 1);
    const file = JSON.parse(await readFile(join(dir, "new-topic-sessions.json"), "utf8"));
    const assignedId = file.entries[0].sessionId;
    sessions.set(assignedId, active(assignedId));
    const retry = await store.selectOrCreate(source, new AbortController().signal);
    assert.equal(retry.sessionId, assignedId);
    assert.equal(launches, 1);
    await store.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ACP 新话题首轮和失败重试绑定同一新终端，切换甲乙甲及插件重载保持隔离", async () => {
  const dir = await mkdtemp(join(rootTemp, "cc-tunnel-topic-integration-"));
  const testProject = join(dir, "project"), configRoot = join(dir, "claude");
  await mkdir(testProject); await mkdir(configRoot);
  const priorRoot = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configRoot;
  let plugin: CcTunnelPlugin | undefined;
  try {
    const sessions = new Map<string, ClaudeInteractiveSession>([[sessionId, { ...active(), cwd: testProject }]]);
    const port = processPort(sessions);
    const rows = new Map<string, unknown[]>();
    const sent: Array<{ sessionId: string; text: string }> = [];
    let launches = 0, failFirst = true;
    port.deliver = async (target, requestId, text) => {
      sent.push({ sessionId: target.sessionId, text });
      if (failFirst) { failFirst = false; throw new Error("本轮投递前连接失败"); }
      rows.set(target.sessionId, [
        { type: "user", uuid: `user-${requestId}`, message: { content: `<!-- cc-tunnel-request:${requestId} -->\n${text}` } },
        { type: "assistant", uuid: `reply-${requestId}`, message: { content: `原终端回答：${text}`, stop_reason: "end_turn" } },
      ]);
    };
    const launcher: ClaudeTerminalLauncher = async request => {
      launches++;
      sessions.set(request.sessionId, { ...active(request.sessionId), cwd: testProject });
    };
    const sdk = { async listSessions() { return []; }, async getSessionMessages(id: string) { return rows.get(id) ?? []; } };
    const context = { dataDir: dir, config: { projects: [testProject], allowedPeers: [peer], pollIntervalMs: 50 },
      logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" as const };
    const task = (id: string, epoch: string, text: string) => `\u001ecc-tunnel-peer:${peer}\n\u001ecc-tunnel-route:${Buffer.from(JSON.stringify([self, peer, id, association, epoch])).toString("base64url")}\n${text}`;
    plugin = new CcTunnelPlugin(async () => sdk, () => port, launcher);
    await plugin.activate(context);
    await assert.rejects(plugin.handle({ newSession: true, sessionId: "33333333-3333-4333-8333-333333333333", task: task(threadId, topicSessionId, "甲首条") }), /本轮投递前连接失败/);
    const createdId = sent[0].sessionId;
    assert.notEqual(createdId, sessionId);
    const first = await plugin.handle({ newSession: true, sessionId: "44444444-4444-4444-8444-444444444444", task: task(threadId, topicSessionId, "甲首条重试") });
    assert.equal(first.sessionId, createdId);
    assert.equal(launches, 1);
    const secondThread = "thread-1795000000001-abcd-1234", secondEpoch = "55555555-5555-4555-8555-555555555555";
    const second = await plugin.handle({ newSession: true, task: task(secondThread, secondEpoch, "乙首条") });
    assert.notEqual(second.sessionId, first.sessionId);
    assert.equal(launches, 2);
    assert.equal((await plugin.handle({ sessionId: first.sessionId, task: task(threadId, topicSessionId, "甲续聊") })).sessionId, first.sessionId);
    await assert.rejects(plugin.handle({ sessionId: second.sessionId, task: task(threadId, topicSessionId, "不能串线") }), /不匹配/);
    await plugin.deactivate("reload");
    plugin = new CcTunnelPlugin(async () => sdk, () => port, launcher);
    await plugin.activate(context);
    assert.equal((await plugin.handle({ newSession: true, task: task(threadId, topicSessionId, "甲重载后重试") })).sessionId, first.sessionId);
    assert.equal(launches, 2);
    const recent = plugin.abilities.find(ability => ability.definition.path === "agent/task/recent")!;
    const page = await recent.handler({}, { providerAid: self, callerAid: peer, path: "agent/task/recent", signal: new AbortController().signal }) as { sessions: Array<{ id: string }>; complete: boolean };
    assert.deepEqual(new Set(page.sessions.map(session => session.id)), new Set([sessionId, first.sessionId, second.sessionId]));
    assert.equal(page.complete, true);
  } finally {
    await plugin?.deactivate("stop");
    if (priorRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("主话题仍连接既有唯一终端，多项目配置不阻止既有原生话题续聊", async () => {
  const dir = await mkdtemp(join(rootTemp, "cc-tunnel-main-route-"));
  const testProject = join(dir, "project"), secondProject = join(dir, "second"), configRoot = join(dir, "claude");
  await mkdir(testProject); await mkdir(secondProject); await mkdir(configRoot);
  const priorRoot = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configRoot;
  let plugin: CcTunnelPlugin | undefined;
  try {
    const sessions = new Map<string, ClaudeInteractiveSession>([[sessionId, { ...active(), cwd: testProject }]]);
    const port = processPort(sessions);
    let launches = 0;
    let rows: unknown[] = [];
    port.deliver = async (_target, requestId) => {
      rows = [
        { type: "user", uuid: `user-${requestId}`, message: { content: `<!-- cc-tunnel-request:${requestId} -->` } },
        { type: "assistant", uuid: `reply-${requestId}`, message: { content: "原终端保持", stop_reason: "end_turn" } },
      ];
    };
    plugin = new CcTunnelPlugin(async () => ({ async listSessions() { return []; }, async getSessionMessages() { return rows; } }), () => port, async () => { launches++; });
    await plugin.activate({ dataDir: dir, config: { projects: [testProject, secondProject], allowedPeers: [peer], pollIntervalMs: 50 },
      logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const mainRoute = Buffer.from(JSON.stringify([self, peer, "", association, topicSessionId])).toString("base64url");
    assert.equal((await plugin.handle({ newSession: true, task: `\u001ecc-tunnel-peer:${peer}\n\u001ecc-tunnel-route:${mainRoute}\n主话题` })).sessionId, sessionId);
    assert.equal(launches, 0);
    await assert.rejects(plugin.handle({ newSession: true, task: `\u001ecc-tunnel-peer:${peer}\n${sourceText}` }), /多个项目白名单/);
    assert.equal(launches, 0);
  } finally {
    await plugin?.deactivate("stop");
    if (priorRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test("无 SDK 目录记录的活动空终端可读取空历史并从空游标追踪首轮", async () => {
  const dir = await mkdtemp(join(rootTemp, "cc-tunnel-empty-history-"));
  const testProject = join(dir, "project"), configRoot = join(dir, "claude");
  await mkdir(testProject); await mkdir(configRoot);
  const priorRoot = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configRoot;
  let plugin: CcTunnelPlugin | undefined;
  try {
    const sessions = new Map<string, ClaudeInteractiveSession>([[sessionId, { ...active(), cwd: testProject }]]);
    const port = processPort(sessions);
    let rows: unknown[] = [];
    let historyReads = 0;
    const sdk = { async listSessions() { return []; }, async getSessionMessages(id: string, options: { dir: string }) {
      historyReads++;
      assert.equal(id, sessionId); assert.equal(options.dir, testProject);
      return rows;
    } };
    plugin = new CcTunnelPlugin(async () => sdk, () => port, async () => { throw new Error("读取不得启动终端"); });
    await plugin.activate({ dataDir: dir, config: { projects: [testProject], allowedPeers: [peer] },
      logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    const invoke = async (path: string, params: Record<string, unknown>) => plugin!.abilities.find(item => item.definition.path === path)!.handler(params,
      { providerAid: self, callerAid: peer, path, signal: new AbortController().signal }) as Promise<Record<string, any>>;
    const recent = await invoke("agent/task/recent", {});
    assert.equal(recent.sessions[0].id, sessionId);
    const read = await invoke("agent/task/read", { sessionId });
    assert.deepEqual(read.turns, []); assert.equal(read.complete, true); assert.deepEqual(read.missingReasons, []);
    const empty = await invoke("agent/session/changes", { sessionId });
    assert.deepEqual(empty.changes, []); assert.equal(empty.complete, true); assert.equal(empty.resetRequired, false);
    rows = [{ type: "user", uuid: "first-input", message: { content: "电脑首条输入" } }];
    const changes = await invoke("agent/session/changes", { sessionId, cursor: empty.cursor });
    assert.deepEqual(changes.changes.map((item: any) => item.text), ["电脑首条输入"]);
    assert.equal(changes.resetRequired, false);
    sessions.clear();
    const readsBeforeOffline = historyReads;
    await assert.rejects(invoke("agent/task/read", { sessionId }), /不存在于当前项目白名单/);
    assert.equal(historyReads, readsBeforeOffline, "未确认的活动会话不得借空目录读取任意 ID");
  } finally {
    await plugin?.deactivate("stop");
    if (priorRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRequest } from "../src-ts/agent";
import { CcTunnelPlugin } from "../src-ts/plugins/cc-tunnel";
import { ClaudeSessionReader } from "../src-ts/plugins/cc-tunnel/session-reader";
import { projectClaudeTranscript } from "../src-ts/plugins/cc-tunnel/transcript";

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

test("Claude 会话插件只声明 recent/read/changes，聊天入口不执行任务", async () => {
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
    await plugin.activate({ dataDir: root, config: { projects: [project] }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
    assert.equal(loaded, 1);
    assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), ["agent/task/recent", "agent/task/read", "agent/session/changes"]);
    assert.equal((await plugin.handle({ task: "请修改代码", sessionId: "session" } as AgentRequest)).text.includes("只读模式"), true);
    assert.deepEqual(await plugin.health(), { status: "ready", message: "Claude 会话只读能力可用", details: { scope: plugin.sessionHistory.scope, writable: false } });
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

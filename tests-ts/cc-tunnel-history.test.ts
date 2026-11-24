import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginAbilityInvocation } from "../src-ts/plugin";
import { CcTunnelPlugin } from "../src-ts/plugins/cc-tunnel";
import type { ClaudeInteractiveSession, ClaudeProcessPort } from "../src-ts/plugins/cc-tunnel/running-sessions";

const id = (index: number) => `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
const callerAid = "devproj.agentid.cn";
type Active = ClaudeInteractiveSession & { updatedAt?: string };
type History = { sessionId: string; summary: string; lastModified: number; cwd?: string };
type Page = { sessions: Array<{ id: string; title: string; cwd?: string; updatedAt?: string }>; nextCursor?: string; complete: boolean; missingReasons: string[] };
type ReadPage = { session: { id: string; cwd?: string }; turns: Array<{ text: string }>; nextCursor?: string; complete: boolean };

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cc-tunnel-history-"));
  const project = join(root, "project"), secondProject = join(root, "second-project"), configDir = join(root, "claude");
  await mkdir(project); await mkdir(secondProject); await mkdir(configDir);
  const state = {
    history: [] as History[], active: [] as Active[], rows: [] as unknown[], verified: [] as string[],
  };
  const sdk = {
    async listSessions(options: { dir: string; limit?: number }) {
      return state.history.filter(item => (item.cwd ?? project) === options.dir).slice(0, options.limit ?? state.history.length);
    },
    async getSessionMessages() { return state.rows; },
  };
  const port: ClaudeProcessPort = {
    async listActive() { return state.active; },
    async select(sessionId) {
      const session = state.active.find(item => item.sessionId === sessionId);
      if (!session) throw new Error("会话不存在");
      return session;
    },
    async assertCurrent(session) { state.verified.push(session.sessionId); return session; },
    async deliver() { throw new Error("只读能力不应发送输入"); },
  };
  const plugin = new CcTunnelPlugin(async () => sdk, () => port);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  t.after(async () => {
    await plugin.deactivate("stop");
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await plugin.activate({ dataDir: root, config: { projects: [project, secondProject], allowedPeers: [callerAid] }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const ability = (path: string) => plugin.abilities.find(item => item.definition.path === path)!;
  const invoke = (path: string, args: unknown, peer = callerAid) => ability(path).handler(args, { providerAid: "tunnel.agentid.cn", callerAid: peer, path, signal: new AbortController().signal } as PluginAbilityInvocation);
  const active = (index: number, updatedAt?: string): Active => ({ pid: index + 100, sessionId: id(index), cwd: project, status: "idle", entrypoint: "cli", kind: "interactive", socket: `socket-${index}`, procStart: `start-${index}`, version: "2.1.319", ...(updatedAt ? { updatedAt } : {}) });
  return { plugin, project, secondProject, state, ability, invoke, active };
}

test("Claude 最近目录合并全部历史与已核验活动会话并按可信时间稳定分页", async t => {
  const { project, state, invoke, active, ability } = await fixture(t);
  state.history = Array.from({ length: 61 }, (_, index) => ({ sessionId: id(index + 1), summary: `历史${index + 1}`, lastModified: (index + 1) * 1000, cwd: project }));
  state.active = [active(1, new Date(65_000).toISOString()), active(61, new Date(10_000).toISOString()), active(70, new Date(30_000).toISOString()), active(81), active(80)];
  const all: Page["sessions"] = [];
  let cursor: string | undefined;
  do {
    const page = await invoke("agent/task/recent", { limit: 17, ...(cursor ? { cursor } : {}) }) as Page;
    assert.ok(page.sessions.length <= 17);
    all.push(...page.sessions);
    cursor = page.nextCursor;
    assert.deepEqual(page.missingReasons, []);
    assert.equal(page.complete, !cursor);
  } while (cursor);
  const expected = [...state.history.map(item => ({ id: item.sessionId, time: item.sessionId === id(1) ? 65_000 : item.lastModified })), { id: id(70), time: 30_000 }, { id: id(80), time: -Infinity }, { id: id(81), time: -Infinity }]
    .sort((left, right) => right.time - left.time || left.id.localeCompare(right.id));
  assert.deepEqual(all.map(item => item.id), expected.map(item => item.id));
  assert.equal(new Set(all.map(item => item.id)).size, 64);
  assert.ok(all.every(item => item.cwd === project));
  assert.equal(all.at(-1)!.updatedAt, undefined);
  assert.ok(state.active.every(item => state.verified.includes(item.sessionId)));
  assert.equal((ability("agent/task/recent").definition.params_schema as any).properties.cursor.type, "string");
  assert.equal((ability("agent/task/recent").definition.result_schema as any).properties.sessions.items.properties.cwd.type, "string");
  await assert.rejects(invoke("agent/task/recent", { limit: 51 }), /分页数量/);
});

test("Claude 最近目录游标绑定完整合并快照和项目范围", async t => {
  const { state, project, invoke, active } = await fixture(t);
  state.history = [1, 2, 3].map(index => ({ sessionId: id(index), summary: `历史${index}`, lastModified: index * 1000, cwd: project }));
  const first = await invoke("agent/task/recent", { limit: 1 }) as Page;
  assert.ok(first.nextCursor);
  state.active = [active(9)];
  await assert.rejects(invoke("agent/task/recent", { limit: 1, cursor: first.nextCursor }), /游标失效/);
  state.active = [];
  const forged = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"));
  forged.scope = "其他项目范围";
  await assert.rejects(invoke("agent/task/recent", { limit: 1, cursor: Buffer.from(JSON.stringify(forged)).toString("base64url") }), /游标无效|范围/);
  state.history[2].lastModified++;
  await assert.rejects(invoke("agent/task/recent", { limit: 1, cursor: first.nextCursor }), /游标失效/);
  await assert.rejects(invoke("agent/task/recent", { limit: 1 }, "other.agentid.cn"), /allowedPeers/);
});

test("Claude 最近目录排除进程身份歧义并且无效时间不会冒充最新活动", async t => {
  const { state, project, invoke, active } = await fixture(t);
  state.history = [{ sessionId: id(1), summary: "有时间", lastModified: 1000, cwd: project }, { sessionId: id(2), summary: "无时间", lastModified: NaN, cwd: project }];
  state.active = [active(4), { ...active(4), pid: 999 }, active(3, "无效时间")];
  const page = await invoke("agent/task/recent", { limit: 10 }) as Page;
  assert.deepEqual(page.sessions.map(item => item.id), [id(1), id(2), id(3)]);
  assert.equal(page.sessions[1].updatedAt, undefined);
  assert.equal(page.sessions[2].updatedAt, undefined);
  assert.match(page.missingReasons.join(" "), /多个活动进程/);
  assert.match(page.missingReasons.join(" "), /缺少可信更新时间/);
  assert.equal(page.complete, false);
});

test("Claude 话题历史默认读取最新消息并向更早分页且保留旧正向接口", async t => {
  const { plugin, state, project, invoke, ability } = await fixture(t);
  state.history = [{ sessionId: id(1), summary: "长会话", lastModified: 1000, cwd: project }];
  state.rows = Array.from({ length: 7 }, (_, index) => ({ type: index % 2 ? "assistant" : "user", uuid: `m${index + 1}`, message: { content: `正文${index + 1}` } }));
  const first = await invoke("agent/task/read", { sessionId: id(1), limit: 3 }) as ReadPage;
  assert.deepEqual(first.turns.map(turn => turn.text), ["正文5", "正文6", "正文7"]);
  assert.equal(first.session.cwd, project);
  assert.ok(first.nextCursor);
  const second = await invoke("agent/task/read", { sessionId: id(1), limit: 3, cursor: first.nextCursor }) as ReadPage;
  assert.deepEqual(second.turns.map(turn => turn.text), ["正文2", "正文3", "正文4"]);
  const last = await invoke("agent/task/read", { sessionId: id(1), limit: 3, cursor: second.nextCursor }) as ReadPage;
  assert.deepEqual(last.turns.map(turn => turn.text), ["正文1"]);
  assert.equal(last.nextCursor, undefined);
  const forward = await plugin.sessionHistory.readSession({ sessionId: id(1), limit: 3 });
  assert.ok(forward.supported);
  if (!forward.supported) return;
  assert.deepEqual(forward.turns.map(turn => turn.text), ["正文1", "正文2", "正文3"]);
  await assert.rejects(invoke("agent/task/read", { sessionId: id(1), limit: 3, cursor: forward.nextCursor }), /游标无效|范围/);
  await assert.rejects(plugin.sessionHistory.readSession({ sessionId: id(1), limit: 3, cursor: first.nextCursor }), /游标无效|范围/);
  await assert.rejects(invoke("agent/task/read", { sessionId: id(2), limit: 3, cursor: first.nextCursor }), /游标无效|范围/);
  state.rows.push({ type: "assistant", uuid: "m8", message: { content: "追加消息" } });
  await assert.rejects(invoke("agent/task/read", { sessionId: id(1), limit: 3, cursor: first.nextCursor }), /游标失效/);
  assert.equal((ability("agent/task/read").definition.result_schema as any).properties.session.properties.cwd.type, "string");
});

test("Claude 活动空会话可只读且读取前后核验进程身份", async t => {
  const { state, project, invoke, active } = await fixture(t);
  state.active = [active(1)];
  const result = await invoke("agent/task/read", { sessionId: id(1), limit: 3 }) as ReadPage;
  assert.deepEqual(result.turns, []);
  assert.equal(result.session.cwd, project);
  assert.equal(result.complete, true);
  assert.deepEqual(state.verified, [id(1), id(1)]);
  state.active.push({ ...active(1), pid: 999 });
  await assert.rejects(invoke("agent/task/read", { sessionId: id(1) }), /多个活动进程/);
});

test("Claude 历史项目重复或与活动进程目录不一致时拒绝猜测读取目标", async t => {
  const { plugin, state, project, secondProject, invoke, active } = await fixture(t);
  state.history = [{ sessionId: id(1), summary: "项目一", lastModified: 1000, cwd: project }];
  state.active = [{ ...active(1), cwd: secondProject }];
  const activePage = await invoke("agent/task/recent", { limit: 10 }) as Page;
  assert.deepEqual(activePage.sessions, []);
  assert.equal(activePage.complete, false);
  assert.match(activePage.missingReasons.join(" "), /活动会话项目与历史项目不一致/);
  await assert.rejects(invoke("agent/task/read", { sessionId: id(1) }), /项目.*不一致/);
  state.active = [];
  state.history.push({ sessionId: id(1), summary: "项目二", lastModified: 1000, cwd: secondProject });
  const duplicatePage = await invoke("agent/task/recent", { limit: 10 }) as Page;
  assert.deepEqual(duplicatePage.sessions, []);
  assert.match(duplicatePage.missingReasons.join(" "), /多个白名单项目/);
  await assert.rejects(invoke("agent/task/read", { sessionId: id(1) }), /多个白名单项目/);
  await assert.rejects(plugin.sessionHistory.readSession({ sessionId: id(1), limit: 10 }), /多个白名单项目/);
});

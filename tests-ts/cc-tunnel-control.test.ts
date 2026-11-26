import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CcTunnelPlugin } from "../src-ts/plugins/cc-tunnel";
import type { ClaudeInteractiveSession, ClaudeProcessPort } from "../src-ts/plugins/cc-tunnel/running-sessions";

const sessionId = "11111111-1111-4111-8111-111111111111", peer = "owner.agentid.cn";
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cc-control-")), project = join(root, "project"), config = join(root, "claude");
  await mkdir(project); await mkdir(config);
  const state = { active: true, status: "idle", delivered: 0, closed: [] as boolean[], reads: 0 };
  const active = (): ClaudeInteractiveSession => ({ pid: 1234, sessionId, cwd: project, status: state.status, kind: "interactive", entrypoint: "cli", socket: "socket", procStart: "start", version: "2.1.319" });
  const port: ClaudeProcessPort & { close: (expected: ClaudeInteractiveSession, force: boolean, signal?: AbortSignal) => Promise<void> } = {
    async listActive() { return state.active ? [active()] : []; },
    async select() { if (!state.active) throw new Error("已离线"); return active(); },
    async assertCurrent() { return this.select(); },
    async deliver() { state.delivered++; },
    async close(expected, force, signal) { signal?.throwIfAborted(); assert.equal(expected.sessionId, sessionId); state.closed.push(force); state.active = false; },
  };
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  const plugin = new CcTunnelPlugin(async () => ({ async listSessions() { return []; }, async getSessionMessages() { state.reads++; return []; } }), () => port);
  await plugin.activate({ dataDir: root, config: { projects: [project], allowedPeers: [peer], pollIntervalMs: 50 }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  t.after(async () => { await plugin.deactivate("stop"); if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; await rm(root, { recursive: true, force: true }); });
  const invoke = async (action: string, params: unknown = { sessionId }, callerAid = peer) => {
    const ability = plugin.abilities.find(item => item.definition.path === `agent/session/${action}`);
    assert.ok(ability, `缺少 ${action} 能力`);
    return await ability.handler(params, { path: ability.definition.path, providerAid: "claude.agentid.cn", callerAid, signal: new AbortController().signal }) as { sessionId: string; text: string };
  };
  return { plugin, state, invoke, project };
}

test("Claude 状态直接读取精确活动进程、目录和空闲状态，不依赖历史", async t => {
  const { state, invoke, project } = await fixture(t);
  const result = await invoke("status");
  assert.equal(result.sessionId, sessionId);
  assert.match(result.text, /1234/); assert.match(result.text, /空闲/); assert.ok(result.text.includes(project));
  assert.equal(state.reads, 0); assert.equal(state.delivered, 0);
  state.active = false;
  assert.match((await invoke("status")).text, /未检测到|离线/);
  await assert.rejects(invoke("status", { sessionId }, "other.agentid.cn"), /allowedPeers/);
});

test("Claude 退出空闲进程保留历史，忙碌或未知状态必须明确 force", async t => {
  const { state, invoke } = await fixture(t);
  state.status = "running";
  await assert.rejects(invoke("exit"), /force/);
  state.status = "unknown";
  await assert.rejects(invoke("exit"), /force/);
  assert.deepEqual(state.closed, []);
  state.status = "idle";
  assert.match((await invoke("exit")).text, /历史.*保留|保留.*历史/);
  assert.deepEqual(state.closed, [false]);
  assert.equal(state.delivered, 0); assert.equal(state.reads, 0);
});

test("Claude 原生命令不经过 Peer socket 冒充模型任务，也不新建终端", async t => {
  const { plugin, state } = await fixture(t);
  for (const command of ["/goal 测试目标", "/compact", "/cd /tmp", "/status", "/my-plugin:review", "/mcp__server__prompt", "/command2"]) {
    await assert.rejects(plugin.handle({ task: `\u001ecc-tunnel-peer:${peer}\n${command}`, newSession: true, timeoutMs: 50 }), /命令|原生|话题/);
  }
  assert.equal(state.delivered, 0); assert.equal(state.reads, 0);
});

test("Claude force 退出取消当前未完成的通道等待，不重投消息", async t => {
  const { plugin, state, invoke } = await fixture(t);
  const pending = plugin.handle({ task: `\u001ecc-tunnel-peer:${peer}\n请等待本轮结果`, sessionId });
  const result = assert.rejects(pending, /退出|进程|离线/);
  while (!state.delivered) await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(invoke("exit"), /force/);
  await invoke("exit", { sessionId, force: true });
  await result;
  assert.deepEqual(state.closed, [true]); assert.equal(state.delivered, 1);
});

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginAbilityInvocation } from "../src-ts/plugin";
import { HermesPlugin } from "../src-ts/plugins/hermes";
import { HermesGatewayClient, type HermesTransport } from "../src-ts/plugins/hermes/client";

const activation = { config: {}, logger: { info() {}, warn() {}, error() {} } };

async function fixture() {
  let created = 0;
  const sessions = new Set(["old"]);
  const calls: string[] = [];
  const transport = {
    async connect() {}, close() {},
    async createSession() { const id = `new-${++created}`; sessions.add(id); calls.push(`create:${id}`); return id; },
    async resumeSession(id: string) { calls.push(`resume:${id}`); },
    async complete(_task: string, sessionId: string) { calls.push(`complete:${sessionId}`); return { text: "回复", sessionId }; },
    async selectSession(sessionId: string) { if (!sessions.has(sessionId)) throw new Error("精确目标已消失"); calls.push(`select:${sessionId}`); return { sessionId, title: "任务" }; },
    async completeSelected(_task: string, sessionId: string) { if (!sessions.has(sessionId)) throw new Error("精确目标已消失"); calls.push(`selected:${sessionId}`); return { text: "续聊", sessionId }; },
    async listSessions(limit: number) { calls.push(`list:${limit}`); return { supported: true as const, sessions: [{ id: "old", title: "原生任务" }], complete: false, missingReasons: ["原生目录没有总数"], readAt: "现在" }; },
    async readSession(query: { sessionId: string; limit: number }) { calls.push(`read:${query.sessionId}:${query.limit}`); return { supported: true as const, session: { id: query.sessionId, title: "原生任务" }, turns: [{ role: "assistant" as const, text: "正文" }], complete: true, missingReasons: [], readAt: "现在" }; },
  } satisfies HermesTransport & Record<string, unknown>;
  const plugin = new HermesPlugin({ transport });
  await plugin.activate(activation);
  const call = (action: string, value: unknown = {}, callerAid: string | null = "peer", providerAid = "provider", signal = new AbortController().signal) => {
    const ability = plugin.abilities.find(item => item.definition.path === `agent/task/${action}`);
    assert.ok(ability, `缺少 Hermes ${action} 能力`);
    return ability.handler(value, { callerAid: callerAid ?? undefined, providerAid, signal, path: ability.definition.path } as PluginAbilityInvocation) as Promise<any>;
  };
  return { plugin, call, calls, sessions, transport };
}

test("Hermes 任务能力直接查询原生目录和正文，不恢复会话或提交提示", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.plugin.abilities.map(item => item.definition.path).sort(), ["agent/status/readiness", ...["new", "read", "recent", "run", "switch"].map(action => `agent/task/${action}`), "agent/chat/run"].sort());
    assert.equal((await f.call("recent", { limit: 1 })).sessions[0].id, "old");
    assert.equal((await f.call("read", { sessionId: "old", limit: 2 })).turns[0].text, "正文");
    assert.deepEqual(f.calls, ["list:1", "read:old:2"]);
    await assert.rejects(f.call("new", {}, null), /调用者/);
    await assert.rejects(f.call("recent", { limit: 51 }), /分页/);
  } finally { await f.plugin.deactivate("stop"); }
});

test("Hermes 任务选择隔离 Provider 和认证 Peer，目标消失时拒绝续聊", async () => {
  const f = await fixture();
  try {
    await f.call("switch", { sessionId: "old" });
    assert.equal((await f.call("run", { task: "继续" })).sessionId, "old");
    assert.equal((await f.call("run", { task: "另一个 Peer" }, "other")).sessionId, "new-1");
    assert.equal((await f.call("run", { task: "另一个 Provider" }, "peer", "other")).sessionId, "new-2");
    const next = await f.call("new");
    assert.equal((await f.call("run", { task: "新建续聊" })).sessionId, next.sessionId);
    f.sessions.delete(next.sessionId);
    await assert.rejects(f.call("run", { task: "不准回退" }), /消失/);
    assert.deepEqual(f.calls.filter(item => /complete|selected/.test(item)), ["selected:old", "complete:new-1", "complete:new-2", "selected:new-3"]);
  } finally { await f.plugin.deactivate("stop"); }
});

test("Hermes 排队任务取消和重载均不保存远程选择", async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const complete = f.transport.complete;
  f.transport.complete = async (task, id) => { await gate; return complete(task, id); };
  try {
    const first = f.plugin.handle({ task: "占用队列" });
    await Promise.resolve();
    const controller = new AbortController();
    const queued = f.call("switch", { sessionId: "old" }, "peer", "provider", controller.signal);
    controller.abort();
    release();
    await first;
    await assert.rejects(queued);
    assert.ok(!f.calls.includes("select:old"));
    await f.call("switch", { sessionId: "old" });
    await f.plugin.deactivate("reload");
    await f.plugin.activate(activation);
    assert.equal((await f.call("run", { task: "重载之后" })).sessionId, "new-2");
  } finally { release(); await f.plugin.deactivate("stop"); }
});

test("Hermes 重载期间完成的旧选择不能污染新插件实例", async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const select = f.transport.selectSession;
  f.transport.selectSession = async id => { entered(); await gate; return select(id); };
  try {
    const selecting = f.call("switch", { sessionId: "old" });
    const rejected = assert.rejects(selecting, /停用/);
    await started;
    await f.plugin.deactivate("reload");
    await f.plugin.activate(activation);
    release();
    await rejected;
    assert.equal((await f.call("run", { task: "重载后的新任务" })).sessionId, "new-1");
  } finally { release(); await f.plugin.deactivate("stop"); }
});

test("Hermes 官方 Gateway 投影只返回可验证正文，游标绑定会话与快照", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermes-task-helper-"));
  try {
    const source = join(root, "hermes-agent");
    await mkdir(join(source, "pm"), { recursive: true });
    await mkdir(join(source, "hermes_cli"));
    await writeFile(join(source, "pm/environments.py"), "def activate_dependencies(root):\n    pass\n");
    await writeFile(join(source, "hermes_cli/gateway_client.py"), `
import asyncio, json, os
from pathlib import Path
class Client:
    def __init__(self): self.events = asyncio.Queue()
    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass
    async def rpc(self, method, **kw):
        root = Path(os.environ["HERMES_AGENT_SOURCE"])
        with (root / "calls.jsonl").open("a",encoding="utf8") as f: f.write(json.dumps({"method":method,"params":kw})+"\\n")
        if method == "session.list":
            assert 1 <= kw["limit"] <= 200
            if kw.get("scope","live") == "live": return {"sessions":[{"id":"stored-old","session_id":"stored-old","title":"原生任务"}],"scope":"live"}
            assert kw["scope"] == "stored"
            return {"sessions":[{"id":"stored-old","session_id":"stored-old","title":"原生任务","started_at":100},{"id":"cold","session_id":"cold","title":"冷会话"}],"scope":"stored"}
        if method == "session.active_list":
            rows = [{"id":"stored-old","session_key":"stored-old","title":"原生任务","status":(root / "busy").read_text() if (root / "busy").exists() else "idle"}]
            if rows[0]["status"] == "missing": del rows[0]["status"]
            if (root / "created").exists(): rows.append({"id":"stored-new","session_key":"stored-new","title":"新任务","status":"idle"})
            return {"sessions":rows}
        if method == "session.history":
            assert kw["session_id"] == "stored-old"
            if (root / "detail").exists():
                if (root / "detail").read_text() == "projection": return {"count":2,"messages":[{"role":"assistant","text":"最终文字"}]}
                return {"count":1,"messages":[{"role":"assistant","text":"最终文字","reasoning_content":"不得返回推理"}]}
            text = "文"*60001 if (root / "oversize").exists() else ("已变化" if (root / "changed").exists() else "最终回复")
            return {"count":5,"messages":[{"role":"user","text":"问题","row_id":1},{"role":"assistant","text":text,"reasoning_content":"不得返回推理","row_id":2},{"role":"tool","text":"不得返回工具"},{"role":"assistant","text":"不得返回分析","channel":"analysis"},{"role":"assistant","text":"不得返回隐藏","display_kind":"hidden"}]}
        if method == "session.resume":
            assert set(kw) == {"session_id","omit_messages"} and kw["omit_messages"] is True
            return {"session_id":kw["session_id"],"stored_session_id":"wrong" if (root / "mismatch").exists() else kw["session_id"],"running":False}
        if method == "session.activate": raise RuntimeError("canonical Gateway 没有此方法")
        if method == "session.create":
            (root / "created").touch()
            return {"session_id":"stored-new","stored_session_id":"stored-new"}
        if method == "prompt.submit":
            assert kw["session_id"] in ("stored-old","stored-new")
            return {"admission_id":"a"}
        if method == "prompt.receipt": return {"status":"terminal","outcome":"completed","result":{"final_response":"已续聊"}}
        return {}
def connect_gateway(): return Client()
`);
    const client = new HermesGatewayClient({ hermesHome: root, pythonPath: "python3" });
    await client.connect();
    await writeFile(join(source, "calls.jsonl"), "");
    const recent = await client.listSessions(1);
    assert.deepEqual(recent.sessions, [{ id: "stored-old", title: "原生任务" }]);
    assert.equal(recent.complete, false);
    const page = await client.readSession({ sessionId: "stored-old", limit: 1 });
    assert.deepEqual(page.turns.map((item: any) => item.text), ["问题"]);
    assert.ok(page.nextCursor);
    const tail = await client.readSession({ sessionId: "stored-old", limit: 1, cursor: page.nextCursor });
    assert.deepEqual(tail.turns.map((item: any) => item.text), ["最终回复"]);
    assert.doesNotMatch(JSON.stringify(tail), /不得返回/);
    for (const detail of ["reasoning", "projection"]) {
      await writeFile(join(source, "detail"), detail);
      const projected = await client.readSession({ sessionId: "stored-old", limit: 1 });
      assert.equal(projected.complete, false);
      assert.ok(projected.missingReasons.length);
      assert.doesNotMatch(JSON.stringify(projected), /不得返回/);
    }
    await rm(join(source, "detail"));
    await assert.rejects(client.readSession({ sessionId: "cold", limit: 1, cursor: page.nextCursor }), /未加载|游标/);
    await writeFile(join(source, "changed"), "1");
    await assert.rejects(client.readSession({ sessionId: "stored-old", limit: 1, cursor: page.nextCursor }), /快照|重新/);
    await writeFile(join(source, "oversize"), "1");
    await assert.rejects(client.readSession({ sessionId: "stored-old", limit: 10 }), /60,000/);
    const readonlyCalls = await readFile(join(source, "calls.jsonl"), "utf8");
    assert.doesNotMatch(readonlyCalls, /session.resume|session.activate|prompt.submit/);
    assert.ok(readonlyCalls.split("\n").filter(Boolean).map(line => JSON.parse(line)).some(item => item.method === "session.list" && item.params.scope === "stored"));
    await assert.rejects(client.selectSession("missing"), /不存在|未找到|精确/);
    assert.doesNotMatch(await readFile(join(source, "calls.jsonl"), "utf8"), /session.resume/);
    assert.deepEqual(await client.selectSession("cold"), { sessionId: "cold", title: "冷会话" });
    assert.deepEqual(await client.completeSelected("继续", "stored-old"), { sessionId: "stored-old", text: "已续聊" });
    const next = await client.createSession("新任务");
    assert.equal(next, "stored-new");
    assert.deepEqual(await client.completeSelected("新任务首轮", next), { sessionId: "stored-new", text: "已续聊" });
    for (const status of ["working", "waiting", "starting", "unknown", "", "missing"]) {
      await writeFile(join(source, "busy"), status);
      const before = await readFile(join(source, "calls.jsonl"), "utf8");
      await assert.rejects(client.completeSelected("不打断正在运行的任务", "stored-old"), /正在运行|状态/);
      const busyCalls = (await readFile(join(source, "calls.jsonl"), "utf8")).slice(before.length);
      assert.doesNotMatch(busyCalls, /session.resume|prompt.submit/);
    }
    await rm(join(source, "busy"));
    await writeFile(join(source, "mismatch"), "1");
    const beforeMismatch = await readFile(join(source, "calls.jsonl"), "utf8");
    await assert.rejects(client.completeSelected("不发送到错误任务", "stored-old"), /身份不一致/);
    assert.doesNotMatch((await readFile(join(source, "calls.jsonl"), "utf8")).slice(beforeMismatch.length), /prompt.submit/);
    client.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

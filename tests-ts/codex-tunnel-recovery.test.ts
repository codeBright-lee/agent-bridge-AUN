import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import * as terminals from "../src-ts/plugins/codex-tunnel/terminal-process";
import * as terminal from "../src-ts/plugins/codex-tunnel/terminal";
import type { PluginContext } from "../src-ts/plugin";

async function fixture(t: any, reason = "正常") {
  const root = await mkdtemp(join(tmpdir(), "codex-recover-")), dataDir = join(root, "plugin"), codexHome = join(root, "codex");
  await mkdir(join(codexHome, "sessions"), { recursive: true }); await mkdir(dataDir);
  const path = join(codexHome, "sessions/original.jsonl"), socketPath = join(codexHome, "app-server-control/app-server-control.sock");
  await writeFile(path, JSON.stringify({ type: "session_meta", payload: { id: reason === "历史不符" ? "other" : "original" } }) + "\n");
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/session/recover", signal: new AbortController().signal };
  const binding = { sessionId: JSON.stringify(["native-topic", invocation.providerAid, invocation.callerAid, "original"]), threadId: "original", identity: "old-process", socketPath: reason === "socket变化" ? join(root, "old-test.sock") : socketPath };
  const other = { ...binding, sessionId: "unrelated", threadId: "unrelated" };
  await writeFile(join(dataDir, "bindings.json"), JSON.stringify([binding, other]));
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "new-process");
  const calls: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string) => {
    calls.push(method);
    if (method === "thread/read") return { thread: { id: "original", cwd: root, path, status: { type: reason === "仍运行" ? "active" : "idle" }, turns: [{ id: "turn", status: reason === "未知轮次" ? "unknown" : "completed" }] } };
    if (method === "thread/queue/list") return { data: reason === "仍排队" ? [{ id: "queued" }] : [] };
    assert.fail(`恢复不能调用 ${method}`);
  });
  t.mock.method(CodexAppServerClient.prototype, "goalStatus", async () => reason === "活动目标" ? "active" : "none");
  t.mock.method(terminals, "codexTerminalProcesses", async () => []);
  let opened = 0;
  t.mock.method(terminal, "openCodexTerminal", async (options: terminal.CodexTerminalOptions) => { assert.equal(options.threadId, "original"); opened++; });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir, config: { codexHome, terminalIdleTimeoutMs: 0 }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(async () => { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); });
  const recover = plugin.abilities.find(item => item.definition.path === "agent/session/recover");
  assert.ok(recover, "需要显式恢复能力，不能要求手改私有绑定文件");
  return { plugin, recover, invocation, calls, binding, other, get opened() { return opened; }, bindings: async () => JSON.parse(await readFile(join(dataDir, "bindings.json"), "utf8")) };
}

test("普通续聊拒绝变化身份，显式核验恢复只更新该调用者原线程并开窗", async t => {
  const f = await fixture(t);
  await assert.rejects(f.plugin.handle({ sessionId: f.binding.sessionId, task: "不要重发" }), /拒绝自动迁移/);
  const result = await f.recover.handler({ sessionId: "original" }, f.invocation) as any;
  assert.equal(result.sessionId, "original"); assert.equal(f.opened, 1);
  assert.deepEqual(await f.bindings(), [{ ...f.binding, identity: "new-process" }, f.other]);
  assert.ok(f.calls.every(method => ["thread/read", "thread/queue/list"].includes(method)), "不得 resume、重发消息或改写任务");
});

for (const reason of ["仍运行", "未知轮次", "仍排队", "活动目标", "历史不符", "socket变化"]) test(`恢复未获完整证据时保留全部绑定：${reason}`, async t => {
  const f = await fixture(t, reason);
  await assert.rejects(f.recover.handler({ sessionId: "original" }, f.invocation));
  assert.deepEqual(await f.bindings(), [f.binding, f.other]); assert.equal(f.opened, 0);
});

test("其它调用者和已取消请求不能恢复当前话题", async t => {
  const f = await fixture(t);
  await assert.rejects(f.recover.handler({ sessionId: "original" }, { ...f.invocation, callerAid: "other.agentid.cn" }));
  await assert.rejects(f.recover.handler({ sessionId: "original" }, { ...f.invocation, signal: AbortSignal.abort(new Error("已取消")) }), /已取消/);
  assert.deepEqual(await f.bindings(), [f.binding, f.other]); assert.equal(f.opened, 0);
});

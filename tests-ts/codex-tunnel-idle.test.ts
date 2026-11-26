import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import * as processes from "../src-ts/plugins/codex-tunnel/terminal-process";
import * as terminal from "../src-ts/plugins/codex-tunnel/terminal";
import type { PluginContext } from "../src-ts/plugin";

for (const condition of ["idle", "active", "waiting", "goal", "unknown", "unmanaged"] as const) {
  test(`空闲回收 ${condition}：两小时阈值、精确进程和任务保护`, async t => {
    const root = await mkdtemp(join(tmpdir(), "codex-idle-")), socketPath = join(root, "socket");
    t.after(() => rm(root, { recursive: true, force: true }));
    const now = Date.now(); let elapsed = 0, closed = 0, unsubscribed = 0;
    t.mock.method(Date, "now", () => now + elapsed);
    await writeFile(join(root, "bindings.json"), JSON.stringify([{ sessionId: '["native-topic","self.agentid.cn","peer.agentid.cn","owned"]', threadId: "owned", identity: "original", socketPath }]));
    t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
    t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
    t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
    t.mock.method(CodexAppServerClient.prototype, "close", () => {});
    t.mock.method(CodexAppServerClient.prototype, "goalStatus", async () => condition === "goal" ? "active" : condition === "unknown" ? "unknown" : "none");
    t.mock.method(CodexAppServerClient.prototype, "stopThread", async (id: string, force: boolean) => { assert.equal(id, "owned"); assert.equal(force, false); });
    t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
      assert.equal(params.threadId, "owned");
      if (method === "thread/unsubscribe") { unsubscribed++; return { status: "unsubscribed" }; }
      assert.equal(method, "thread/read");
      return { thread: { id: "owned", updatedAt: now / 1000, status: { type: condition === "active" || condition === "waiting" ? "active" : "idle", ...(condition === "waiting" ? { activeFlags: ["waitingOnUserInput"] } : {}) } } };
    });
    t.mock.method(processes, "codexTerminalProcesses", async () => [
      { pid: 10, start: "1", threadId: "owned", memoryBytes: 100, managed: condition !== "unmanaged" },
      { pid: 11, start: "1", threadId: "unbound", memoryBytes: 100, managed: true },
    ]);
    t.mock.method(processes, "closeCodexTerminals", async (_socket: string, id: string) => { assert.equal(id, "owned"); closed++; return 1; });
    const plugin = new CodexTunnelPlugin();
    await plugin.activate({ dataDir: root, config: { socketPath }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
    t.after(() => plugin.deactivate("stop"));
    const sweep = () => (plugin as any).reapIdleTerminals();
    elapsed = 2 * 60 * 60 * 1000 - 1;
    await sweep(); assert.equal(closed, 0);
    elapsed++;
    await sweep();
    assert.equal(closed, condition === "idle" ? 1 : 0);
    assert.equal(unsubscribed, closed);
  });
}

test("回收后的话题重载后仍恢复原线程和终端，不新建线程", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-idle-resume-")), socketPath = join(root, "socket");
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "bindings.json"), JSON.stringify([{ sessionId: "host", threadId: "owned", identity: "original", socketPath }]));
  await writeFile(join(root, "managed-terminals.json"), JSON.stringify(["owned"]));
  let resumed = 0, opened = 0;
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => []);
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    assert.equal(params.threadId, "owned");
    assert.ok(["thread/resume", "thread/read"].includes(method));
    if (method === "thread/resume") resumed++;
    return { thread: { id: "owned", cwd: root, status: { type: "idle" } } };
  });
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => {
    assert.equal(id, "owned"); return { threadId: id, turnId: "continued", status: "completed", text: "原会话续聊" };
  });
  t.mock.method(processes, "codexTerminalProcesses", async () => []);
  t.mock.method(terminal, "openCodexTerminal", async (options: Parameters<typeof terminal.openCodexTerminal>[0]) => { assert.equal(options.threadId, "owned"); opened++; });
  const plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: root, config: { socketPath }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
  t.after(() => plugin.deactivate("stop"));
  assert.equal((await plugin.handle({ sessionId: "host", task: "继续" })).text, "原会话续聊");
  assert.equal(resumed, 1); assert.equal(opened, 1);
});

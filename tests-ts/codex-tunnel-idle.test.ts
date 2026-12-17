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

for (const previousRecord of [false, true]) {
  test(`空闲超过两小时保留终端，${previousRecord ? "已有受管记录" : "旧版专用终端"}仍可手动退出`, async t => {
    const root = await mkdtemp(join(tmpdir(), "codex-idle-")), socketPath = join(root, "socket");
    t.after(() => rm(root, { recursive: true, force: true }));
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
    await writeFile(join(root, "bindings.json"), JSON.stringify([{ sessionId: "host", threadId: "owned", identity: "original", socketPath }]));
    if (previousRecord) await writeFile(join(root, "managed-terminals.json"), JSON.stringify(["owned"]));
    const requests: string[] = [];
    let stopped = 0, closed = 0;
    t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
    t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
    t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
    t.mock.method(CodexAppServerClient.prototype, "close", () => {});
    t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "owned", status: { type: "idle" } }]);
    t.mock.method(CodexAppServerClient.prototype, "goalStatus", async () => "none");
    t.mock.method(CodexAppServerClient.prototype, "stopThread", async (id: string, force: boolean) => { assert.equal(id, "owned"); assert.equal(force, false); stopped++; });
    t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
      if (method === "hooks/list") return { data: [{ cwd: root, hooks: [], warnings: [], errors: [] }] };
      assert.equal(params.threadId, "owned"); requests.push(method);
      if (method === "thread/unsubscribe") return { status: "unsubscribed" };
      assert.equal(method, "thread/read");
      return { thread: { id: "owned", updatedAt: now / 1000, status: { type: "idle" } } };
    });
    t.mock.method(processes, "codexTerminalProcesses", async () => [
      { pid: 10, start: "1", threadId: "owned", memoryBytes: 100, managed: true },
      { pid: 11, start: "1", threadId: "unbound", memoryBytes: 100, managed: true },
    ]);
    t.mock.method(processes, "closeCodexTerminals", async (_socket: string, id: string) => { assert.equal(id, "owned"); closed++; return 1; });
    const plugin = new CodexTunnelPlugin();
    await plugin.activate({ dataDir: root, config: { socketPath }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
    t.after(() => plugin.deactivate("stop"));
    t.mock.timers.tick(3 * 60 * 60 * 1000);
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [], "空闲时间经过后不应自动探测或退出线程");
    assert.equal(stopped, 0); assert.equal(closed, 0);
    assert.match((await plugin.handle({ sessionId: "host", task: "/exit" })).text, /历史保留/);
    assert.equal(stopped, 1); assert.equal(closed, 1);
    assert.deepEqual(requests, ["thread/read", "thread/unsubscribe"]);
  });
}

for (const previousRecord of [false, true]) for (const initiallyLoaded of [false, true]) {
  test(`手动关窗后恢复原线程且不重复开窗：受管记录 ${previousRecord}，线程已加载 ${initiallyLoaded}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "codex-idle-resume-")), socketPath = join(root, "socket");
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "bindings.json"), JSON.stringify([{ sessionId: "host", threadId: "owned", identity: "original", socketPath }]));
    if (previousRecord) await writeFile(join(root, "managed-terminals.json"), JSON.stringify(["owned"]));
    let resumed = 0, opened = 0, loaded = initiallyLoaded, terminalExists = false;
    t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
    t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
    t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
    t.mock.method(CodexAppServerClient.prototype, "close", () => {});
    t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => loaded ? [{ id: "owned", cwd: root, status: { type: "idle" } }] : []);
    t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
      if (method === "hooks/list") return { data: [{ cwd: root, hooks: [], warnings: [], errors: [] }] };
      assert.equal(params.threadId, "owned");
      assert.ok(["thread/resume", "thread/read"].includes(method));
      if (method === "thread/resume") { resumed++; loaded = true; }
      return { thread: { id: "owned", cwd: root, status: { type: "idle" } } };
    });
    t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => {
      assert.equal(id, "owned"); return { threadId: id, turnId: "continued", status: "completed", text: "原会话续聊" };
    });
    t.mock.method(processes, "codexTerminalProcesses", async () => terminalExists ? [{ pid: 10, start: "1", threadId: "owned", memoryBytes: 100 }] : []);
    t.mock.method(terminal, "openCodexTerminal", async (options: Parameters<typeof terminal.openCodexTerminal>[0]) => {
      assert.equal(options.threadId, "owned"); assert.equal(options.socketPath, socketPath);
      assert.equal(options.dataDir, root); assert.equal(options.cwd, root);
      opened++; terminalExists = true;
    });
    const plugin = new CodexTunnelPlugin();
    await plugin.activate({ dataDir: root, config: { socketPath }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext);
    t.after(() => plugin.deactivate("stop"));
    assert.equal((await plugin.handle({ sessionId: "host", task: "继续" })).text, "原会话续聊");
    assert.equal(resumed, initiallyLoaded ? 0 : 1); assert.equal(opened, 1);
    assert.equal((await plugin.handle({ sessionId: "host", task: "再聊一句" })).text, "原会话续聊");
    assert.equal(resumed, initiallyLoaded ? 0 : 1); assert.equal(opened, 1);
  });

}

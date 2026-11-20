import assert from "node:assert/strict";
import test from "node:test";
import { chooseLoadedThread, type LoadedThread } from "../src-ts/plugins/codex-tunnel/thread-router";

test("只有一个加载线程时才自动绑定", () => {
  const thread: LoadedThread = { id: "thread-1", cwd: "C:/work" };
  assert.deepEqual(chooseLoadedThread([thread], undefined, undefined), thread);
});

test("多个加载线程时拒绝猜测", () => {
  assert.throws(() => chooseLoadedThread([
    { id: "thread-1", cwd: "C:/one" },
    { id: "thread-2", cwd: "C:/two" },
  ], undefined, undefined), /多个/);
});

test("已绑定线程必须精确存在", () => {
  assert.deepEqual(chooseLoadedThread([{ id: "thread-2", cwd: "C:/two" }], "thread-2", undefined).id, "thread-2");
  assert.throws(() => chooseLoadedThread([{ id: "thread-2", cwd: "C:/two" }], "thread-1", undefined), /未加载/);
});

import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import type { PluginContext } from "../src-ts/plugin";

test("宿主首轮 newSession 绑定原线程，续聊和插件重载仍保留同一会话", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-binding-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original-process");
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-1" }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (id: string) => { calls.push(id); return { threadId: id, turnId: "turn", text: "真实回复", status: "completed" }; });
  const context = { dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext;
  const plugin = new CodexTunnelPlugin(); await plugin.activate(context);
  const first = await plugin.handle({ sessionId: "host-session", newSession: true, task: "首次" });
  assert.equal(first.sessionId, "host-session");
  await plugin.handle({ sessionId: first.sessionId, task: "续聊" });
  await plugin.deactivate("reload"); await plugin.activate(context);
  await plugin.handle({ sessionId: first.sessionId, task: "重载续聊" });
  await assert.rejects(plugin.handle({ sessionId: "another-peer", newSession: true, task: "不能串会话" }), /其他 AUN 会话/);
  assert.deepEqual(calls, ["thread-1", "thread-1", "thread-1"]);
});

test("原 Codex 进程身份改变后拒绝把旧会话发给新进程", async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let identity = "original", sent = 0;
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => identity);
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-1" }]);
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async () => { sent++; return { threadId: "thread-1", turnId: "turn", text: "回复", status: "completed" }; });
  const context = { dataDir: directory, config: {}, logger: { error() {} } } as unknown as PluginContext;
  const plugin = new CodexTunnelPlugin(); await plugin.activate(context);
  await plugin.handle({ sessionId: "host-session", newSession: true, task: "首次" });
  await plugin.deactivate("reload"); identity = "replacement"; await plugin.activate(context);
  await assert.rejects(plugin.handle({ sessionId: "host-session", task: "续聊" }), /原进程或 socket 已变化/);
  assert.equal(sent, 1);
});

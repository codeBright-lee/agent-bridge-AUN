import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import type { PluginContext } from "../src-ts/plugin";
import * as terminals from "../src-ts/plugins/codex-tunnel/terminal-process";

test("Codex 模型按 AID 保存，重载后返回选择并在原会话实际生效", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-model-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => {});
  t.mock.method(CodexAppServerClient.prototype, "connected", () => true);
  t.mock.method(CodexAppServerClient.prototype, "getIdentity", () => "original");
  t.mock.method(CodexAppServerClient.prototype, "close", () => {});
  t.mock.method(CodexAppServerClient.prototype, "loadedThreads", async () => [{ id: "thread-one", status: { type: "idle" } }]);
  t.mock.method(terminals, "codexTerminalProcesses", async () => [{ threadId: "thread-one" }]);
  const calls: string[] = [];
  t.mock.method(CodexAppServerClient.prototype, "request", async (method: string, params: any) => {
    calls.push(method);
    if (method === "config/read") return { config: { model: "model-one", model_provider: "openai", model_reasoning_effort: "high" } };
    if (method === "modelProvider/list") return { data: [{ id: "openai", name: "OpenAI" }], defaultProviderId: "openai" };
    if (method === "model/list") return { data: [
      { model: "model-one", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
      { model: "model-two", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
    ] };
    assert.fail(`不应调用 ${method}`);
  });
  t.mock.method(CodexAppServerClient.prototype, "startTurn", async (...args: any[]) => {
    assert.deepEqual(args[6], { provider: "openai", model: "model-two", effort: "low" });
    return { threadId: "thread-one", turnId: "one", text: "模型已生效", status: "completed" };
  });
  const plugin = new CodexTunnelPlugin();
  const context = { dataDir: root, config: { terminalIdleTimeoutMs: 0 }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext;
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", path: "agent/model/write", signal: AbortSignal.timeout(10000) };
  const call = (path: string, value: unknown, providerAid = invocation.providerAid) => {
    const ability = plugin.abilities.find(item => item.definition.path === path);
    assert.ok(ability, `缺少原生能力 ${path}`);
    return ability.handler(value, { ...invocation, path, providerAid }) as Promise<any>;
  };
  await plugin.activate(context);
  t.after(() => plugin.deactivate("stop"));
  const saved = await call("agent/model/write", { provider: "openai", model: "model-two", effort: "low" });
  assert.equal(saved.model, "model-two");
  assert.equal(saved.effort, "low");
  assert.equal((await call("agent/model/read", { includeCatalog: true }, "other.agentid.cn")).model, "model-one");
  await plugin.deactivate("reload"); await plugin.activate(context);
  assert.equal((await call("agent/model/read", { includeCatalog: true })).model, "model-two");
  const privatePlugin = plugin as any;
  privatePlugin.bindings.push({ sessionId: JSON.stringify(["native-topic", invocation.providerAid, invocation.callerAid, "thread-one"]),
    threadId: "thread-one", identity: "original", socketPath: join(homedir(), ".codex", "app-server-control", "app-server-control.sock") });
  assert.equal((await call("agent/session/run", { sessionId: "thread-one", task: "普通文本验证" })).text, "模型已生效");
  assert.equal(calls.includes("config/batchWrite"), false, "不能改写其他 Agent 共用的全局默认配置");
});

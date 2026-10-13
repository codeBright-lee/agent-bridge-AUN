import assert from "node:assert/strict";
import test from "node:test";
import { QwenworkPlugin, qwenworkManifest } from "../src-ts/plugins/qwenwork";
import { resolveRuntimePort } from "../src-ts/plugin";
import { assistantMessageSelector, freshAssistantMessages } from "../src-ts/plugins/qwenwork/cdp-client";

test("qwenwork manifest declares the dynamic plugin contract", () => {
  assert.equal(qwenworkManifest.id, "qwenwork");
  assert.equal(qwenworkManifest.entry, "dist/index.js");
  assert.deepEqual(qwenworkManifest.capabilities, ["chat", "openai-compatible", "health"]);
  assert.equal(qwenworkManifest.defaults.cdpPort, 9228);
  assert.equal(qwenworkManifest.defaults.httpPort, 17893);
});

test("桌面插件端口按配置、守护进程运行时、环境变量和默认值优先级解析", () => {
  const original = process.env.QWEN_CDP_PORT;
  process.env.QWEN_CDP_PORT = "9238";
  try {
    assert.equal(resolveRuntimePort({ cdpPort: 9240 }, { ports: { qwenwork: 9239 } }, "qwenwork", "QWEN_CDP_PORT", 9228), 9239);
    assert.equal(resolveRuntimePort({}, { ports: { qwenwork: 9239 } }, "qwenwork", "QWEN_CDP_PORT", 9228), 9239);
    assert.equal(resolveRuntimePort({}, undefined, "qwenwork", "QWEN_CDP_PORT", 9228), 9238);
  } finally {
    if (original === undefined) delete process.env.QWEN_CDP_PORT; else process.env.QWEN_CDP_PORT = original;
  }
});

test("assistant reply detection uses message ids and contenteditable selector", () => {
  assert.match(assistantMessageSelector, /contenteditable|data-message-id/);
  const before = new Set(["old"]);
  const fresh = freshAssistantMessages(before, [
    { id: "old", text: "previous" },
    { id: "new", text: "reply" },
    { id: "empty", text: "  " },
  ]);
  assert.deepEqual(fresh, [{ id: "new", text: "reply" }]);
});

test("qwenwork plugin implements lifecycle without sending a second AUN message", async () => {
  const plugin = new QwenworkPlugin({
    client: {
      connect: async () => undefined,
      close: () => undefined,
      direct: async (text: string) => `echo:${text}`,
      send: async () => undefined,
      connected: () => true,
    },
    httpPort: 0,
  });
  await plugin.activate({ config: {}, dataDir: ".", logger: { info() {}, error() {} } });
  assert.deepEqual(await plugin.handle({ task: "hi" }), { text: "echo:hi" });
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate("stop");
  assert.equal((await plugin.health()).status, "stopped");
});

test("中继模式绕过千问 CDP 并原样返回 DSH 回复", async () => {
  const calls: string[] = [];
  let targetStatus = "ready";
  const plugin = new QwenworkPlugin({ client: {
    connect: async () => { calls.push("connect"); },
    close: () => { calls.push("close"); },
    direct: async () => { calls.push("direct"); return "千问回复"; },
    send: async () => undefined,
    connected: () => false,
  }, httpPort: 0 });
  await plugin.activate({ config: { relayTarget: "dsh" }, dataDir: ".", logger: { info() {}, error() {} },
    callPlugin: async (id, request) => { calls.push(`${id}:${request.task}`); return { text: "DSH 原文" }; },
    pluginStatus: () => targetStatus as "ready" | "disabled",
  });
  assert.deepEqual(await plugin.handle({ task: "原始问题" }), { text: "DSH 原文" });
  assert.deepEqual(calls, ["dsh:原始问题"]);
  assert.equal((await plugin.health()).status, "ready");
  targetStatus = "disabled";
  assert.equal((await plugin.health()).status, "degraded");
  await plugin.deactivate("stop");
  assert.deepEqual(calls, ["dsh:原始问题"]);
});

test("中继模式拒绝非 DSH 目标", async () => {
  const plugin = new QwenworkPlugin({ httpPort: 0 });
  await assert.rejects(() => plugin.activate({ config: { relayTarget: "qwenwork" }, dataDir: ".", logger: { info() {}, error() {} } }), /中继目标/);
});

test("CDP 端口不可达时给出可读的启动提示", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient({ port: 9226, fetchImpl: async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); } });
  await assert.rejects(client.connect(), /无法连接千问办公 CDP 端口 9226.*--remote-debugging-port=9226.*ECONNREFUSED/);
});

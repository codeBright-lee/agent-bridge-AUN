import assert from "node:assert/strict";
import test from "node:test";
import { QwenworkPlugin, qwenworkManifest } from "../src-ts/plugins/qwenwork";
import { assistantMessageSelector, freshAssistantMessages } from "../src-ts/plugins/qwenwork/cdp-client";

test("qwenwork manifest declares the dynamic plugin contract", () => {
  assert.equal(qwenworkManifest.id, "qwenwork");
  assert.equal(qwenworkManifest.entry, "dist/src-ts/plugins/qwenwork/index.js");
  assert.deepEqual(qwenworkManifest.capabilities, ["chat", "openai-compatible", "health"]);
  assert.equal(qwenworkManifest.defaults.cdpPort, 9226);
  assert.equal(qwenworkManifest.defaults.httpPort, 17893);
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

import assert from "node:assert/strict";
import test from "node:test";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";

function client(connected = true) {
  let effects = 0;
  return {
    connect: async () => undefined,
    close: () => undefined,
    connected: () => connected,
    direct: async () => { effects++; return "回复"; },
    send: async () => { effects++; },
    effects: () => effects,
  };
}

test("千问默认历史能力明确不支持且不会触发客户端操作", async () => {
  const qwen = client();
  const plugin = new QwenworkPlugin({ client: qwen, httpPort: 0 });
  await plugin.activate({ config: { cdpPort: 9333 }, dataDir: "." });
  try {
    assert.equal(plugin.sessionHistory?.mode, "unsupported");
    assert.equal(plugin.sessionHistory?.scope, "qwenwork:cdp:9333");
    assert.equal((await plugin.sessionHistory!.listSessions({ limit: 10 })).supported, false);
    assert.equal((await plugin.sessionHistory!.readSession({ sessionId: "guessed-id", limit: 10 })).supported, false);
    assert.equal(qwen.effects(), 0);
  } finally { await plugin.deactivate("stop"); }
});

test("千问 relay、忙碌和离线状态的历史读取明确拒绝", async () => {
  const relayed = new QwenworkPlugin({ httpPort: 0 });
  await relayed.activate({ config: { relayTarget: "dsh" }, dataDir: ".", callPlugin: async () => ({ text: "" }) });
  try {
    const result = await relayed.sessionHistory!.listSessions({ limit: 10 });
    assert.equal(result.supported, false);
    if (!result.supported) assert.match(result.reason, /中继/);
  } finally { await relayed.deactivate("stop"); }

  const qwen = client();
  const plugin = new QwenworkPlugin({ client: qwen, httpPort: 0 });
  await plugin.activate({ config: {}, dataDir: "." });
  const internal = plugin as any;
  try {
    internal.busy = true;
    let result = await plugin.sessionHistory!.readSession({ sessionId: "anything", limit: 10 });
    assert.equal(result.supported, false);
    if (!result.supported) assert.match(result.reason, /忙/);
    internal.busy = false;
    internal.recovery = Promise.resolve();
    result = await plugin.sessionHistory!.readSession({ sessionId: "anything", limit: 10 });
    assert.equal(result.supported, false);
    if (!result.supported) assert.match(result.reason, /恢复/);
    internal.recovery = undefined;
  } finally { await plugin.deactivate("stop"); }

  const offline = client(false);
  const offlinePlugin = new QwenworkPlugin({ client: offline, httpPort: 0 });
  await offlinePlugin.activate({ config: {}, dataDir: "." });
  try {
    const result = await offlinePlugin.sessionHistory!.readSession({ sessionId: "anything", limit: 10 });
    assert.equal(result.supported, false);
    if (!result.supported) assert.match(result.reason, /离线/);
    assert.equal(offline.effects(), 0);
  } finally { await offlinePlugin.deactivate("stop"); }
});

test("千问旧客户端和任意会话 ID 都不会被当作当前历史身份", async () => {
  const plugin = new QwenworkPlugin({ client: client(), httpPort: 0 });
  await plugin.activate({ config: { chatId: "configured-chat", subChatId: "configured-subchat" }, dataDir: "." });
  try {
    const result = await plugin.sessionHistory!.readSession({ sessionId: "configured-subchat", limit: 10 });
    assert.equal(result.supported, false);
  } finally { await plugin.deactivate("stop"); }
});

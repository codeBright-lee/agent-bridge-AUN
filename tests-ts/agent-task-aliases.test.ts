import assert from "node:assert/strict";
import test from "node:test";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { DshChromePlugin } from "../src-ts/plugins/dsh-chrome";
import { HermesPlugin } from "../src-ts/plugins/hermes";
import { ClaudeCliPlugin } from "../src-ts/plugins/claude-cli";
import { CodexCliPlugin } from "../src-ts/plugins/codex-cli";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import type { PluginAbility } from "../src-ts/plugin";

const attachments = ["agent/image/generate", "agent/video/generate", "agent/document/generate"];

test("桌面具体能力按已有附件链路声明，并直接复用任务 handler 和契约", () => {
  for (const [plugin, supported] of [
    [new WorkbuddyPlugin(), [attachments[0], attachments[2]]],
    [new QwenworkPlugin(), [attachments[0], attachments[2]]],
    [new DoubaoPlugin(), attachments],
    [new ChatgptPlugin(), [attachments[0], attachments[2]]],
    [new DshPlugin(), [attachments[2]]],
    [new DshChromePlugin(), []],
    [new HermesPlugin(), []],
  ] as const) {
    const task = plugin.abilities.find(ability => ability.definition.path === "agent/task/run")!;
    const expected = ["agent/chat/run", ...supported];
    const aliases = plugin.abilities.filter(ability => ["agent/chat/run", ...attachments].includes(ability.definition.path));
    assert.deepEqual(aliases.map(ability => ability.definition.path), expected, plugin.manifest.id);
    for (const ability of aliases) {
      if (plugin.manifest.id !== "hermes") assert.equal(ability.handler, task.handler, ability.definition.path);
      assert.deepEqual(ability.definition.params_schema, task.definition.params_schema);
      assert.deepEqual(ability.definition.result_schema, task.definition.result_schema);
      assert.equal(ability.definition.require_confirm, true);
      assert.match(ability.definition.name, /聊天|图片|视频|文档/);
    }
  }
  for (const plugin of [new ClaudeCliPlugin(), new CodexCliPlugin()]) assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), ["agent/task/run"]);
});

test("ZCode 动态转交具体任务能力并保留自身实例检查", async () => {
  const plugin = new ZcodePlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async () => "回复" } });
  const invocation = { providerAid: "zcode.agentid.cn", callerAid: "peer.agentid.cn", path: "agent/document/generate", signal: new AbortController().signal };
  const document = plugin.abilities.find(ability => ability.definition.path === invocation.path);
  assert.ok(document);
  await assert.rejects(document.handler({ task: "生成文档" }, invocation), /尚未激活/);
  try {
    await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
    const delegate = (plugin as any).delegate;
    const index = delegate.abilities.findIndex((ability: PluginAbility) => ability.definition.path === invocation.path);
    let received: unknown;
    delegate.abilities[index] = { ...delegate.abilities[index], handler: async (params: unknown, context: unknown) => { received = [params, context]; return { text: "真实文档结果", sessionId: "native" }; } };
    assert.deepEqual(await document.handler({ task: "生成文档" }, invocation), { text: "真实文档结果", sessionId: "native" });
    assert.deepEqual(received, [{ task: "生成文档" }, invocation]);
  } finally { await plugin.deactivate("stop"); }
});

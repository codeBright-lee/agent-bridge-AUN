import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { PluginAbility } from "../src-ts/plugin";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { DshChromePlugin } from "../src-ts/plugins/dsh-chrome";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";

const agents = [
  ["WorkBuddy", () => new WorkbuddyPlugin()],
  ["千问办公", () => new QwenworkPlugin()],
  ["豆包", () => new DoubaoPlugin()],
  ["ZCode", () => new ZcodePlugin()],
  ["DSH", () => new DshPlugin()],
  ["DSH Chrome", () => new DshChromePlugin()],
  ["ChatGPT", () => new ChatgptPlugin()],
] as const;

test("桌面 Agent 以同一最小契约声明 readiness，且只公开健康状态", async () => {
  for (const [name, create] of agents) {
    const plugin = create();
    const readiness = plugin.abilities?.find(ability => ability.definition.path === "agent/status/readiness");
    assert.ok(readiness, `${name} 缺少 readiness ability`);
    assert.deepEqual(plugin.abilities?.map(ability => ability.definition.path), ["agent/status/readiness"], `${name} 禁用草稿不得进入能力列表`);

    const definition = readiness.definition;
    assert.equal(definition.name, "Agent 就绪状态");
    assert.equal(definition.contract_revision, "1");
    assert.deepEqual(definition.effects, ["state.read"]);
    assert.equal(definition.auth_required, true);
    assert.equal(definition.require_confirm, true);
    assert.equal(definition.idempotency, "keyed");
    assert.deepEqual(definition.allowed_modes, ["explicit"]);
    assert.equal(definition.aggregation, "none");
    assert.equal(definition.dedupe_retention_seconds, 3600);
    assert.deepEqual(definition.params_schema, {
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    assert.deepEqual(definition.result_schema, {
      type: "object",
      required: ["status"],
      properties: { status: { type: "string", enum: ["ready", "degraded", "failed"] } },
      additionalProperties: false,
    });

    const context = { providerAid: "test.agentid.cn", path: definition.path, signal: new AbortController().signal };
    for (const status of ["ready", "degraded", "failed"] as const) {
      plugin.health = async () => ({
        status,
        message: "CDP 127.0.0.1:9228 C:\\private\\profile",
        details: { port: 9228, token: "secret", path: "C:\\private\\profile" },
      });
      assert.deepEqual(await readiness.handler({}, context), { status });
    }
    await assert.rejects(readiness.handler({ unexpected: true }, context), /参数必须为空对象/);
  }
});

for (const [id, create] of [
  ["doubao", () => new DoubaoPlugin()],
  ["qwenwork", () => new QwenworkPlugin()],
  ["dsh", () => new DshPlugin()],
  ["dsh-chrome", () => new DshChromePlugin()],
  ["zcode", () => new ZcodePlugin()],
  ["chatgpt", () => new ChatgptPlugin()],
] as const) {
  test(`${id} 的实际插件实例装配自身已启用的扩展能力`, async t => {
    const load = createRequire(__filename);
    const registry = load(`../src-ts/plugins/${id}/ability/generated/index.js`);
    const extension: PluginAbility = {
      definition: { ...create().abilities[0].definition, path: "agent/example/read" },
      handler: async () => ({}),
    };
    t.mock.method(registry, "createGeneratedAbilities", () => [extension]);
    if (id === "dsh-chrome") {
      const parentRegistry = load("../src-ts/plugins/dsh/ability/generated/index.js");
      t.mock.method(parentRegistry, "createGeneratedAbilities", () => [{ ...extension, definition: { ...extension.definition, path: "dsh/only/read" } }]);
    }
    const plugin = create();
    assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), ["agent/status/readiness", "agent/example/read"]);
    assert.equal(plugin.abilities[1], extension);
    assert.deepEqual(await plugin.abilities[1].handler({}, { providerAid: "test.agentid.cn", path: extension.definition.path, signal: new AbortController().signal }), {});
  });
}

import assert from "node:assert/strict";
import test from "node:test";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";

const agents = [
  ["WorkBuddy", () => new WorkbuddyPlugin()],
  ["千问办公", () => new QwenworkPlugin()],
  ["豆包", () => new DoubaoPlugin()],
  ["ZCode", () => new ZcodePlugin()],
  ["DSH", () => new DshPlugin()],
  ["ChatGPT", () => new ChatgptPlugin()],
] as const;

test("六个桌面 Agent 以同一最小契约声明 readiness，且只公开健康状态", async () => {
  for (const [name, create] of agents) {
    const plugin = create();
    const readiness = plugin.abilities?.find(ability => ability.definition.path === "agent/status/readiness");
    assert.ok(readiness, `${name} 缺少 readiness ability`);
    if (name === "WorkBuddy") assert.deepEqual(plugin.abilities?.map(ability => ability.definition.path), ["agent/status/readiness"], "禁用草稿不得进入 WorkBuddy 能力列表");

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

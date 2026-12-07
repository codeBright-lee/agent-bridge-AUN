import assert from "node:assert/strict";
import test from "node:test";
import { COLLABORATION_TOOLS, collaborationToolInput } from "../src-ts/plugins/aun/collaboration-mcp";

test("协作原生工具仅公布六个动作，工具参数不包含身份或调用链", () => {
  assert.deepEqual(COLLABORATION_TOOLS.map(tool => tool.name), ["aun_self", "aun_catalog", "aun_discover", "aun_devices", "aun_call", "aun_result"]);
  for (const tool of COLLABORATION_TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const field of ["selfAid", "sessionId", "action", "chain"]) assert.equal(Object.hasOwn(tool.inputSchema.properties, field), false);
  }
  assert.deepEqual(collaborationToolInput("aun_self", {}), { action: "self" });
  assert.deepEqual(collaborationToolInput("aun_result", { requestId: "原请求", waitSeconds: 0 }), { action: "result", requestId: "原请求", waitSeconds: 0 });
});

test("协作原生工具拒绝未知工具、缺失业务参数和无关字段", () => {
  assert.throws(() => collaborationToolInput("unknown", {}), /未知协作工具/);
  assert.throws(() => collaborationToolInput("aun_self", { sessionId: "无关字段" }), /参数/);
  assert.throws(() => collaborationToolInput("aun_call", {}), /参数/);
  assert.throws(() => collaborationToolInput("aun_discover", { providerAid: "agent", windowSeconds: 31 }), /参数/);
});

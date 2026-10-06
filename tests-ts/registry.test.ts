import assert from "node:assert/strict";
import test from "node:test";
import { AgentError } from "../src-ts/agent";
import { AgentRegistry } from "../src-ts/registry";

test("registry dynamically creates registered agents", () => {
  const registry = new AgentRegistry();
  const agent = { name: "fake", send: async () => ({ text: "ok" }) };
  registry.register("fake", () => agent);
  assert.equal(registry.create("fake"), agent);
  assert.deepEqual(registry.names(), ["fake"]);
});

test("registry rejects duplicate and unknown agents", () => {
  const registry = new AgentRegistry();
  registry.register("fake", () => ({ name: "fake", send: async () => ({ text: "ok" }) }));
  assert.throws(() => registry.register("fake", () => ({ name: "fake", send: async () => ({ text: "ok" }) })), AgentError);
  assert.throws(() => registry.create("missing"), AgentError);
});

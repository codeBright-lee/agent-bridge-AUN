import assert from "node:assert/strict";
import test from "node:test";
import { RouteRegistry } from "../src-ts/route-registry";

test("route registry forwards ready plugin requests", async () => {
  const routes = new RouteRegistry();
  routes.register({ model: "demo", pluginId: "demo", status: () => "ready", handle: async (r) => ({ text: r.task + "!" }) });
  assert.deepEqual(await routes.handle("demo", { task: "hi" }), { text: "hi!" });
  assert.deepEqual(routes.list(), [{ model: "demo", pluginId: "demo" }]);
});

test("route registry returns structured unavailable error", async () => {
  const routes = new RouteRegistry();
  routes.register({ model: "demo", pluginId: "demo", status: () => "starting", handle: async () => ({ text: "no" }) });
  await assert.rejects(() => routes.handle("demo", { task: "hi" }), (error: any) => error.statusCode === 503 && error.code === "PLUGIN_NOT_READY");
});

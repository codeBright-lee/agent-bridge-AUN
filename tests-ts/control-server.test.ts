import assert from "node:assert/strict";
import test from "node:test";
import { ControlServer } from "../src-ts/control-server";

test("control server exposes health and plugin list", async () => {
  const manager = { list: () => [{ id: "demo", version: "1.0.0", displayName: "Demo", status: "ready", capabilities: [] }] } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const health = await fetch(`http://${address.host}:${address.port}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    const plugins = await fetch(`http://${address.host}:${address.port}/api/plugins`);
    assert.deepEqual(await plugins.json(), manager.list());
  } finally { await server.stop(); }
});

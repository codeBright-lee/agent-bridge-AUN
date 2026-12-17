import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";
import * as desktop from "../src-ts/plugins/desktop-launch";

test("千问保存后台分配的实际 CDP 端口，重载时直接复用", async t => {
  const root = await mkdtemp(join(tmpdir(), "qwenwork-port-"));
  let online = false;
  const connects: number[] = [];
  const client = QwenCdpClient.prototype;
  t.mock.method(client, "connect", async function (this: any) {
    connects.push(this.options.port);
    if (!online) throw new Error("ECONNREFUSED");
  });
  t.mock.method(client, "connected", () => online);
  t.mock.method(client, "close", () => {});
  t.mock.method(desktop, "findWindowsExecutable", async () => process.execPath);
  const recover = t.mock.fn(async (request: any) => {
    assert.equal(request.preferredPort, 19398);
    await request.beforeLaunch(19399);
    online = true;
    await request.connect();
  });
  const context = { dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, runtime: { ports: { qwenwork: 19398 } }, desktop: { recover, retain: async () => {} } } as any;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000 });
  try {
    await plugin.activate({ ...context, desktopStartup: "connect-only" });
    const originalScope = plugin.sessionHistory?.scope;
    assert.equal(originalScope, "qwenwork:cdp:19398");
    await (plugin as any).startDesktop((plugin as any).client);
    assert.equal((await plugin.health()).details?.cdpPort, 19399);
    assert.deepEqual(JSON.parse(await readFile(join(root, "desktop-cdp.json"), "utf8")), { preferredPort: 19398, port: 19399 });
    await plugin.deactivate("reload", { preserveDesktop: true });
    connects.length = 0;
    await plugin.activate({ ...context, desktopStartup: "connect-only" });
    assert.deepEqual(connects, [19399]);
    assert.equal((await plugin.health()).details?.cdpPort, 19399);
    assert.equal(recover.mock.callCount(), 1, "重载应复用实际端口，不重新启动桌面");
    assert.equal(plugin.sessionHistory?.scope, originalScope, "动态端口变化和重载不得改变历史会话授权范围");
  } finally {
    await plugin.deactivate("reload", { preserveDesktop: true });
    await rm(root, { recursive: true, force: true });
  }
});

for (const saved of [{ preferredPort: 19397, port: 19399 }, { preferredPort: 19398, port: 70000 }]) {
  test(`千问不复用已改变配置或无效的保存端口 ${JSON.stringify(saved)}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "qwenwork-saved-port-"));
    const observed: number[] = [];
    t.mock.method(QwenCdpClient.prototype, "connect", async function (this: any) { observed.push(this.options.port); });
    t.mock.method(QwenCdpClient.prototype, "connected", () => true);
    t.mock.method(QwenCdpClient.prototype, "close", () => {});
    const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000 });
    try {
      await writeFile(join(root, "desktop-cdp.json"), JSON.stringify(saved));
      await plugin.activate({ dataDir: root, config: {}, runtime: { ports: { qwenwork: 19398 } }, desktopStartup: "connect-only" } as any);
      assert.deepEqual(observed, [19398]);
    } finally { await plugin.deactivate("reload", { preserveDesktop: true }); await rm(root, { recursive: true, force: true }); }
  });
}

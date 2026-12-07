import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as desktop from "../src-ts/plugins/desktop-launch";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

test.beforeEach(t => { (t as import("node:test").TestContext).mock.method(desktop, "isWindowsExecutableRunning", async () => false); });

test("WorkBuddy 多层拒绝连接后更换端口，重载继续连接实际端口", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "workbuddy-port-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let online = true;
  const observed: number[] = [];
  const failure = new Error("CDP 连接失败", { cause: new TypeError("fetch failed", { cause: Object.assign(new Error("拒绝连接"), { code: "ECONNREFUSED" }) }) });
  t.mock.method(WorkbuddyCdpClient.prototype, "connect", async function(this: any) {
    observed.push(this.port);
    if (!online) throw failure;
  });
  t.mock.method(WorkbuddyCdpClient.prototype, "connected", () => online);
  t.mock.method(WorkbuddyCdpClient.prototype, "close", () => {});
  t.mock.method(desktop, "terminateWindowsDesktop", async () => []);
  const prepare = t.mock.method(desktop, "prepareDesktopPort", async (...args: any[]) => {
    assert.equal(args[1], 9229);
    assert.equal(args[4], true, "断线恢复必须明确跳过旧端口");
    return 19329;
  });
  t.mock.method(desktop, "launchManagedAndWait", async (...args: any[]) => {
    assert.deepEqual(args[1], ["--remote-debugging-port=19329"]);
    online = true;
    await args[2]();
  });
  const context = { dataDir, config: { transport: "cdp", dailyPoints: false, executablePath: process.execPath }, logger: { info() {}, warn() {}, error() {} } };
  const plugin = new WorkbuddyPlugin();
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await plugin.activate(context);
    online = false;
    await (plugin as any).reconnect();
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal((await plugin.health()).details?.port, 19329);
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, "desktop-cdp.json"), "utf8")), { preferredPort: 9229, port: 19329 });
    await plugin.deactivate("reload");
    observed.length = 0;
    await plugin.activate(context);
    assert.deepEqual(observed, [19329]);
    assert.equal(prepare.mock.callCount(), 1, "重载应直接复用新端口，不重新启动桌面");
  } finally {
    await plugin.deactivate("reload");
    Object.defineProperty(process, "platform", platform);
    await rm(dataDir, { recursive: true, force: true });
  }
});

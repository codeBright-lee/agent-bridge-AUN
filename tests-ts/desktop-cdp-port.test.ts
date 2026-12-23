import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as desktop from "../src-ts/plugins/desktop-launch";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";

for (const entry of [
  { name: "ChatGPT", create: () => new ChatgptPlugin(), client: ChatgptCdpClient.prototype },
  { name: "ZCode", create: () => new ZcodePlugin(), client: ZcodeCdpClient.prototype },
]) {
  test(`${entry.name} 修复 CDP 后保存实际端口，重载复用原端口并识别配置变化`, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), "desktop-cdp-port-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    let online = false;
    const observed: number[] = [];
    t.mock.method(entry.client, "connect", async function (this: any) {
      observed.push(this.port);
      if (!online) throw new TypeError("fetch failed", { cause: Object.assign(new Error("拒绝连接"), { code: "ECONNREFUSED" }) });
    });
    t.mock.method(entry.client, "connected", () => online);
    t.mock.method(entry.client, "close", () => {});
    t.mock.method(desktop, "findChatgptExecutable", async () => process.execPath);
    t.mock.method(desktop, "findWindowsExecutable", async () => process.execPath);
    t.mock.method(desktop, "terminateWindowsDesktop", async () => []);
    const prepare = t.mock.method(desktop, "prepareDesktopPort", async () => 19399);
    t.mock.method(desktop, "launchManagedAndWait", async (...args: any[]) => {
      assert.ok(args[1].includes("--remote-debugging-port=19399"));
      assert.ok(!args[1].some((arg: string) => arg.startsWith("--user-data-dir")));
      online = true;
      return args[2]();
    });
    const context = { dataDir, config: { cdpPort: 19398, localCdpPort: 19398, dailyPoints: false }, logger: { info() {}, warn() {}, error() {} } } as any;
    const plugin = entry.create();
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      await plugin.activate(context);
      assert.deepEqual(JSON.parse(await readFile(join(dataDir, "desktop-cdp.json"), "utf8")), { preferredPort: 19398, port: 19399 });
      await plugin.deactivate("reload", { preserveDesktop: true });
      observed.length = 0;
      await plugin.activate(context);
      assert.deepEqual(observed, [19399]);
      assert.equal(prepare.mock.callCount(), 1, "重载不得重复重启桌面");
      await plugin.deactivate("reload", { preserveDesktop: true });
      observed.length = 0;
      context.config.cdpPort = context.config.localCdpPort = 19400;
      await plugin.activate(context);
      assert.deepEqual(observed, [19400]);
      await plugin.deactivate("reload", { preserveDesktop: true });
      await writeFile(join(dataDir, "desktop-cdp.json"), JSON.stringify({ preferredPort: 19400, port: 70000 }));
      observed.length = 0;
      await plugin.activate(context);
      assert.deepEqual(observed, [19400], "无效端口不得覆盖配置");
    } finally {
      await plugin.deactivate("reload", { preserveDesktop: true });
      Object.defineProperty(process, "platform", { value: platform.value });
      await rm(dataDir, { recursive: true, force: true });
    }
  });
}

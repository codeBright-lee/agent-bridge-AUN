import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as desktop from "../src-ts/plugins/desktop-launch";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";
import { ChatgptPlugin } from "../src-ts/plugins/chatgpt";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";

test.beforeEach(t => { (t as import("node:test").TestContext).mock.method(desktop, "isWindowsExecutableRunning", async () => false); });

const cases = [
  { name: "豆包", create: () => new DoubaoPlugin(), client: DoubaoCdpClient.prototype },
  { name: "WorkBuddy", create: () => new WorkbuddyPlugin(), client: WorkbuddyCdpClient.prototype },
  { name: "千问办公", create: () => new QwenworkPlugin({ httpPort: 0 }), client: QwenCdpClient.prototype },
  { name: "ChatGPT", create: () => new ChatgptPlugin(), client: ChatgptCdpClient.prototype },
  { name: "ZCode", create: () => new ZcodePlugin(), client: ZcodeCdpClient.prototype },
];

for (const entry of cases) {
  for (const mode of ["connected", "restart", "nested", "occupied", "unknown-owner", "disabled", "cleanup-failed"] as const) {
    const labels = { connected: "保留已连接实例并清理重复桌面", restart: "先清理旧实例再使用新端口启动", nested: "识别三层拒绝连接并使用实际分配端口启动", occupied: "端口返回无关服务错误时清理旧实例并换端口启动", "unknown-owner": "端口归属不明时不重启有效桌面", disabled: "禁用自动启动时不清理桌面", "cleanup-failed": "旧实例清理失败时不再启动第二个桌面" };
    test(`${entry.name}${labels[mode]}`, async t => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const dataDir = await mkdtemp(join(tmpdir(), "desktop-single-instance-"));
      await mkdir(join(dataDir, "desktop-profile"));
      await writeFile(join(dataDir, "desktop-profile", "Local State"), "保留原有登录状态");
      const calls: unknown[][] = [];
      let connected = mode !== "restart" && mode !== "nested" && mode !== "occupied" && mode !== "cleanup-failed";
      t.mock.method(entry.client, "connect", async () => {
        if (!connected && mode === "nested") throw new Error("CDP 连接失败", { cause: new TypeError("fetch failed", { cause: Object.assign(new Error("拒绝连接"), { code: "ECONNREFUSED" }) }) });
        if (!connected && mode === "occupied") throw new Error(`${entry.name === "豆包" ? "豆包" : entry.name === "ZCode" ? "ZCode" : entry.name} CDP /json HTTP 404`);
        if (!connected) throw Object.assign(new Error("端口拒绝连接"), { code: "ECONNREFUSED" });
      });
      t.mock.method(entry.client, "connected", () => connected);
      t.mock.method(entry.client, "close", () => {});
      const setPort = t.mock.method(entry.client, "setPort", () => {});
      t.mock.method(desktop, "findWindowsExecutable", async () => process.execPath);
      t.mock.method(desktop, "findChatgptExecutable", async () => process.execPath);
      t.mock.method(desktop, "prepareDesktopPort", async () => {
        calls.push(["prepare"]);
        if (mode === "cleanup-failed") throw new Error("旧桌面无法退出");
        return 19399;
      });
      t.mock.method(desktop, "terminateWindowsDesktop", async (path: string, port?: number) => {
        calls.push(["cleanup", path, port]);
        if (mode === "unknown-owner") throw new Error("无法确认有效 CDP 对应的桌面进程树");
        return [];
      });
      for (const method of ["launchAndWait", "launchManagedAndWait"] as const) {
        t.mock.method(desktop, method, async (...args: any[]) => {
          calls.push(["launch", args[0], args[1]]);
          assert.ok(!(args[1] as string[]).some(argument => argument.startsWith("--user-data-dir=")), "沿用客户端原目录");
          connected = true;
          await args[2]();
        });
      }
      Object.defineProperty(process, "platform", { value: "win32" });
      const plugin = entry.create();
      try {
        const activation = plugin.activate({ config: { executablePath: process.execPath, cdpPort: 19398, localCdpPort: 19398, dailyPoints: false, transport: "cdp", autoStart: mode !== "disabled" }, dataDir, logger: { info() {}, warn() {}, error() {} } } as any);
        if (mode === "unknown-owner" || mode === "cleanup-failed") {
          if (entry.name === "千问办公" && mode === "cleanup-failed") {
            await activation;
            assert.equal((await (plugin as any).health()).status, "degraded");
          } else await assert.rejects(activation, mode === "unknown-owner" ? /无法确认有效 CDP/ : /旧桌面无法退出/);
        }
        else await activation;
        assert.deepEqual((await readdir(dataDir)).filter(name => /desktop|mab-copy/.test(name) && name !== "desktop-cdp.json"), ["desktop-profile"]);
        assert.equal(await readFile(join(dataDir, "desktop-profile", "Local State"), "utf8"), "保留原有登录状态");
        if (mode === "restart" || mode === "nested" || mode === "occupied") {
          assert.deepEqual(calls.map(call => call[0]), ["prepare", "launch", "cleanup"]);
          assert.equal(calls[1][1], process.execPath);
          assert.ok((calls[1][2] as string[]).includes("--remote-debugging-port=19399"));
          assert.deepEqual(setPort.mock.calls.map(call => call.arguments), [[19399]]);
          assert.deepEqual(calls[2], ["cleanup", process.execPath, 19399]);
        } else if (mode === "disabled") assert.deepEqual(calls, []);
        else if (mode === "cleanup-failed") assert.deepEqual(calls, [["prepare"]]);
        else assert.deepEqual(calls, [["cleanup", process.execPath, 19398]]);
      } finally {
        await plugin.deactivate("stop");
        Object.defineProperty(process, "platform", platform);
        await rm(dataDir, { recursive: true, force: true });
      }
    });
  }
}

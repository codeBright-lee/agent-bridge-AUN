import assert from "node:assert/strict";
import test from "node:test";
import fs = require("node:fs");
import childProcess = require("node:child_process");
import * as desktop from "../src-ts/plugins/desktop-launch";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";
import { WorkbuddyPlugin } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";
import { ChatgptPlugin, ChatgptCdpClient } from "../src-ts/plugins/chatgpt";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { ZcodeCdpClient } from "../src-ts/plugins/zcode/cdp-client";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { resolveDshPaths } from "../src-ts/dsh-paths";

const entries = [
  { name: "千问办公", executable: "QwenWorkCN.exe", create: () => new QwenworkPlugin(), client: QwenCdpClient.prototype },
  { name: "WorkBuddy", executable: "WorkBuddy.exe", create: () => new WorkbuddyPlugin(), client: WorkbuddyCdpClient.prototype },
  { name: "豆包", executable: "Doubao.exe", create: () => new DoubaoPlugin(), client: DoubaoCdpClient.prototype },
  { name: "ChatGPT", executable: "ChatGPT", create: () => new ChatgptPlugin(), client: ChatgptCdpClient.prototype },
  { name: "ZCode", executable: "ZCode.exe", create: () => new ZcodePlugin(), client: ZcodeCdpClient.prototype },
];

for (const entry of entries) test(`${entry.name} 缺少桌面程序时返回可供升级流程识别的错误码`, async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const refused = Object.assign(new Error("端口拒绝连接"), { code: "ECONNREFUSED" });
  t.mock.method(entry.client, "connect", async () => { throw refused; });
  t.mock.method(entry.client, "close", () => {});
  t.mock.method(desktop, "findWindowsExecutable", async () => undefined);
  t.mock.method(desktop, "findChatgptExecutable", async () => undefined);
  t.mock.method(fs, "existsSync", () => false);
  const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("缺少程序时不应启动子进程"); });
  const terminate = t.mock.method(desktop, "terminateWindowsDesktop", async () => []);
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = entry.create();
  try {
    await assert.rejects(plugin.activate({ config: { transport: "cdp", dailyPoints: false }, logger: { info() {}, warn() {}, error() {} } } as any), error => {
      assert.equal((error as NodeJS.ErrnoException).code, "DESKTOP_EXECUTABLE_NOT_FOUND");
      assert.ok((error as Error).message.includes(entry.executable));
      return true;
    });
    assert.equal(spawn.mock.callCount(), 0);
    assert.equal(terminate.mock.callCount(), 0);
  } finally {
    await plugin.deactivate("reload", { preserveDesktop: true });
    Object.defineProperty(process, "platform", platform);
  }
});

test("DSH 桌面和 CLI 路径缺失使用相同的程序缺失错误码", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.mock.method(desktop, "findWindowsExecutable", async () => undefined);
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshPlugin();
  try {
    await assert.rejects((plugin as any).startDesktop(new Error("端口拒绝连接")), { code: "DESKTOP_EXECUTABLE_NOT_FOUND" });
    await assert.rejects(resolveDshPaths("bridge.js"), { code: "DESKTOP_EXECUTABLE_NOT_FOUND" });
  } finally { Object.defineProperty(process, "platform", platform); }
});

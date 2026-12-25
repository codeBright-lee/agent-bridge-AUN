import assert from "node:assert/strict";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const desktopPackages = ["doubao", "qwenwork", "workbuddy", "zcode", "chatgpt", "dsh", "dsh-chrome"];
const toolFiles = ["node/common.js", "node/automatic.js", "node/desktop-tasks.js", "node/windows.js", "node/desktop-process.js", "windows-host.exe"];

test("独立桌面包携带交互工具并在旧宿主中加载、清理子进程环境", async () => {
  for (const id of desktopPackages) {
    for (const file of toolFiles) {
      await access(join("packages", id, "dist", "agent-bridge-install", file));
      assert.deepEqual(await readFile(join("plugins", id, "dist", "agent-bridge-install", file)), await readFile(join("packages", id, "dist", "agent-bridge-install", file)));
    }
    await assert.rejects(access(join("packages", id, "dist", "agent-bridge-install", "node", "entry.js")), { code: "ENOENT" });
  }
  assert.deepEqual(await readFile(join("packages", "workbuddy", "dist", "agent-bridge-install", "windows-host.exe")), await readFile("installer/native/windows-host.exe"));

  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-launch-package-"));
  const oldInstall = join(root, "old-install"), oldTools = join(oldInstall, "app", "dist", "agent-bridge-install"), state = join(root, "state"), capture = join(root, "environment.json"), oldUsed = join(root, "old-helper-used");
  const previousArgv = process.argv[1], previousRoot = process.env.AGENT_BRIDGE_INSTALL_ROOT, previousState = process.env.AGENT_BRIDGE_STATE_DIR;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    await mkdir(join(oldTools, "node"), { recursive: true });
    await mkdir(join(oldInstall, "runtime"), { recursive: true });
    await copyFile(process.execPath, join(oldInstall, "runtime", "node.exe"));
    await writeFile(join(oldTools, "windows-host.exe"), "旧宿主辅助程序");
    await writeFile(join(oldTools, "node", "common.js"), `exports.paths = install => ({install,state:${JSON.stringify(state)},node:process.execPath,host:install+'/windows-host.exe'});`);
    await writeFile(join(oldTools, "node", "desktop-process.js"), `exports.launchDesktopProcess = async () => { require('node:fs').writeFileSync(${JSON.stringify(oldUsed)}, 'used'); throw new Error('旧宿主交互工具被加载'); };`);
    process.argv[1] = join(oldInstall, "app", "dist", "src-ts", "cli.js");
    process.env.AGENT_BRIDGE_INSTALL_ROOT = oldInstall;
    process.env.AGENT_BRIDGE_STATE_DIR = state;
    Object.defineProperty(process, "platform", { value: "linux" });
    const desktop = require(resolve("packages/workbuddy/dist/src-ts/plugins/desktop-launch.js")) as typeof import("../src-ts/plugins/desktop-launch");
    const script = `require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify({removed:process.env.DESKTOP_PACKAGE_REMOVED ?? null, kept:process.env.DESKTOP_PACKAGE_KEPT ?? null}));`;
    await desktop.launchWindowsDesktopInteractive(process.execPath, ["-e", script], { DESKTOP_PACKAGE_REMOVED: "must-be-removed", DESKTOP_PACKAGE_KEPT: "must-remain" }, ["DESKTOP_PACKAGE_REMOVED"]);
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await access(capture); break; } catch { await delay(20); }
    }
    assert.deepEqual(JSON.parse(await readFile(capture, "utf8")), { removed: null, kept: "must-remain" });
    await assert.rejects(access(oldUsed), { code: "ENOENT" });
  } finally {
    Object.defineProperty(process, "platform", platform);
    process.argv[1] = previousArgv;
    if (previousRoot === undefined) delete process.env.AGENT_BRIDGE_INSTALL_ROOT; else process.env.AGENT_BRIDGE_INSTALL_ROOT = previousRoot;
    if (previousState === undefined) delete process.env.AGENT_BRIDGE_STATE_DIR; else process.env.AGENT_BRIDGE_STATE_DIR = previousState;
    await rm(root, { recursive: true, force: true });
  }
});

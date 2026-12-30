import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("aba 安装和卸载命令直接进入包内安装器入口", async () => {
  const state = await mkdtemp(join(tmpdir(), "aba-installer-cli-"));
  try {
    for (const operation of ["install", "uninstall"]) {
      const result = await runCli([operation, "--help"], { AGENT_BRIDGE_STATE_DIR: state });
      assert.equal(result.code, 0, `${operation}: ${result.stderr}`);
      assert.match(result.stdout, /用法/);
      assert.match(result.stdout, new RegExp(`aba ${operation}`));
      assert.doesNotMatch(result.stdout, /scripts[\\/](?:install|uninstall)\.cjs/);
    }
    for (const operation of ["install", "uninstall"]) {
      const result = await runCli([operation, "--unknown"], { AGENT_BRIDGE_STATE_DIR: state });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /不支持/);
    }
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("主 CLI 卸载复用包内扫描器、保留选项与真实退出码", async t => {
  const { npmUninstallMain } = require("../installer/node/npm-install");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const windir = process.env.WINDIR, exitCode = process.exitCode;
  const calls: Array<{ file: string; args: string[] }> = [];
  let result = 3010;
  t.mock.method(require("node:child_process"), "spawn", (file: string, args: string[]) => {
    calls.push({ file, args });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", result));
    return child;
  });
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.WINDIR = "Windows目录";
    await npmUninstallMain("包内维护目录", ["--preview"]);
    assert.equal(process.exitCode, 3010);
    assert.equal(calls[0].args.at(-1), "-Preview");
    result = 0;
    await npmUninstallMain("包内维护目录", ["--remove-data=1", "--remove-bindings=1"]);
    assert.equal(process.exitCode, 0);
    assert.deepEqual(calls[1], { file: join("Windows目录", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join("包内维护目录", "uninstall.ps1"), "-NodeExecutable", process.execPath, "-RemoveUserData", "-RemoveBindings"] });
    await assert.rejects(npmUninstallMain("包内维护目录", ["--unknown"]), /不支持/);
    assert.equal(calls.length, 2);
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (windir === undefined) delete process.env.WINDIR; else process.env.WINDIR = windir;
    process.exitCode = exitCode;
    t.mock.restoreAll();
  }
});

function runCli(args: string[], extraEnv: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), ...args], { env: { ...process.env, ...extraEnv } });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
  child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
  return new Promise((resolveResult, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolveResult({ code, stdout, stderr }));
  });
}

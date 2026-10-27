import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isDaemonCommand } from "../src-ts/daemon-process";

const cli = "C:\\Users\\molian\\AppData\\Roaming\\npm\\node_modules\\mu-agent-bridge\\dist\\src-ts\\cli.js";

test("识别同一安装的全部旧 daemon，兼容 Windows 路径与引号", () => {
  assert.equal(isDaemonCommand(`"C:\\Program Files\\nodejs\\node.exe" ${cli.replaceAll("\\", "/")} start`, cli), true);
  assert.equal(isDaemonCommand(`node.exe "${cli}" --serve`, cli), true);
  assert.equal(isDaemonCommand(`node.exe "${cli.replaceAll("\\", "\\\\")}" start`, cli), true);
});

test("清理进程时保留 CLI 操作、其他安装及普通 Node 程序", () => {
  for (const args of ["restart", "stop", "update", "status"]) assert.equal(isDaemonCommand(`node.exe "${cli}" ${args}`, cli), false);
  assert.equal(isDaemonCommand('node.exe C:\\other\\cli.js start', cli), false);
  assert.equal(isDaemonCommand(`node.exe -e "${cli} start"`, cli), false);
  assert.equal(isDaemonCommand(`node.exe "${cli}.backup" start`, cli), false);
});

test("插件更新一直等待时，本地 API 和 AUN 仍已就绪", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
  // Windows 的真实进程清理另行验证，避免测试误结束同路径下的用户后台。
  const root = await mkdtemp(join(tmpdir(), "mab-startup-"));
  const plugin = join(root, "plugins", "aun");
  const state = join(root, "state");
  const preload = join(root, "hold-updates.cjs");
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "plugin.json"), JSON.stringify({ id: "aun", version: "1.0.0", type: "channel", entry: "index.cjs", apiVersion: "1", capabilities: [] }));
    await writeFile(join(plugin, "index.cjs"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");
    await writeFile(preload, `require(${JSON.stringify(resolve(__dirname, "../src-ts/plugin-manager.js"))}).PluginManager.prototype.checkPackageUpdates=async()=>{console.log('UPDATE_BLOCKED');return new Promise(()=>{});};`);
    child = spawn(process.execPath, ["--require", preload, resolve(__dirname, "../src-ts/cli.js"), "start"], {
      env: { ...process.env, AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: join(root, "plugins"), AGENT_BRIDGE_HOST: "127.0.0.1", AGENT_BRIDGE_PORT: "0", AGENT_BRIDGE_TOKEN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stderr!.on("data", chunk => { output += chunk; });
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(() => reject(new Error(`未进入更新检查：${output}`)), 5000);
      child!.stdout!.on("data", chunk => {
        output += chunk;
        if (output.includes("UPDATE_BLOCKED")) { clearTimeout(timer); done(); }
      });
      child!.once("error", error => { clearTimeout(timer); reject(error); });
      child!.once("exit", code => { clearTimeout(timer); reject(new Error(`后台提前退出：${code}，${output}`)); });
    });
    const address = JSON.parse(await readFile(join(state, "daemon-address.json"), "utf8"));
    assert.equal(address.pid, child.pid);
    const response = await fetch(`http://127.0.0.1:${address.port}/api/plugins`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    const plugins = (await response.json()).plugins;
    assert.equal(plugins.find((entry: { id: string }) => entry.id === "aun")?.status, "ready");
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("同一安装的符号链接路径也能识别，避免自动更新留下重复 daemon", { skip: process.platform === "win32" }, async () => {
  const { symlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "mab-alias-"));
  try {
    const actual = join(root, "actual");
    const alias = join(root, "alias");
    await mkdir(actual);
    await writeFile(join(actual, "cli.js"), "");
    await symlink(actual, alias, "dir");
    assert.equal(isDaemonCommand(`node "${join(alias, "cli.js")}" start`, join(actual, "cli.js")), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

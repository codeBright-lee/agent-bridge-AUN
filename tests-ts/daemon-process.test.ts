import assert from "node:assert/strict";
import test from "node:test";
import { isDaemonCommand } from "../src-ts/daemon-process";

const cli = "C:\\Users\\molian\\AppData\\Roaming\\npm\\node_modules\\mu-agent-bridge\\dist\\src-ts\\cli.js";

test("识别同一安装的全部旧 daemon，兼容 Windows 路径与引号", () => {
  assert.equal(isDaemonCommand(`"C:\\Program Files\\nodejs\\node.exe" ${cli.replaceAll("\\", "/")} start`, cli), true);
  assert.equal(isDaemonCommand(`node.exe "${cli}" --serve`, cli), true);
});

test("清理进程时保留 CLI 操作、其他安装及普通 Node 程序", () => {
  for (const args of ["restart", "stop", "update", "status"]) assert.equal(isDaemonCommand(`node.exe "${cli}" ${args}`, cli), false);
  assert.equal(isDaemonCommand('node.exe C:\\other\\cli.js start', cli), false);
  assert.equal(isDaemonCommand(`node.exe -e "${cli} start"`, cli), false);
  assert.equal(isDaemonCommand(`node.exe "${cli}.backup" start`, cli), false);
});

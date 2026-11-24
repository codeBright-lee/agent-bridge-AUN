import assert from "node:assert/strict";
import test from "node:test";
import childProcess = require("node:child_process");
import { promisify } from "node:util";

test("Windows 终端快照跳过枚举后恰好退出的进程", { skip: process.platform !== "win32" }, async t => {
  const launch = promisify(childProcess.execFile);
  let executed = false;
  const intercepted = Object.assign(() => { throw new Error("应通过异步接口调用"); }, {
    [promisify.custom]: async (file: string, args: string[], options: childProcess.ExecFileOptions) => {
      executed = true;
      const index = args.indexOf("-EncodedCommand");
      assert.ok(index >= 0);
      const script = Buffer.from(args[index + 1], "base64").toString("utf16le");
      // 在真实 PowerShell 中重现 CIM 已返回、查询归属时进程刚好退出。
      const disappearing = "function Get-CimInstance { [pscustomobject]@{ProcessId=123;CommandLine='已退出'} };function Invoke-CimMethod { throw '测试进程已退出' };";
      const next = [...args]; next[index + 1] = Buffer.from(disappearing + script, "utf16le").toString("base64");
      return launch(file, next, options);
    },
  });
  const original = childProcess.execFile;
  childProcess.execFile = intercepted as any;
  t.after(() => { childProcess.execFile = original; });
  const { codexTerminalProcesses } = require("../src-ts/plugins/codex-tunnel/terminal-process");
  assert.deepEqual(await codexTerminalProcesses("unused-test-socket"), []);
  assert.equal(executed, true, "必须在真实 PowerShell 执行注入的进程退出竞态");
});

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
      const disappearing = "function Get-CimInstance { [pscustomobject]@{ProcessId=123;Name='node.exe';CommandLine='node codex.js --remote unix://unused-test-socket resume gone'} };function Invoke-CimMethod { throw '测试进程已退出' };";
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

test("无关 Windows 进程的归属查询不能阻塞 Codex 终端检测", { skip: process.platform !== "win32" }, async t => {
  const launch = promisify(childProcess.execFile);
  const original = childProcess.execFile;
  childProcess.execFile = Object.assign(() => { throw new Error("应使用异步接口"); }, {
    [promisify.custom]: async (file: string, args: string[], options: childProcess.ExecFileOptions) => {
      const index = args.indexOf("-EncodedCommand"), next = [...args];
      const script = Buffer.from(args[index + 1], "base64").toString("utf16le");
      const unrelated = "function Get-CimInstance { [pscustomobject]@{ProcessId=123;Name='node.exe';CommandLine='node unrelated.js'} };function Invoke-CimMethod { Start-Sleep -Seconds 5; throw '无关进程不应查询归属' };";
      next[index + 1] = Buffer.from(unrelated + script, "utf16le").toString("base64");
      return launch(file, next, { ...options, timeout: 3000 });
    },
  }) as any;
  t.after(() => { childProcess.execFile = original; });
  const modulePath = require.resolve("../src-ts/plugins/codex-tunnel/terminal-process");
  delete require.cache[modulePath];
  const { codexTerminalProcesses } = require(modulePath);
  assert.deepEqual(await codexTerminalProcesses("unused-test-socket"), []);
});

test("Windows 大量候选终端仍能及时核验当前用户归属", { skip: process.platform !== "win32" }, async t => {
  const launch = promisify(childProcess.execFile), original = childProcess.execFile;
  childProcess.execFile = Object.assign(() => { throw new Error("应使用异步接口"); }, {
    [promisify.custom]: async (file: string, args: string[], options: childProcess.ExecFileOptions) => {
      const index = args.indexOf("-EncodedCommand"), next = [...args];
      const script = Buffer.from(args[index + 1], "base64").toString("utf16le");
      // 使用真实当前进程核验 SID；重复快照模拟大量终端，不启动额外进程。
      const candidates = `function Get-CimInstance { 1..100|ForEach-Object{[pscustomobject]@{ProcessId=${process.pid};Name='node.exe';CommandLine='node codex.js --remote unix://unused-test-socket resume candidate'}} };function Invoke-CimMethod { CimCmdlets\\Invoke-CimMethod -InputObject (CimCmdlets\\Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}') -MethodName GetOwnerSid };`;
      next[index + 1] = Buffer.from(candidates + script, "utf16le").toString("base64");
      return launch(file, next, { ...options, timeout: 3000 });
    },
  }) as any;
  t.after(() => { childProcess.execFile = original; });
  const modulePath = require.resolve("../src-ts/plugins/codex-tunnel/terminal-process"); delete require.cache[modulePath];
  const { codexTerminalProcesses } = require(modulePath);
  const rows = await codexTerminalProcesses("unused-test-socket");
  assert.equal(rows.length, 100);
  assert.ok(rows.every((row: { pid: number; memoryBytes: number }) => row.pid === process.pid && row.memoryBytes > 0));
});

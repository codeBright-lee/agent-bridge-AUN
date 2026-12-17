// .246 真机恢复验收：仅在 DSH 空闲且无草稿、附件时重启；测试后恢复原 CDP 端口，不发送消息。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { createServer } = require("node:http");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const candidate = resolve(process.argv[2]), root = resolve(process.argv[3]);
const { DesktopProcessManager } = require(join(candidate, "dist/src-ts/desktop-process-manager.js"));
const { recoverDesktop } = require(join(candidate, "dist/src-ts/plugins/desktop-runtime.js"));
const desktop = require(join(candidate, "dist/src-ts/plugins/desktop-launch.js"));
const { DshCdpClient } = require(join(candidate, "dist/src-ts/plugins/dsh/cdp-client.js"));
const report = { sourceCommit: process.argv[4], ok: false, checks: [] };
let original, touched = false, rootCreated = false, client, occupied;

async function online(path, method = "GET") {
  const token = (await fs.readFile(join(process.env.USERPROFILE, ".agent-bridge/token.txt"), "utf8")).trim();
  const response = await fetch(`http://127.0.0.1:26107${path}`, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  assert.equal(response.status, 200, `在线接口失败：${path}`);
  return response.json();
}

async function powershell(script) {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ErrorActionPreference='Stop';" + script, "utf16le").toString("base64")], { windowsHide: true, timeout: 15_000 });
  return stdout.trim();
}

async function idle() {
  const state = await client.state();
  assert.equal(state.busy, false, "DSH 正在执行任务，停止验收");
  assert.equal(state.editorText, "", "DSH 有草稿，停止验收");
  assert.equal(state.pendingAttachments.length, 0, "DSH 有待发送附件，停止验收");
  assert.equal(await client.question(state.sessionId), null, "DSH 有待确认交互，停止验收");
  return state.sessionId;
}

async function main() {
  await fs.mkdir(root);
  rootCreated = true;
  process.chdir(root);
  const health = await online("/api/plugins/dsh/health");
  assert.equal(health.status, "ready");
  const port = health.details?.port;
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const config = await online("/api/plugins/dsh/config");
  assert.equal(typeof config.executablePath, "string");
  const executable = config.executablePath;
  const processes = JSON.parse(await powershell(`$target='${executable.replaceAll("'", "''")}';$all=@(Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -ieq $target});$ids=@($all.ProcessId);ConvertTo-Json -Compress -InputObject @($all|Where-Object {$ids -notcontains $_.ParentProcessId}|Select-Object ProcessId,CommandLine)`));
  assert.equal(processes.length, 1, "必须只有一个同路径 DSH 主进程");
  const command = processes[0].CommandLine;
  const args = command.slice(command.indexOf('"', 1) + 1).trim().split(/\s+/);
  assert.deepEqual(args, ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`], "存在额外启动参数，停止验收以保留原设置");
  client = new DshCdpClient({ port, connectionTimeoutMs: 10_000 });
  await client.connect();
  const session = await idle();
  original = { executable, port, args, pid: processes[0].ProcessId, session };
  await fs.writeFile(join(root, "before.json"), JSON.stringify(original, null, 2));
  report.checks.push("真实 DSH 空闲、无草稿、附件和待确认交互");
  await idle();
  client.close();
  touched = true;
  await desktop.terminateWindowsDesktop(executable);
  await desktop.launchManagedAndWait(executable, [], async () => {
    assert.equal(await desktop.isWindowsExecutableRunning(executable), true);
  }, 30_000, () => {});
  await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }));
  report.checks.push("真实 DSH 不带调试参数运行，原 CDP 端口不再监听");
  occupied = createServer((_request, response) => { response.writeHead(404); response.end(); });
  await new Promise((done, reject) => { occupied.once("error", reject); occupied.listen(0, "127.0.0.1", done); });
  const blockedPort = occupied.address().port;
  let actualPort;
  const host = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  client.setPort(blockedPort);
  await host.recover({
    executable, preferredPort: blockedPort, args: value => ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${value}`],
    beforeLaunch: value => { actualPort = value; client.setPort(value); },
    connect: () => client.connect(), timeoutMs: 30_000, onProcess() {},
  });
  assert.notEqual(actualPort, blockedPort);
  assert.equal(occupied.listening, true, "不得结束占用首选端口的其它服务");
  assert.equal(client.connected(), true);
  assert.equal(await idle(), session, "恢复后应保留原生会话");
  const version = await fetch(`http://127.0.0.1:${actualPort}/json/version`, { signal: AbortSignal.timeout(5000) }).then(response => response.json());
  assert.ok(version.webSocketDebuggerUrl);
  report.ports = { original: port, blocked: blockedPort, allocated: actualPort };
  report.checks.push("后台清理无 CDP 的旧实例，避开被占用端口并连接真实 CDP，原生会话保留");
}

main().catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  client?.close();
  if (occupied) await new Promise(done => occupied.close(done));
  if (touched) {
    try {
      client = new DshCdpClient({ port: original.port, connectionTimeoutMs: 10_000 });
      await recoverDesktop({ executable: original.executable, preferredPort: original.port, forceRestart: true, args: () => original.args,
        beforeLaunch: port => assert.equal(port, original.port, "原端口被占用，无法原样恢复"),
        connect: () => client.connect(), timeoutMs: 30_000, onProcess() {} });
      assert.equal(await idle(), original.session);
      const script = `$p=Get-Process -Id ${original.pid} -ErrorAction SilentlyContinue;if($p){'old'}else{'replaced'}`;
      assert.equal(await powershell(script), "replaced");
      if ((await online("/api/plugins/dsh/health")).status !== "ready") await online("/api/plugins/dsh/start", "POST");
      assert.equal((await online("/api/plugins/dsh/health")).status, "ready", "在线后台必须重新连接原端口");
      report.checks.push("已恢复原桌面参数和 CDP 端口，原生会话仍在且旧实例已退出");
      report.checks.push("在线后台 DSH 健康状态已恢复为 ready");
    } catch (error) { report.restoreError = error.stack; process.exitCode = 1; }
    finally { client?.close(); }
  }
  report.ok = !report.error && !report.restoreError;
  if (rootCreated) await fs.writeFile(join(root, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
});

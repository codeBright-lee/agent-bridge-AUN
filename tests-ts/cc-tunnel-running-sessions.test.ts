import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { ClaudeRunningSessionBridge, type ClaudeInteractiveSession, type ClaudeRunningSessionRuntime } from "../src-ts/plugins/cc-tunnel/running-sessions";

const fixtureRoot = process.env.TMPDIR || tmpdir();
const sessionId = "11111111-1111-4111-8111-111111111111";
const keyHash = "a".repeat(64);
const token = "b".repeat(32);

test("Windows 实际进程创建时间与 Claude 登记的 FILETIME 完全一致", { skip: process.platform !== "win32" }, async () => {
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::Write((Get-Process -Id ${process.pid}).StartTime.ToFileTimeUtc().ToString())`], { encoding: "utf8", windowsHide: true });
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-filetime-"));
  const project = join(root, "project"), config = join(root, "claude"), sessions = join(config, "sessions");
  await mkdir(project); await mkdir(sessions, { recursive: true });
  try {
    await writeFile(join(sessions, process.pid + ".json"), JSON.stringify({ pid: process.pid, sessionId, cwd: project, kind: "interactive", entrypoint: "cli", status: "idle", procStart: stdout.trim(), messagingSocketPath: "\\\\.\\pipe\\cc-tunnel-filetime", version: "2.1.319" }));
    const bridge = new ClaudeRunningSessionBridge(config, [project]);
    assert.equal((await bridge.select(sessionId)).procStart, stdout.trim());
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function listen(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(socket: string) {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-running-"));
  const project = join(root, "project");
  const config = join(root, "claude");
  const sessions = join(config, "sessions");
  await mkdir(project);
  await mkdir(sessions, { recursive: true });
  const starts = new Map<number, string>([[7123, "start-1"]]);
  const bridge = new ClaudeRunningSessionBridge(config, [project], {
    platform: "linux",
    processStart: async pid => starts.get(pid),
  });
  const writeSession = async (pid: number, id: string, procStart: string, sessionSocket = socket, cwd = project, overrides: Record<string, unknown> = {}) => {
    await writeFile(join(sessions, pid + ".json"), JSON.stringify({
      pid, sessionId: id, cwd, status: "idle", kind: "interactive", entrypoint: "cli",
      messagingSocketPath: sessionSocket, procStart, version: "2.1.319", ...overrides,
    }));
    const tokenPath = join(sessions, pid + "." + keyHash + ".key");
    await writeFile(tokenPath, JSON.stringify({ peerToken: token, procStart }));
    await chmod(tokenPath, 0o600);
  };
  return { root, project, config, sessions, bridge, starts, writeSession };
}

async function closingFixture(status = "idle") {
  const socket = "\\\\.\\pipe\\claude-close-test";
  const f = await fixture(socket);
  const closed: ClaudeInteractiveSession[] = [];
  const runtime: ClaudeRunningSessionRuntime = {
    platform: "win32",
    processStart: async pid => f.starts.get(pid),
    closeProcess: async expected => { closed.push(expected); f.starts.delete(expected.pid); },
  };
  const bridge = new ClaudeRunningSessionBridge(f.config, [f.project], runtime);
  await f.writeSession(7123, sessionId, "start-1", socket, f.project, { status });
  return { ...f, bridge, runtime, closed, socket };
}

test("活动时间采纳会话毫秒时间，并回退到有效的状态更新时间", async () => {
  const f = await closingFixture();
  try {
    for (const [times, expected] of [
      [{ updatedAt: 1795422528269, statusUpdatedAt: 1795422528270 }, "2026-11-23T08:28:48.269Z"],
      [{ statusUpdatedAt: 1795422528269 }, "2026-11-23T08:28:48.269Z"],
      [{ updatedAt: "无效时间", statusUpdatedAt: 1795422528269 }, "2026-11-23T08:28:48.269Z"],
      [{ updatedAt: 0 }, "1970-01-01T00:00:00.000Z"],
      [{ updatedAt: 9e15, statusUpdatedAt: null }, undefined],
      [{ updatedAt: "1795422528269" }, undefined],
      [{}, undefined],
    ] as const) {
      await f.writeSession(7123, sessionId, "start-1", f.socket, f.project, times);
      const active = await f.bridge.select(sessionId);
      assert.equal(active.updatedAt, expected);
      if (expected === undefined) assert.equal(Object.hasOwn(active, "updatedAt"), false);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭空闲会话只向完全匹配的 Claude 进程提交一次退出", async () => {
  const f = await closingFixture();
  try {
    f.starts.set(7124, "other-start");
    const expected = await f.bridge.select(sessionId);
    await f.bridge.close(expected, false);
    assert.deepEqual(f.closed, [expected]);
    assert.equal(f.starts.get(7124), "other-start");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

for (const status of ["running", "unknown"]) {
  test(`普通关闭拒绝 ${status} 状态，强制关闭仍验证目标实例`, async () => {
    const f = await closingFixture(status);
    try {
      const expected = await f.bridge.select(sessionId);
      await assert.rejects(f.bridge.close(expected, false), /空闲|idle/);
      assert.equal(f.closed.length, 0);
      await f.bridge.close(expected, true);
      assert.equal(f.closed.length, 1);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}

test("关闭按重新读取的状态拒绝已从空闲转为忙碌的会话", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    await f.writeSession(7123, sessionId, "start-1", f.socket, f.project, { status: "running" });
    await assert.rejects(f.bridge.close(expected, false), /空闲|idle/);
    assert.equal(f.closed.length, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭拒绝进程身份中的任一字段变化", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    for (const change of [{ pid: 7124 }, { procStart: "new-start" }, { socket: "\\\\.\\pipe\\changed" },
      { cwd: join(f.root, "other") }, { entrypoint: "other" }, { kind: "other" },
      { sessionId: "22222222-2222-4222-8222-222222222222" }]) {
      await assert.rejects(f.bridge.close({ ...expected, ...change }, true), /实例已变化|没有正在运行/);
    }
    assert.equal(f.closed.length, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭前额外读取真实启动时间，拒绝检查过程中重用的 PID", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    let reads = 0;
    f.runtime.processStart = async () => ++reads === 1 ? "start-1" : "reused-start";
    await assert.rejects(f.bridge.close(expected, true), /实例已变化/);
    assert.equal(reads, 2);
    assert.equal(f.closed.length, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭前进程已退出的竞态直接确认退出，不再发出关闭", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    let reads = 0;
    f.runtime.processStart = async () => ++reads === 1 ? "start-1" : undefined;
    await f.bridge.close(expected, true);
    assert.equal(f.closed.length, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭等待原进程消失，并把退出后的 PID 重用视为原进程已退出", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    let submitted = false, confirmations = 0;
    f.runtime.closeProcess = async session => { f.closed.push(session); submitted = true; };
    f.runtime.processStart = async () => submitted && ++confirmations > 1 ? "new-process" : "start-1";
    await f.bridge.close(expected, true);
    assert.equal(confirmations, 2);
    assert.equal(f.closed.length, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭函数遇到进程已消失的竞态时仍确认成功", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    f.runtime.closeProcess = async session => {
      f.starts.delete(session.pid);
      throw Object.assign(new Error("进程已退出"), { code: "ESRCH" });
    };
    await f.bridge.close(expected, true);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭失败且原进程仍存在时保留实际错误", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    f.runtime.closeProcess = async () => { throw new Error("没有关闭权限"); };
    await assert.rejects(f.bridge.close(expected, true), /没有关闭权限/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭在提交前和等待退出时都遵守取消信号", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    const cancelled = AbortSignal.abort(new Error("用户已取消"));
    await assert.rejects(f.bridge.close(expected, true, cancelled), /用户已取消/);
    assert.equal(f.closed.length, 0);
    const controller = new AbortController();
    f.runtime.closeProcess = async (_session, signal) => {
      assert.equal(signal, controller.signal);
      setTimeout(() => controller.abort(new Error("等待已取消")), 10);
    };
    await assert.rejects(f.bridge.close(expected, true, controller.signal), /等待已取消/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭异常后的进程核验仍传播取消信号", async () => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    const controller = new AbortController();
    let reads = 0;
    f.runtime.closeProcess = async () => { throw new Error("关闭竞态"); };
    f.runtime.processStart = async () => {
      if (++reads < 3) return "start-1";
      controller.abort(new Error("核验已取消"));
      return undefined;
    };
    await assert.rejects(f.bridge.close(expected, true, controller.signal), /核验已取消/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("关闭后原进程持续存在时限时失败", async t => {
  const f = await closingFixture();
  try {
    const expected = await f.bridge.select(sessionId);
    const started = Date.now();
    f.runtime.closeProcess = async () => { t.mock.method(Date, "now", () => started + 5_001); };
    await assert.rejects(f.bridge.close(expected, true), /退出超时/);
  } finally { t.mock.restoreAll(); await rm(f.root, { recursive: true, force: true }); }
});

const nativeCloseCases: Array<{ name: string; force: boolean; platform?: NodeJS.Platform; python?: string; error?: RegExp }> = [
  { name: "原生普通关闭在目标消失后确认成功且保留其它子进程", force: false },
  { name: "原生强制关闭在目标消失后确认成功且保留其它子进程", force: true },
  { name: "Linux 缺少 python3 时拒绝关闭且保留目标进程", force: false, python: "missing", error: /python3/ },
  { name: "Linux 缺少 pidfd_open 时拒绝关闭且保留目标进程", force: true, python: "del os.pidfd_open", error: /pidfd/ },
  { name: "Linux 缺少 pidfd_send_signal 时拒绝关闭且保留目标进程", force: true, python: "del signal.pidfd_send_signal", error: /pidfd/ },
  { name: "Linux 内核不支持 pidfd 时拒绝关闭且保留目标进程", force: true, python: "def unavailable(*args):\n    raise OSError(38, 'pidfd 不受支持')\nos.pidfd_open = unavailable", error: /pidfd/ },
  { name: "Darwin 缺少固定进程身份的关闭方式时明确拒绝", force: true, platform: "darwin", error: /不支持.*关闭|关闭.*不支持/ },
];

for (const scenario of nativeCloseCases) {
  const supported = scenario.python ? process.platform === "linux" : scenario.platform ? ["linux", "darwin"].includes(process.platform) : ["linux", "win32"].includes(process.platform);
  test(scenario.name, { skip: !supported }, async () => {
    const { force } = scenario;
    const f = await fixture("");
    const socket = process.platform === "win32" ? `\\\\.\\pipe\\cc-tunnel-close-${process.pid}-${force}` : join(f.root, "close.sock");
    const server = createServer();
    const target = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const targetExited = once(target, "exit"), siblingExited = once(sibling, "exit");
    const originalPath = process.env.PATH;
    try {
      await listen(server, socket);
      assert.ok(target.pid && sibling.pid);
      let start: string;
      if (process.platform === "linux") {
        const stat = await readFile(`/proc/${target.pid}/stat`, "utf8");
        start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      } else {
        const command = process.platform === "win32" ? "powershell.exe" : "ps";
        const args = process.platform === "win32"
          ? ["-NoProfile", "-NonInteractive", "-Command", `[Console]::Write((Get-Process -Id ${target.pid}).StartTime.ToFileTimeUtc().ToString())`]
          : ["-o", "lstart=", "-p", String(target.pid)];
        start = (await promisify(execFile)(command, args, { encoding: "utf8", windowsHide: true })).stdout.trim();
      }
      await f.writeSession(target.pid, sessionId, start, socket);
      if (scenario.python) {
        if (scenario.python !== "missing") {
          const python = (await promisify(execFile)("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" })).stdout.trim();
          const shim = join(f.root, "python3");
          await writeFile(shim, `#!${python}\nimport os, signal, sys\n${scenario.python}\nindex = sys.argv.index('-c') + 1\nsource = sys.argv[index]\nsys.argv = ['-c', *sys.argv[index + 1:]]\nexec(source)\n`);
          await chmod(shim, 0o700);
        }
        process.env.PATH = f.root;
      }
      const bridge = new ClaudeRunningSessionBridge(f.config, [f.project], { platform: scenario.platform ?? process.platform });
      const operation = bridge.close(await bridge.select(sessionId), force);
      if (scenario.error) {
        await assert.rejects(operation, scenario.error);
        assert.equal(process.kill(target.pid, 0), true);
      } else {
        await operation;
        const [, signal] = await targetExited;
        if (process.platform !== "win32") assert.equal(signal, force ? "SIGKILL" : "SIGTERM");
      }
      assert.equal(process.kill(sibling.pid, 0), true);
      assert.equal(sibling.exitCode, null);
      assert.equal(sibling.signalCode, null);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (target.exitCode === null && target.signalCode === null) target.kill("SIGKILL");
      if (sibling.exitCode === null && sibling.signalCode === null) sibling.kill("SIGKILL");
      await Promise.all([targetExited, siblingExited]);
      await close(server);
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("活动 Claude 会话只从白名单发现，并验证 PID 创建时间和明确目标", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-running-select-"));
  const project = join(root, "project"), config = join(root, "claude"), sessions = join(config, "sessions");
  await mkdir(project); await mkdir(sessions, { recursive: true });
  const socketPath = join(root, "session.sock");
  const server = createServer();
  await listen(server, socketPath);
  const starts = new Map<number, string>([[7123, "start-1"], [7124, "reused"]]);
  const bridge = new ClaudeRunningSessionBridge(config, [project], { platform: "linux", processStart: async pid => starts.get(pid) });
  try {
    const makeDescriptor = (pid: number, id: string, cwd = project) => writeFile(join(sessions, pid + ".json"), JSON.stringify({
      pid, sessionId: id, cwd, status: "idle", kind: "interactive", entrypoint: "cli",
      messagingSocketPath: socketPath, procStart: "start-1", version: "2.1.319",
    }));
    await makeDescriptor(7123, sessionId);
    assert.equal((await bridge.select()).sessionId, sessionId);
    await assert.rejects(bridge.select("22222222-2222-4222-8222-222222222222"), /没有正在运行/);
    await makeDescriptor(7124, "22222222-2222-4222-8222-222222222222");
    assert.equal((await bridge.listActive()).length, 1);
    starts.set(7124, "start-1");
    await makeDescriptor(7124, sessionId);
    assert.equal((await bridge.listActive()).length, 2);
    await assert.rejects(bridge.select(sessionId), /多个活动进程/);
    await assert.rejects(bridge.select(), /多个活动 Claude/);
    starts.set(7123, "pid-was-reused");
    starts.set(7124, "pid-was-reused");
    assert.deepEqual(await bridge.listActive(), []);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("Unix socket 投递使用本次 Peer AID 和请求标记", async () => {
  if (process.platform === "win32") return;
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-running-deliver-"));
  const socketPath = join(root, "session.sock");
  const server = createServer();
  let captured = "";
  const received = new Promise<string>(resolve => server.on("connection", socket => {
    socket.setEncoding("utf8");
    socket.on("data", data => { captured += data; });
    socket.on("end", () => resolve(captured));
  }));
  await listen(server, socketPath);
  const f = await fixture(socketPath);
  const requestId = "33333333-3333-4333-8333-333333333333";
  try {
    await f.writeSession(7123, sessionId, "start-1");
    const active = await f.bridge.select(sessionId);
    const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const file = Buffer.from("这是附件正文");
    await f.bridge.deliver(active, requestId, "请检查通道", "devproj.agentid.cn", undefined, [{ kind: "image", filename: "图.png", contentType: "image/png", data: image }, { kind: "file", filename: "正文.txt", contentType: "text/plain", data: file }]);
    const payload = (await received).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(payload[0], { type: "auth", token });
    assert.equal(payload[1].type, "user");
    assert.equal(payload[1].from, "did:aun:devproj.agentid.cn");
    assert.match(payload[1].message.content, new RegExp(requestId));
    assert.match(payload[1].message.content, /请检查通道/);
    const match = payload[1].message.content.match(/附件 1 "图.png"（image\/png）：(".*?")/u);
    assert.ok(match);
    assert.deepEqual(await readFile(JSON.parse(match[1])), Buffer.from(image));
    const fileMatch = payload[1].message.content.match(/附件 2 "正文.txt"（text\/plain）：(".*?")/u);
    assert.ok(fileMatch);
    assert.deepEqual(await readFile(JSON.parse(fileMatch[1])), file);
    assert.ok(JSON.parse(match[1]).startsWith(f.project));
    await f.bridge.cleanup!(active, requestId);
    await assert.rejects(readFile(JSON.parse(fileMatch[1])), { code: "ENOENT" });
    await assert.rejects(readFile(JSON.parse(match[1])), { code: "ENOENT" });
    await assert.rejects(f.bridge.deliver(active, requestId, "test", "invalid aid"), /调用者 AID 无效/);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
    await rm(f.root, { recursive: true, force: true });
  }
});

test("令牌与会话进程实例不匹配时拒绝投递", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-running-token-"));
  const socketPath = join(root, "session.sock");
  const server = createServer();
  await listen(server, socketPath);
  const f = await fixture(socketPath);
  try {
    await f.writeSession(7123, sessionId, "start-1");
    const active = await f.bridge.select(sessionId);
    await writeFile(join(f.sessions, "7123." + keyHash + ".key"), JSON.stringify({ peerToken: token, procStart: "different-process" }));
    await chmod(join(f.sessions, "7123." + keyHash + ".key"), 0o600);
    await assert.rejects(f.bridge.deliver(active, "44444444-4444-4444-8444-444444444444", "test", "devproj.agentid.cn"), /找不到与活动 Claude 进程匹配的安全令牌/);
  } finally {
    await close(server);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Windows 命名管道按平台分支投递并保持相同帧格式", async () => {
  const root = await mkdtemp(join(fixtureRoot, "cc-tunnel-running-pipe-"));
  const pipePath = "\\\\.\\pipe\\claude-test";
  const f = await fixture(pipePath);
  let captured: Buffer | undefined;
  const bridge = new ClaudeRunningSessionBridge(f.config, [f.project], {
    platform: "win32",
    processStart: async pid => f.starts.get(pid),
    writePipe: async (_path, data) => { captured = data; },
  });
  try {
    await f.writeSession(7123, sessionId, "start-1", pipePath);
    await writeFile(join(f.sessions, "7123." + keyHash + ".key"), JSON.stringify({ peerToken: token, procStartFt: "start-1", pidDomain: "win32:test-host" }));
    const active = await bridge.select(sessionId);
    await bridge.deliver(active, "55555555-5555-4555-8555-555555555555", "Windows 测试", "devproj.agentid.cn");
    assert.ok(captured);
    const frames = captured.toString("utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(frames[0].type, "auth");
    assert.equal(frames[1].type, "user");
    assert.match(frames[1].message.content, /Windows 测试/);
    await writeFile(join(f.sessions, "7123." + keyHash + ".key"), JSON.stringify({ peerToken: token, procStartFt: "old-process", pidDomain: "win32:test-host" }));
    captured = undefined;
    await assert.rejects(bridge.deliver(active, "55555555-5555-4555-8555-555555555555", "旧令牌", "devproj.agentid.cn"), /找不到与活动 Claude 进程匹配/);
    assert.equal(captured, undefined);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

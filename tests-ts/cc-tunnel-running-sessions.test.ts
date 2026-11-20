import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ClaudeRunningSessionBridge } from "../src-ts/plugins/cc-tunnel/running-sessions";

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
  const writeSession = async (pid: number, id: string, procStart: string, sessionSocket = socket, cwd = project) => {
    await writeFile(join(sessions, pid + ".json"), JSON.stringify({
      pid, sessionId: id, cwd, status: "idle", kind: "interactive", entrypoint: "cli",
      messagingSocketPath: sessionSocket, procStart, version: "2.1.319",
    }));
    const tokenPath = join(sessions, pid + "." + keyHash + ".key");
    await writeFile(tokenPath, JSON.stringify({ peerToken: token, procStart }));
    await chmod(tokenPath, 0o600);
  };
  return { root, project, config, sessions, bridge, starts, writeSession };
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
    await f.bridge.deliver(active, requestId, "请检查通道", "devproj.agentid.cn");
    const payload = (await received).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(payload[0], { type: "auth", token });
    assert.equal(payload[1].type, "user");
    assert.equal(payload[1].from, "did:aun:devproj.agentid.cn");
    assert.match(payload[1].message.content, new RegExp(requestId));
    assert.match(payload[1].message.content, /请检查通道/);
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

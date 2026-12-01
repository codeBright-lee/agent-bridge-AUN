import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { terminalGroupProcessStart, type TerminalGroupKey } from "./terminal-group";

const run = promisify(execFile);
const [statePath, encoded] = process.argv.slice(2);
const group = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as TerminalGroupKey;
let bus: ChildProcess | undefined, busAddress = "", busStart: string | undefined, directory = "", controlSocket = "", server: Server | undefined;
let factoryName: string | undefined, closing = false, launching = false, queued = 0, lastOpen = Date.now(), queue = Promise.resolve();
let factoryTerminal: string | undefined, factoryKind: "mate" | "gnome" | undefined;
const pending = new Map<string, () => void>(), unknownThreads = new Set<string>();

async function names(): Promise<string[]> {
  const { stdout } = await run("dbus-send", [`--bus=${busAddress}`, "--print-reply", "--reply-timeout=2000", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.ListNames"], { timeout: 3000 });
  return [...stdout.matchAll(/string "([^"]+)"/g)].map(match => match[1]);
}

async function cleanup(): Promise<void> {
  if (closing) return; closing = true;
  clearInterval(monitor);
  server?.close();
  // 仅清理本管理进程写入的状态；绝不关闭终端或用户任务。
  try { const state = JSON.parse(await readFile(statePath, "utf8")); if (state.managerPid === process.pid) await unlink(statePath); } catch { /* 状态可能已清理 */ }
  if (bus?.pid && bus.exitCode === null && bus.signalCode === null && busStart && await terminalGroupProcessStart(bus.pid, "dbus-daemon") === busStart) bus.kill("SIGTERM");
  if (directory) await rm(directory, { recursive: true, force: true });
  process.exit(0);
}

const monitor = setInterval(() => {
  if (closing || launching || queued) return;
  if (!factoryName) { if (Date.now() - lastOpen > 30_000) void cleanup(); return; }
  void names().then(current => { if (!launching && !queued && !current.includes(factoryName!)) void cleanup(); }).catch(() => { /* 状态未知时保留仍运行的窗口和总线 */ });
}, 1000);

interface OpenRequest { type: "open"; hash: string; terminal: string; kind: "mate" | "gnome"; command: string[]; title: string; threadId: string; cwd: string; desktopBus: string }
async function open(request: OpenRequest): Promise<void> {
  if (closing) throw new Error("CODEX_TERMINAL_START_UNKNOWN：终端组正在退出，未重复打开窗口");
  if (request.cwd !== group.cwd || !["mate", "gnome"].includes(request.kind) || !request.command?.length || !request.threadId) throw new Error("CODEX_TERMINAL_GROUP_ARGUMENT_INVALID：终端组请求无效");
  if (unknownThreads.has(request.threadId)) throw new Error("CODEX_TERMINAL_START_UNKNOWN：该线程此前启动结果未知，未重复打开窗口");
  launching = true; lastOpen = Date.now();
  let started = false, accepted = false, child: ChildProcess | undefined;
  const launchId = randomUUID();
  const acknowledgement = new Promise<void>(resolve => pending.set(launchId, () => { accepted = true; resolve(); }));
  try {
    const current = await names();
    if (factoryName && !current.includes(factoryName)) factoryName = undefined;
    const first = !factoryName;
    if (first) { factoryTerminal = request.terminal; factoryKind = request.kind; }
    const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: busAddress, MAB_CODEX_DESKTOP_DBUS_SESSION_BUS_ADDRESS: request.desktopBus, MAB_CODEX_TERMINAL_GROUP_SOCKET: controlSocket, MAB_CODEX_TERMINAL_LAUNCH_ID: launchId };
    child = spawn(factoryTerminal!, [first ? "--window" : "--tab", "--working-directory", request.cwd, "--title", request.title, "--", ...request.command], { env, stdio: "ignore", detached: true });
    const failed = new Promise<never>((_, reject) => {
      child!.once("error", reject);
      child!.once("exit", code => { if (code && !accepted) reject(new Error("CODEX_TERMINAL_START_UNKNOWN：终端启动失败且结果未知，未重复打开窗口")); });
    });
    await Promise.race([new Promise<void>(resolve => child!.once("spawn", () => { started = true; child!.unref(); resolve(); })), failed]);
    const deadline = Date.now() + 10_000;
    while (!factoryName && Date.now() < deadline) {
      const current = await names();
      factoryName = current.find(name => factoryKind === "mate" ? name.startsWith("org.mate.Terminal.Display") : name === "org.gnome.Terminal");
      if (!factoryName) await Promise.race([delay(50), failed]);
    }
    if (!factoryName) throw new Error("CODEX_TERMINAL_START_UNKNOWN：无法核验专用终端 factory，未重复打开窗口");
    await Promise.race([acknowledgement, failed, delay(Math.max(1, deadline - Date.now())).then(() => { throw new Error("CODEX_TERMINAL_START_UNKNOWN：未收到终端启动回执，未重复打开窗口"); })]);
  } catch (error) { if (started && !accepted) unknownThreads.add(request.threadId); throw error; }
  finally { pending.delete(launchId); launching = false; }
}

async function main(): Promise<void> {
  directory = await mkdtemp(join(tmpdir(), `mab-codex-${process.getuid!()}-`));
  controlSocket = join(directory, "control.sock");
  bus = spawn("dbus-daemon", ["--session", "--nofork", "--print-address=1"], { env: process.env, stdio: ["ignore", "pipe", "ignore"] });
  bus.once("error", error => { process.send?.({ ok: false, error: error.message }); void cleanup(); });
  busAddress = await new Promise<string>((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("CODEX_TERMINAL_BUS_START_FAILED：私有总线初始化超时")), 5000);
    bus!.stdout!.on("data", chunk => { text += String(chunk); if (text.includes("\n")) { clearTimeout(timer); resolve(text.split("\n")[0]); } });
    bus!.once("exit", () => { clearTimeout(timer); reject(new Error("CODEX_TERMINAL_BUS_START_FAILED：私有总线初始化失败")); });
  });
  busStart = await terminalGroupProcessStart(bus.pid!, "dbus-daemon");
  if (!busAddress.startsWith("unix:") || !busStart) throw new Error("CODEX_TERMINAL_BUS_START_FAILED：无法核验私有总线身份");
  bus.once("exit", () => void cleanup());
  server = createServer(socket => {
    let text = "", received = false;
    socket.setEncoding("utf8"); socket.setTimeout(20_000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("data", chunk => {
      if (received) return;
      text += chunk;
      if (text.length > 128_000) { received = true; socket.destroy(); return; }
      if (!text.includes("\n")) return;
      received = true;
      let request;
      try { request = JSON.parse(text.split("\n")[0]); } catch { socket.end('{"ok":false,"error":"终端组请求格式无效"}\n'); return; }
      if (request.hash !== group.hash && request.type !== "started") { socket.end('{"ok":false,"error":"终端组身份不符"}\n'); return; }
      if (request.type === "started") { pending.get(request.launchId)?.(); socket.end('{"ok":true}\n'); return; }
      if (request.type === "ping") { socket.end('{"ok":true}\n'); return; }
      if (request.type !== "open") { socket.end('{"ok":false,"error":"未知终端组请求"}\n'); return; }
      queued++;
      const task = queue.then(() => open(request)).finally(() => { queued--; });
      queue = task.catch(() => {});
      void task.then(() => socket.end('{"ok":true}\n'), error => socket.end(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`));
    });
  });
  await new Promise<void>((resolve, reject) => { server!.once("error", reject); server!.listen(controlSocket, resolve); });
  if ((await lstat(directory)).mode & 0o077) throw new Error("CODEX_TERMINAL_GROUP_STATE_UNSAFE：管理 socket 目录权限无效");
  await writeFile(statePath, JSON.stringify({ ...group, managerPid: process.pid, managerStart: await terminalGroupProcessStart(process.pid, "terminal-group-entry.js"), busPid: bus.pid, busStart, controlSocket }), { mode: 0o600 });
  process.send?.({ ok: true });
}
void main().catch(error => { process.send?.({ ok: false, error: error instanceof Error ? error.message : String(error) }); void cleanup(); });

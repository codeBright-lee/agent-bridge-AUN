import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { join, normalize, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface TerminalGroupKey { hash: string; cwd: string; socketPath: string; dataDir: string; display: string }
interface TerminalGroupState extends TerminalGroupKey { managerPid: number; managerStart: string; busPid: number; busStart: string; controlSocket: string }
export interface TerminalGroupOpenOptions extends TerminalGroupKey { terminal: string; kind: "mate" | "gnome"; command: string[]; title: string; threadId: string; env: NodeJS.ProcessEnv }
const pendingGroups = new Map<string, Promise<TerminalGroupState>>();
const launchLocks = new Map<string, Promise<void>>();
const pathKey = (value: string) => process.platform === "win32" ? normalize(value).replaceAll("\\", "/").toLowerCase() : normalize(value);
const statePath = (group: TerminalGroupKey) => join(group.dataDir, "terminal-groups", `${group.hash}.json`);

export async function terminalGroupKey(identity: { cwd: string; socketPath: string; dataDir: string; display?: string }): Promise<TerminalGroupKey> {
  const cwd = pathKey(await realpath(identity.cwd));
  const dataDir = pathKey(await realpath(identity.dataDir).catch(() => resolve(identity.dataDir)));
  const socketPath = pathKey(await realpath(identity.socketPath).catch(() => resolve(identity.socketPath)));
  const display = identity.display ?? "";
  const hash = createHash("sha256").update(JSON.stringify([cwd, socketPath, dataDir, display, process.env.USERNAME ?? process.env.USER ?? ""])).digest("hex");
  return { hash, cwd, socketPath, dataDir, display };
}

export async function terminalGroupProcessStart(pid: number, program: string): Promise<string | undefined> {
  try {
    const root = `/proc/${pid}`;
    if ((await lstat(root)).uid !== process.getuid!()) return;
    const args = (await readFile(`${root}/cmdline`, "utf8")).split("\0");
    if (!args.some(arg => arg.endsWith(program))) return;
    const raw = await readFile(`${root}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19];
  } catch { return; }
}

async function readState(group: TerminalGroupKey): Promise<TerminalGroupState | undefined> {
  try {
    const path = statePath(group), file = await lstat(path);
    if (!file.isFile() || file.uid !== process.getuid!() || file.mode & 0o077) return;
    const state = JSON.parse(await readFile(path, "utf8")) as TerminalGroupState;
    if (JSON.stringify([state.hash, state.cwd, state.socketPath, state.dataDir, state.display]) !== JSON.stringify([group.hash, group.cwd, group.socketPath, group.dataDir, group.display])) return;
    if (!state.managerStart || await terminalGroupProcessStart(state.managerPid, "terminal-group-entry.js") !== state.managerStart) return;
    if (!state.busStart || await terminalGroupProcessStart(state.busPid, "dbus-daemon") !== state.busStart) return;
    const socket = await lstat(state.controlSocket), directory = await lstat(join(state.controlSocket, ".."));
    if (!socket.isSocket() || socket.uid !== process.getuid!() || directory.uid !== process.getuid!() || directory.mode & 0o077) return;
    return state;
  } catch { return; }
}

export function terminalGroupRequest(socketPath: string, request: Record<string, unknown>, timeout = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let response = "", finished = false, connected = false;
    const finish = (error?: Error) => { if (finished) return; finished = true; clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(); };
    const unknown = () => new Error("CODEX_TERMINAL_START_UNKNOWN：终端组启动结果未知，未重复打开窗口");
    const timer = setTimeout(() => finish(unknown()), timeout);
    socket.setEncoding("utf8");
    socket.once("connect", () => { connected = true; socket.write(`${JSON.stringify(request)}\n`); });
    socket.once("error", error => finish(connected ? unknown() : error));
    socket.once("close", () => { if (!finished) finish(unknown()); });
    socket.on("data", chunk => {
      response += chunk;
      if (!response.includes("\n")) return;
      try { const result = JSON.parse(response.split("\n")[0]); finish(result.ok === true ? undefined : new Error(typeof result.error === "string" ? result.error : unknown().message)); }
      catch { finish(unknown()); }
    });
  });
}

export async function withTerminalGroupLaunch<T>(hash: string, action: () => Promise<T>): Promise<T> {
  const previous = launchLocks.get(hash) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  launchLocks.set(hash, current);
  await previous;
  try { return await action(); } finally { release(); if (launchLocks.get(hash) === current) launchLocks.delete(hash); }
}

async function ensureManager(group: TerminalGroupKey, env: NodeJS.ProcessEnv): Promise<TerminalGroupState> {
  const state = await readState(group);
  if (state) { await terminalGroupRequest(state.controlSocket, { type: "ping", hash: group.hash }); return state; }
  const previous = pendingGroups.get(group.hash);
  if (previous) return previous;
  const pending = (async () => {
    const directory = join(group.dataDir, "terminal-groups"), lock = join(directory, `${group.hash}.lock`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid!() || info.mode & 0o077) throw new Error("CODEX_TERMINAL_GROUP_STATE_UNSAFE：终端组状态目录权限无效");
    let handle;
    try { handle = await open(lock, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const before = await lstat(lock);
      let owner: { pid?: number; start?: string } = {};
      try { owner = JSON.parse(await readFile(lock, "utf8")); } catch { /* 新锁可能尚未写入身份，只有过期后才可清理 */ }
      const stale = owner.start && owner.pid ? await terminalGroupProcessStart(owner.pid, "node") !== owner.start : Date.now() - before.mtimeMs > 30_000;
      const after = await lstat(lock);
      if (stale && before.ino === after.ino && before.mtimeMs === after.mtimeMs) { await unlink(lock); handle = await open(lock, "wx", 0o600); }
      else {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) { const state = await readState(group); if (state) return state; await delay(100); }
        throw new Error("CODEX_TERMINAL_START_UNKNOWN：已有终端组正在启动，未重复打开窗口");
      }
    }
    let child: ChildProcess | undefined;
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, start: await terminalGroupProcessStart(process.pid, "node") }));
      const encoded = Buffer.from(JSON.stringify(group)).toString("base64url");
      child = spawn(process.execPath, [join(__dirname, "terminal-group-entry.js"), statePath(group), encoded], { env, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("CODEX_TERMINAL_START_UNKNOWN：终端组初始化结果未知，未重复打开窗口")), 10_000);
        const fail = (error: Error) => { clearTimeout(timer); reject(error); };
        child!.once("error", fail);
        child!.once("exit", () => fail(new Error("CODEX_TERMINAL_GROUP_START_FAILED：终端组初始化失败")));
        child!.once("message", message => { clearTimeout(timer); const result = message as { ok?: boolean; error?: string }; result.ok ? resolve() : reject(new Error(result.error ?? "终端组初始化失败")); });
      });
      const current = await readState(group);
      if (!current) throw new Error("CODEX_TERMINAL_START_UNKNOWN：终端组状态无法核验，未重复打开窗口");
      return current;
    } finally { if (child?.connected) child.disconnect(); child?.unref(); await handle.close(); await unlink(lock).catch(() => {}); }
  })();
  pendingGroups.set(group.hash, pending);
  try { return await pending; } finally { if (pendingGroups.get(group.hash) === pending) pendingGroups.delete(group.hash); }
}

export async function openTerminalGroup(options: TerminalGroupOpenOptions): Promise<void> {
  const state = await ensureManager(options, options.env);
  await terminalGroupRequest(state.controlSocket, { type: "open", hash: options.hash, terminal: options.terminal, kind: options.kind, command: options.command, title: options.title, threadId: options.threadId, cwd: options.cwd, desktopBus: options.env.DBUS_SESSION_BUS_ADDRESS ?? "" });
}

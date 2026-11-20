import { execFile } from "node:child_process";
import { open, lstat, readdir, readFile, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { connect } from "node:net";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEY_FILE = /^(\d+)\.([0-9a-f]{64})\.key$/;
const TOKEN = /^[0-9a-f]{32}$/;
const AID = /^[a-z0-9][a-z0-9-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

export interface ClaudeInteractiveSession {
  pid: number;
  sessionId: string;
  cwd: string;
  status: string;
  entrypoint: string;
  kind: string;
  socket: string;
  procStart: string;
  version: string;
}

export interface ClaudeProcessPort {
  listActive(): Promise<ClaudeInteractiveSession[]>;
  select(sessionId?: string): Promise<ClaudeInteractiveSession>;
  assertCurrent(expected: ClaudeInteractiveSession): Promise<ClaudeInteractiveSession>;
  deliver(session: ClaudeInteractiveSession, requestId: string, text: string, callerAid: string, signal?: AbortSignal): Promise<void>;
}

export interface ClaudeRunningSessionRuntime {
  platform?: NodeJS.Platform;
  processStart?: (pid: number) => Promise<string | undefined>;
  writeUnixSocket?: (path: string, data: Buffer, signal?: AbortSignal) => Promise<void>;
  writePipe?: (path: string, data: Buffer, signal?: AbortSignal) => Promise<void>;
}

export class ClaudeRunningSessionBridge implements ClaudeProcessPort {
  private readonly configRoot: string;
  private readonly sessionsPath: string;
  private readonly projects: Set<string>;

  constructor(configRoot = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), projects: readonly string[], private readonly runtime: ClaudeRunningSessionRuntime = {}) {
    this.configRoot = resolve(configRoot);
    this.sessionsPath = join(this.configRoot, "sessions");
    this.projects = new Set(projects.map(project => resolve(project)));
  }

  async listActive(): Promise<ClaudeInteractiveSession[]> {
    let directory: string;
    try { directory = await realpath(this.sessionsPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const active: ClaudeInteractiveSession[] = [];
    for (const name of await safeReaddir(directory)) {
      if (!name.endsWith(".json")) continue;
      const session = await this.readSession(join(directory, name));
      if (!session || !await this.isCurrentProcess(session)) continue;
      let cwd: string;
      try { cwd = await realpath(session.cwd); } catch { continue; }
      if (!this.projects.has(cwd)) continue;
      if (!await this.validSocket(session.socket)) continue;
      active.push({ ...session, cwd });
    }
    return active.sort((left, right) => left.sessionId.localeCompare(right.sessionId) || left.pid - right.pid);
  }

  async select(sessionId?: string): Promise<ClaudeInteractiveSession> {
    const candidates = await this.listActive();
    if (sessionId !== undefined) {
      const matches = candidates.filter(item => item.sessionId === sessionId);
      if (matches.length !== 1) throw new Error(matches.length ? "Claude 会话对应多个活动进程，拒绝猜测目标" : "指定 Claude 会话没有正在运行的交互进程");
      return matches[0];
    }
    if (candidates.length !== 1) throw new Error(candidates.length ? "检测到多个活动 Claude 交互进程；请先在话题中选择明确会话" : "没有发现白名单项目中的活动 Claude 交互进程");
    return candidates[0];
  }

  async assertCurrent(expected: ClaudeInteractiveSession): Promise<ClaudeInteractiveSession> {
    const current = await this.select(expected.sessionId);
    if (current.pid !== expected.pid || current.procStart !== expected.procStart || current.socket !== expected.socket || current.cwd !== expected.cwd) {
      throw new Error("Claude 交互进程实例已变化，本次请求停止");
    }
    return current;
  }

  async deliver(session: ClaudeInteractiveSession, requestId: string, text: string, callerAid: string, signal?: AbortSignal): Promise<void> {
    if (!SESSION_ID.test(requestId)) throw new Error("Claude 请求关联标识无效");
    if (!text.trim() || text.length > 20_000) throw new Error("Claude 输入必须为 1 至 20,000 个字符的非空文本");
    if (!AID.test(callerAid)) throw new Error("AUN 调用者 AID 无效");
    signal?.throwIfAborted();
    const current = await this.assertCurrent(session);
    const token = await this.readPeerToken(current);
    const marker = `<!-- cc-tunnel-request:${requestId} -->`;
    const wrapped = [
      `<aun-message from="${callerAid}">`, marker,
      "本消息由 cc-tunnel 转入。请在当前 Claude 会话直接回答，通道会自动回传本回合回复，无需调用消息发送工具。",
      text, "</aun-message>",
    ].join("\n");
    const payload = Buffer.from(`${JSON.stringify({ type: "auth", token })}\n${JSON.stringify({
      type: "user", msg_id: randomUUID(), message: { role: "user", content: wrapped },
      from: `did:aun:${callerAid}`, from_name: callerAid.split(".")[0],
    })}\n`, "utf8");
    signal?.throwIfAborted();
    if ((this.runtime.platform ?? process.platform) === "win32") await (this.runtime.writePipe ?? writeToPipe)(current.socket, payload, signal);
    else await (this.runtime.writeUnixSocket ?? writeToUnixSocket)(current.socket, payload, signal);
    signal?.throwIfAborted();
  }

  private async readSession(path: string): Promise<ClaudeInteractiveSession | undefined> {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) return;
      const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      if (!Number.isSafeInteger(raw.pid) || Number(raw.pid) < 1 || typeof raw.sessionId !== "string" || !SESSION_ID.test(raw.sessionId)
        || typeof raw.cwd !== "string" || !isAbsolute(raw.cwd) || /[\u0000-\u001f\u007f]/.test(raw.cwd)
        || typeof raw.status !== "string" || typeof raw.kind !== "string" || raw.kind !== "interactive"
        || typeof raw.entrypoint !== "string" || raw.entrypoint !== "cli"
        || typeof raw.messagingSocketPath !== "string" || !raw.messagingSocketPath || /[\u0000-\u001f\u007f]/.test(raw.messagingSocketPath)
        || typeof raw.procStart !== "string" || !raw.procStart || /[\u0000-\u001f\u007f]/.test(raw.procStart)) return;
      return {
        pid: Number(raw.pid), sessionId: raw.sessionId, cwd: raw.cwd, status: raw.status,
        entrypoint: raw.entrypoint, kind: raw.kind, socket: raw.messagingSocketPath,
        procStart: raw.procStart, version: typeof raw.version === "string" ? raw.version : "",
      };
    } catch { return; }
  }

  private async isCurrentProcess(session: ClaudeInteractiveSession): Promise<boolean> {
    const start = await (this.runtime.processStart ?? processStart)(session.pid);
    return !!start && start === session.procStart;
  }

  private async validSocket(socket: string): Promise<boolean> {
    if ((this.runtime.platform ?? process.platform) === "win32") return socket.startsWith("\\\\.\\pipe\\") && socket.length <= 512;
    if (!isAbsolute(socket) || resolve(socket) !== socket) return false;
    try { return (await lstat(socket)).isSocket(); } catch { return false; }
  }

  private async readPeerToken(session: ClaudeInteractiveSession): Promise<string> {
    const directory = await realpath(this.sessionsPath);
    const candidates: Array<{ modified: number; token: string }> = [];
    for (const name of await safeReaddir(directory)) {
      const match = KEY_FILE.exec(name);
      if (!match || Number(match[1]) !== session.pid) continue;
      try {
        const path = join(directory, name);
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        if ((this.runtime.platform ?? process.platform) !== "win32" && (info.mode & 0o077) !== 0) continue;
        const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
        const tokenStart = (this.runtime.platform ?? process.platform) === "win32" ? raw.procStartFt ?? raw.procStart : raw.procStart;
        if (typeof raw.peerToken !== "string" || !TOKEN.test(raw.peerToken) || tokenStart !== session.procStart) continue;
        candidates.push({ modified: info.mtimeMs, token: raw.peerToken });
      } catch { /* 无效令牌文件不参与投递。 */ }
    }
    candidates.sort((left, right) => right.modified - left.modified);
    if (!candidates.length) throw new Error("找不到与活动 Claude 进程匹配的安全令牌");
    return candidates[0].token;
  }
}

async function safeReaddir(path: string): Promise<string[]> {
  try { return await readdir(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

const processStarts = new Map<number, { value: string; at: number }>();
async function processStart(pid: number): Promise<string | undefined> {
  const cached = processStarts.get(pid);
  if (cached && Date.now() - cached.at < 1_000) return cached.value;
  let value: string | undefined;
  try {
    if (process.platform === "linux") {
      const raw = await readFile(`/proc/${pid}/stat`, "utf8");
      value = raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19];
    } else if (process.platform === "win32") {
      const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        // CIM 的 CreationDate 会截掉 100 纳秒末位，与 Claude 登记值不一致。
        `$item = Get-Process -Id ${pid} -ErrorAction Stop; [Console]::Write($item.StartTime.ToFileTimeUtc().ToString())`],
      { encoding: "utf8", timeout: 5_000, windowsHide: true, maxBuffer: 16_384 });
      value = stdout.trim() || undefined;
    } else if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, maxBuffer: 16_384 });
      value = stdout.trim() || undefined;
    }
  } catch { /* 查不到进程启动时间时拒绝连接。 */ }
  if (value) processStarts.set(pid, { value, at: Date.now() });
  else processStarts.delete(pid);
  return value;
}

async function writeToPipe(path: string, data: Buffer, signal?: AbortSignal): Promise<void> {
  const handle = await open(path, "r+");
  try {
    let offset = 0;
    while (offset < data.length) {
      signal?.throwIfAborted();
      const result = await handle.write(data, offset, data.length - offset, null);
      if (!result.bytesWritten) throw new Error("Claude 命名管道没有接收数据");
      offset += result.bytesWritten;
    }
    await delay(200, signal);
  } finally { await handle.close(); }
}

async function writeToUnixSocket(path: string, data: Buffer, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const socket = connect(path);
    const timer = setTimeout(() => socket.destroy(new Error("Claude 本机 socket 投递超时")), 10_000);
    const abort = () => socket.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Claude 请求已取消"));
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    socket.once("error", error => { cleanup(); reject(error); });
    socket.once("connect", () => {
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      socket.end(data, () => { cleanup(); resolvePromise(); });
    });
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolvePromise(); }, ms);
    const abort = () => { clearTimeout(timer); reject(signal?.reason instanceof Error ? signal.reason : new Error("Claude 请求已取消")); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

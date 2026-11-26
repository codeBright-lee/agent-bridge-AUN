import { execFile } from "node:child_process";
import { mkdtemp, open, lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import type { AgentAttachment } from "../../agent";
import { attachmentFilename, validateAttachments } from "../../attachments";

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
  updatedAt?: string;
}

export interface ClaudeProcessPort {
  listActive(): Promise<ClaudeInteractiveSession[]>;
  select(sessionId?: string): Promise<ClaudeInteractiveSession>;
  assertCurrent(expected: ClaudeInteractiveSession): Promise<ClaudeInteractiveSession>;
  deliver(session: ClaudeInteractiveSession, requestId: string, text: string, callerAid: string, signal?: AbortSignal, attachments?: readonly AgentAttachment[]): Promise<void>;
  cleanup?(session: ClaudeInteractiveSession, requestId: string): Promise<void>;
  close?(expected: ClaudeInteractiveSession, force: boolean, signal?: AbortSignal): Promise<void>;
}

export interface ClaudeRunningSessionRuntime {
  platform?: NodeJS.Platform;
  processStart?: (pid: number) => Promise<string | undefined>;
  closeProcess?: (expected: ClaudeInteractiveSession, signal?: AbortSignal) => Promise<void>;
  writeUnixSocket?: (path: string, data: Buffer, signal?: AbortSignal) => Promise<void>;
  writePipe?: (path: string, data: Buffer, signal?: AbortSignal) => Promise<void>;
}

export class ClaudeRunningSessionBridge implements ClaudeProcessPort {
  private readonly configRoot: string;
  private readonly sessionsPath: string;
  private readonly projects: Set<string>;
  private readonly attachmentDirectories = new Map<string, string>();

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
    if (current.pid !== expected.pid || current.procStart !== expected.procStart || current.socket !== expected.socket || current.cwd !== expected.cwd
      || current.sessionId !== expected.sessionId || current.entrypoint !== expected.entrypoint || current.kind !== expected.kind) {
      throw new Error("Claude 交互进程实例已变化，本次请求停止");
    }
    return current;
  }

  async close(expected: ClaudeInteractiveSession, force: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const current = await this.assertCurrent(expected);
    signal?.throwIfAborted();
    if (!force && current.status !== "idle") throw new Error("只有空闲（idle）的 Claude 会话可以普通关闭；忙碌或未知状态需明确强制关闭");
    const freshStart = () => this.runtime.processStart ? this.runtime.processStart(current.pid) : readProcessStart(current.pid, signal);
    const start = await freshStart();
    signal?.throwIfAborted();
    if (!start) return;
    if (start !== current.procStart) throw new Error("Claude 交互进程实例已变化，本次关闭停止");
    const deadline = Date.now() + 5_000;
    try {
      if (this.runtime.closeProcess) await this.runtime.closeProcess(current, signal);
      else await closeNativeProcess(current, force, this.runtime.platform ?? process.platform, signal);
    } catch (error) {
      signal?.throwIfAborted();
      const remaining = await freshStart();
      signal?.throwIfAborted();
      if (remaining === current.procStart) throw error;
      return;
    }
    while (true) {
      signal?.throwIfAborted();
      const remaining = await freshStart();
      signal?.throwIfAborted();
      if (remaining !== current.procStart) return;
      if (Date.now() >= deadline) throw new Error("等待 Claude 交互进程退出超时");
      await delay(50, signal);
    }
  }

  async deliver(session: ClaudeInteractiveSession, requestId: string, text: string, callerAid: string, signal?: AbortSignal, attachments: readonly AgentAttachment[] = []): Promise<void> {
    if (!SESSION_ID.test(requestId)) throw new Error("Claude 请求关联标识无效");
    if (!text.trim() || text.length > 20_000) throw new Error("Claude 输入必须为 1 至 20,000 个字符的非空文本");
    if (!AID.test(callerAid)) throw new Error("AUN 调用者 AID 无效");
    validateAttachments(attachments);
    signal?.throwIfAborted();
    const current = await this.assertCurrent(session);
    const token = await this.readPeerToken(current);
    const paths = await this.materializeAttachments(current, requestId, attachments, signal);
    const attachmentText = paths.length ? ["附件已保存到当前 Claude 项目，请使用文件工具读取：", ...paths.map((path, index) => `附件 ${index + 1} ${JSON.stringify(attachments[index].filename)}（${attachments[index].contentType}）：${JSON.stringify(path)}`)].join("\n") : "";
    const marker = `<!-- cc-tunnel-request:${requestId} -->`;
    const wrapped = [
      `<aun-message from="${callerAid}">`, marker,
      "本消息由 cc-tunnel 转入。请在当前 Claude 会话直接回答，通道会自动回传本回合回复，无需调用消息发送工具。",
      [text, attachmentText].filter(Boolean).join("\n\n"), "</aun-message>",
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

  async cleanup(_session: ClaudeInteractiveSession, requestId: string): Promise<void> {
    const directory = this.attachmentDirectories.get(requestId);
    if (!directory) return;
    await rm(directory, { recursive: true, force: true });
    this.attachmentDirectories.delete(requestId);
  }

  private async materializeAttachments(session: ClaudeInteractiveSession, requestId: string, items: readonly AgentAttachment[], signal?: AbortSignal): Promise<string[]> {
    if (!items.length) return [];
    const directory = await mkdtemp(join(session.cwd, ".agent-bridge-attachments-"));
    this.attachmentDirectories.set(requestId, directory);
    const paths: string[] = [];
    try {
      for (const item of items) {
        signal?.throwIfAborted();
        const extension = extname(attachmentFilename(item.filename));
        const path = join(directory, `${paths.length}${/^\.[a-z0-9]{1,12}$/i.test(extension) ? extension : ""}`);
        const handle = await open(path, "wx", 0o600);
        try { await handle.writeFile(item.data, { signal }); } finally { await handle.close(); }
        paths.push(path);
      }
      return paths;
    } catch (error) {
      await this.cleanup(session, requestId).catch(() => undefined);
      throw error;
    }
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
      const updatedAt = [raw.updatedAt, raw.statusUpdatedAt].find(value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15);
      return {
        pid: Number(raw.pid), sessionId: raw.sessionId, cwd: raw.cwd, status: raw.status,
        entrypoint: raw.entrypoint, kind: raw.kind, socket: raw.messagingSocketPath,
        procStart: raw.procStart, version: typeof raw.version === "string" ? raw.version : "",
        ...(typeof updatedAt === "number" ? { updatedAt: new Date(updatedAt).toISOString() } : {}),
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
  try { value = await readProcessStart(pid); }
  catch { /* 查不到进程启动时间时拒绝连接。 */ }
  if (value) processStarts.set(pid, { value, at: Date.now() });
  else processStarts.delete(pid);
  return value;
}

async function readProcessStart(pid: number, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  try {
    if (process.platform === "linux") {
      const raw = await readFile(`/proc/${pid}/stat`, { encoding: "utf8", signal });
      const value = raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19];
      if (!value || !/^\d+$/.test(value)) throw new Error("无法读取 Claude 进程启动时间");
      return value;
    }
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        // CIM 的 CreationDate 会截掉 100 纳秒末位，与 Claude 登记值不一致。
        `$ErrorActionPreference = 'Stop'; $item = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($null -ne $item) { [Console]::Write($item.StartTime.ToFileTimeUtc().ToString()) }; exit 0`],
      { encoding: "utf8", timeout: 5_000, windowsHide: true, maxBuffer: 16_384, signal });
      return stdout.trim() || undefined;
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, maxBuffer: 16_384, signal });
      return stdout.trim() || undefined;
    }
    throw new Error("当前平台不支持核验 Claude 进程启动时间");
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if ((failure.code === "ENOENT" && process.platform === "linux") || failure.code === "ESRCH"
      || (process.platform === "darwin" && Number(failure.code) === 1 && !failure.stderr)) return;
    throw error;
  }
}

async function closeNativeProcess(expected: ClaudeInteractiveSession, force: boolean, platform: NodeJS.Platform, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (platform === "win32") {
    if (!/^\d+$/.test(expected.procStart)) throw new Error("Claude 进程启动时间格式无效");
    // 固定进程句柄，避免启动时间检查后 PID 被复用而误关新进程。
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$ErrorActionPreference = 'Stop'; $item = Get-Process -Id ${expected.pid} -ErrorAction SilentlyContinue; if ($null -eq $item) { exit 0 }; $null = $item.Handle; if ($item.StartTime.ToFileTimeUtc().ToString() -ne '${expected.procStart}') { throw 'Claude 交互进程实例已变化' }; Stop-Process -InputObject $item${force ? " -Force" : ""} -ErrorAction Stop`],
    { encoding: "utf8", timeout: 5_000, windowsHide: true, maxBuffer: 16_384, signal });
    return;
  }
  if (platform !== "linux") throw new Error("当前平台不支持固定进程身份，无法安全关闭 Claude 进程");
  // pidfd 在身份核验前固定原进程，发送信号时不会命中复用同一 PID 的新进程。
  const script = `import os, signal, sys
if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
    sys.exit("当前 Python 缺少 pidfd 支持，无法安全关闭 Claude 进程")
pid = int(sys.argv[1])
try:
    fd = os.pidfd_open(pid)
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8") as proc:
            stat = proc.read()
        if stat[stat.rfind(")") + 2:].split()[19] != sys.argv[2]:
            sys.exit("Claude 交互进程实例已变化，本次关闭停止")
        signal.pidfd_send_signal(fd, int(sys.argv[3]))
    finally:
        os.close(fd)
except (ProcessLookupError, FileNotFoundError):
    pass
except OSError as error:
    sys.exit(f"无法使用 pidfd 安全关闭 Claude 进程：{error}")`;
  try {
    await execFileAsync("python3", ["-I", "-S", "-c", script, String(expected.pid), expected.procStart, force ? "9" : "15"],
      { encoding: "utf8", timeout: 5_000, maxBuffer: 16_384, signal });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    throw new Error(failure.code === "ENOENT" ? "当前 Linux 环境缺少 python3，无法安全关闭 Claude 进程"
      : failure.stderr?.trim() || "无法使用 pidfd 安全关闭 Claude 进程", { cause: error });
  }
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

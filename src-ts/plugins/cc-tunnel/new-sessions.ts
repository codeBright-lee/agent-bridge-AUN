import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, win32 } from "node:path";
import { abortable } from "../../agent";
import type { ClaudeInteractiveSession, ClaudeProcessPort } from "./running-sessions";

const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const topicIdPattern = /^thread-(?:[0-9]+-[0-9a-f]{4}-[0-9a-f]{4}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const aidPattern = /^[a-z0-9][a-z0-9-]{2,63}(?:\.[a-z0-9-]+)+$/i;
const routeHeader = /^\u001ecc-tunnel-route:([A-Za-z0-9_-]{1,4096})\r?\n/;

export interface ClaudeTopicRoute { sourceKey: string; threadId: string; text: string; }
export interface ClaudeTerminalRequest { project: string; sessionId: string; }
export type ClaudeTerminalLauncher = (request: ClaudeTerminalRequest, signal: AbortSignal) => Promise<void>;
interface NewSessionEntry {
  source: string;
  sessionId: string;
  project: string;
  launchState: "requested" | "started" | "failed";
  session?: ClaudeInteractiveSession;
}
interface NewSessionFile { schemaVersion: 1; entries: NewSessionEntry[]; }

function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

/** 来源由 AUN 插件写入；原文中的相似字段不能替换第一条已认证路由。 */
export function parseClaudeTopicRoute(text: string, peer: string, scope: string): ClaudeTopicRoute | undefined {
  if (!text.startsWith("\u001ecc-tunnel-route:")) return;
  const header = text.match(routeHeader);
  if (!header) throw new Error("Claude 话题路由格式无效");
  let route: unknown;
  try { route = JSON.parse(Buffer.from(header[1], "base64url").toString("utf8")); }
  catch { throw new Error("Claude 话题路由格式无效"); }
  if (!Array.isArray(route) || route.length !== 5
    || typeof route[0] !== "string" || !aidPattern.test(route[0])
    || typeof route[1] !== "string" || route[1].toLowerCase() !== peer.toLowerCase()
    || typeof route[2] !== "string" || route[2] !== "" && !topicIdPattern.test(route[2])
    || typeof route[3] !== "string" || route[3].length > 512 || /[\u0000-\u001f\u007f]/.test(route[3])
    || typeof route[4] !== "string" || !sessionIdPattern.test(route[4])) throw new Error("Claude 话题路由与当前 AUN 来源不匹配");
  return {
    sourceKey: createHash("sha256").update(JSON.stringify([scope, route[0].toLowerCase(), peer.toLowerCase(), ...route.slice(2)])).digest("hex"),
    threadId: route[2], text: text.slice(header[0].length),
  };
}

export function claudeTerminalCommand(request: ClaudeTerminalRequest, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  if (!(platform === "win32" ? win32.isAbsolute(request.project) : isAbsolute(request.project)) || /[\u0000-\u001f\u007f]/.test(request.project) || !sessionIdPattern.test(request.sessionId)) throw new Error("新建 Claude 终端的项目或会话标识无效");
  const title = `Claude 通道 ${request.sessionId.slice(0, 8)}`;
  if (platform === "win32") return { command: "wt.exe", args: ["new-tab", "--title", title, "--startingDirectory", request.project, "cmd.exe", "/d", "/k", "claude.cmd", "--session-id", request.sessionId] };
  if (platform === "linux") return { command: "x-terminal-emulator", args: ["-e", "claude", "--session-id", request.sessionId] };
  throw new Error("当前平台尚不支持从话题新建可见 Claude 终端，请在电脑端打开后刷新话题目录");
}

export function resolveLinuxClaudeCommand(pathValue = process.env.PATH ?? ""): { command: string; args: string[] } {
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    try {
      const executable = realpathSync(join(directory, "claude"));
      const wrapper = join(dirname(executable), "..", "cli-wrapper.cjs");
      if (existsSync(wrapper)) return { command: process.execPath, args: [wrapper] };
      return { command: "claude", args: [] };
    } catch { /* PATH 中没有此入口，继续查找。 */ }
  }
  return { command: "claude", args: [] };
}

/** 只启动可见交互终端；信任、登录和工具权限仍由终端中的正常交互处理。 */
export const launchClaudeTerminal: ClaudeTerminalLauncher = async (request, signal) => {
  signal.throwIfAborted();
  const plan = claudeTerminalCommand(request);
  const env = { ...process.env };
  // 后台可能由 coding agent 启动；新窗口是独立交互入口，不继承嵌套运行标记。
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const resolved = process.platform === "linux" ? resolveLinuxClaudeCommand(env.PATH) : undefined;
  const args = resolved
    ? [plan.args[0], resolved.command, ...resolved.args, ...plan.args.slice(2)]
    : plan.args;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(plan.command, args, { cwd: request.project, env, detached: true, stdio: "ignore", windowsHide: false, shell: false });
    child.once("error", error => reject(new Error(`无法启动可见 Claude 终端（${plan.command}）：${error.message}`)));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
};

function validEntry(value: unknown): value is NewSessionEntry {
  if (!record(value) || typeof value.source !== "string" || !/^[a-f0-9]{64}$/.test(value.source)
    || typeof value.sessionId !== "string" || !sessionIdPattern.test(value.sessionId)
    || typeof value.project !== "string" || !isAbsolute(value.project) || /[\u0000-\u001f\u007f]/.test(value.project)
    || !["requested", "started", "failed"].includes(String(value.launchState))) return false;
  if (value.session === undefined) return true;
  const session = value.session;
  return record(session) && Number.isSafeInteger(session.pid) && Number(session.pid) > 0
    && session.sessionId === value.sessionId && session.cwd === value.project && session.kind === "interactive" && session.entrypoint === "cli"
    && [session.status, session.socket, session.procStart, session.version].every(field => typeof field === "string")
    && Boolean(session.socket) && Boolean(session.procStart);
}

/** 在开窗前持久记录意图；不确定是否已开窗时只重查固定 UUID，绝不再开一个窗口。 */
export class ClaudeNewSessionStore {
  private writes: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<string, { operation: Promise<ClaudeInteractiveSession>; signal: AbortSignal }>();
  private constructor(private readonly path: string, private entries: NewSessionEntry[], private readonly port: ClaudeProcessPort,
    private readonly launcher: ClaudeTerminalLauncher, private readonly project: string | undefined,
    private readonly timeoutMs: number, private readonly pollIntervalMs: number) {}

  static async open(dataDir: string, port: ClaudeProcessPort, launcher: ClaudeTerminalLauncher, project: string | undefined,
    timeoutMs: number, pollIntervalMs: number): Promise<ClaudeNewSessionStore> {
    const path = join(dataDir, "new-topic-sessions.json");
    let entries: NewSessionEntry[] = [];
    try {
      const raw = await readFile(path, "utf8");
      if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new Error("新话题终端账本超出大小限制");
      const file: unknown = JSON.parse(raw);
      if (!record(file) || file.schemaVersion !== 1 || !Array.isArray(file.entries) || file.entries.length > 2000
        || !file.entries.every(validEntry) || new Set(file.entries.map(entry => entry.source)).size !== file.entries.length) throw new Error("新话题终端账本结构无效");
      entries = file.entries;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Claude 新话题终端账本无法读取：${error instanceof Error ? error.message : String(error)}`);
    }
    return new ClaudeNewSessionStore(path, entries, port, launcher, project, timeoutMs, pollIntervalMs);
  }

  has(source: string): boolean { return this.entries.some(entry => entry.source === source); }
  async close(): Promise<void> { await this.writes.catch(() => undefined); }

  async selectOrCreate(source: string, signal: AbortSignal): Promise<ClaudeInteractiveSession> {
    while (true) {
      signal.throwIfAborted();
      const previous = this.pending.get(source);
      if (previous) {
        if (!previous.signal.aborted) return abortable(previous.operation, signal);
        await abortable(previous.operation.catch(() => undefined), signal);
        if (this.pending.get(source) === previous) this.pending.delete(source);
        continue;
      }
      const entry = { operation: this.resolve(source, signal), signal };
      this.pending.set(source, entry);
      const release = () => { if (this.pending.get(source) === entry) this.pending.delete(source); };
      void entry.operation.then(release, release);
      return abortable(entry.operation, signal);
    }
  }

  private async resolve(source: string, signal: AbortSignal): Promise<ClaudeInteractiveSession> {
    if (!/^[a-f0-9]{64}$/.test(source)) throw new Error("Claude 新话题来源标识无效");
    const entry = await this.serial(async () => {
      signal.throwIfAborted();
      const existing = this.entries.find(item => item.source === source);
      if (existing) return existing;
      if (!this.project) throw new Error("多个项目白名单尚未指定 newSessionProject，未创建 Claude 终端");
      if (this.entries.length >= 2000) throw new Error("Claude 新话题终端账本已达上限，未创建新终端");
      const created: NewSessionEntry = { source, sessionId: randomUUID(), project: this.project, launchState: "requested" };
      await this.persist([...this.entries, created]);
      signal.throwIfAborted();
      try { await this.launcher({ project: created.project, sessionId: created.sessionId }, signal); }
      catch (error) {
        if (!signal.aborted) await this.persist(this.entries.map(item => item.source === source ? { ...item, launchState: "failed" } : item));
        throw error;
      }
      // 启动已发生，即使来信随后取消，也必须先记录，防止重试重复开窗。
      const started = { ...created, launchState: "started" as const };
      await this.persist(this.entries.map(item => item.source === source ? started : item));
      return started;
    });
    signal.throwIfAborted();
    if (entry.launchState === "failed") throw new Error("该话题的 Claude 终端启动失败；不会自动重复开窗，请检查桌面启动器后新建话题");
    if (entry.session) return this.port.assertCurrent(entry.session);
    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      signal.throwIfAborted();
      const matches = (await this.port.listActive()).filter(session => session.sessionId === entry.sessionId);
      signal.throwIfAborted();
      if (matches.length > 1) throw new Error("新话题 Claude 会话对应多个交互进程，拒绝猜测目标");
      if (matches.length === 1) {
        if (matches[0].cwd !== entry.project) throw new Error("新话题 Claude 终端的项目与预定白名单不一致");
        const session = await this.port.assertCurrent(matches[0]);
        signal.throwIfAborted();
        await this.serial(async () => { signal.throwIfAborted(); await this.persist(this.entries.map(item => item.source === source ? { ...item, session } : item)); });
        signal.throwIfAborted();
        return session;
      }
      if (Date.now() >= deadline) throw new Error(`新话题 Claude 终端在 ${this.timeoutMs} 毫秒内尚未就绪；请查看电脑中的登录或信任提示，同话题重试只检查原窗口，不会重复开窗`);
      await wait(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())), signal);
    }
  }

  private async persist(entries: NewSessionEntry[]): Promise<void> {
    const pending = `${this.path}.${randomUUID()}.pending`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(pending, JSON.stringify({ schemaVersion: 1, entries } satisfies NewSessionFile) + "\n", { mode: 0o600, flag: "wx" });
      await rename(pending, this.path);
      this.entries = entries;
    } finally { await rm(pending, { force: true }); }
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.writes.catch(() => undefined).then(work);
    this.writes = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { SessionHistoryPage, SessionHistoryProvider, SessionHistoryQuery, SessionHistoryReadPage, SessionHistoryReadQuery, SessionHistorySession, SessionHistoryTurn, SessionHistoryUnsupported } from "../../session-history";

const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 128 * 1024 * 1024;
const MAX_SESSIONS = 10_000;
const MAX_TURNS = 100_000;
const KNOWN_EVENTS = new Set([
  "agent-preset/selected", "agent/inbox/spliced", "approval/asked", "approval/decided", "approval/policy", "assistant/attempt", "assistant/message",
  "command/done", "command/run", "compaction/end", "compaction/prune", "compaction/start", "compaction/summary", "deliverables/presented",
  "developer/message", "feedback/message-delete", "feedback/message-put", "feedback/record", "goal/change", "hook/invoked", "hook/result",
  "image/offload", "job/registered", "job/settled", "llm/retry", "llm/retry-started", "model/selection", "permission/preset", "plan/mode", "request/context", "request/header",
  "sandbox/mode", "schedule/change", "session-log-deepseek/delivery-accepted", "session/end-seed", "session/title", "session/title-llm-request",
  "step/end", "step/start", "subagent/catalog", "subagent/descriptor", "subagent/model-selection-policy", "system/message", "team/member",
  "team/message/delivered", "team/message/queued", "team/task", "todo/write", "tool-workflow/agent-end", "tool-workflow/agent-start",
  "tool-workflow/run-end", "tool-workflow/run-start", "tool/call", "tool/ptc-dispatch", "tool/ptc-dispatch-start", "tool/result", "turn/end",
  "turn/start", "user/message", "web/deepseek-search-llm-request", "working-directory/change", "workspace/changes",
]);

interface HistoryOptions { sessionsRoot?: string; unavailableReason?(): string }
interface FileEntry { path: string; id: string; mtime: number; generation: number; compressed: boolean }
export interface DshFailureDiagnostic {
  sequence: number; time: string; turn: number; step: number; code: string; streamEvents: number;
  provider?: string; model?: string; httpStatus?: number; upstreamRequestId?: string;
}
type TaskTurn = { turn: number; sequence: number; user: string; cwd?: string; text: string; end?: string; endSequence?: number; failure?: DshFailureDiagnostic };
export type DshTaskState = { sequence: number; task?: Omit<TaskTurn, "user" | "cwd"> };
interface ParsedSession { session: SessionHistorySession; turns: SessionHistoryTurn[]; complete: boolean; reasons: string[]; cwd?: string; sequence: number; presented: Array<{ sequence: number; cwd?: string; paths: string[] }>; tasks: TaskTurn[]; failures: DshFailureDiagnostic[] }
const unsupported = (reason: string): SessionHistoryUnsupported => ({ supported: false, reason });
const validTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());

/** DSH 将头部与每批事件编码为独立 zstd 帧；Node 的解压器只消费首帧，必须逐帧处理。 */
export function decodeDshZstdFrames(bytes: Buffer): Buffer {
  const decoded: Buffer[] = [];
  let offset = 0, total = 0;
  const requireBytes = (position: number, length: number) => { if (position + length > bytes.length) throw new Error("DSH zstd 帧被截断"); };
  while (offset < bytes.length) {
    if (decoded.length > MAX_TURNS) throw new Error("DSH zstd 帧数量超过读取上限");
    const start = offset;
    requireBytes(offset, 5);
    if (bytes.readUInt32LE(offset) !== 0xfd2fb528) throw new Error("DSH zstd 帧魔数无效");
    const descriptor = bytes[offset + 4];
    if (descriptor & 0x18) throw new Error("DSH zstd 帧含保留标记");
    const single = Boolean(descriptor & 0x20), sizeFlag = descriptor >>> 6, checksum = Boolean(descriptor & 4);
    offset += 5 + (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3] + (sizeFlag ? [0, 2, 4, 8][sizeFlag] : single ? 1 : 0);
    requireBytes(offset, 0);
    let last = false;
    while (!last) {
      requireBytes(offset, 3);
      const block = bytes.readUIntLE(offset, 3);
      last = Boolean(block & 1);
      const kind = (block >>> 1) & 3, size = block >>> 3;
      if (kind === 3) throw new Error("DSH zstd 块类型无效");
      offset += 3 + (kind === 1 ? 1 : size);
      requireBytes(offset, 0);
    }
    offset += checksum ? 4 : 0;
    requireBytes(offset, 0);
    const frame = zstdDecompressSync(bytes.subarray(start, offset), { maxOutputLength: MAX_EXPANDED_BYTES - total });
    total += frame.length;
    if (total > MAX_EXPANDED_BYTES) throw new Error("DSH 解压日志超过读取上限");
    decoded.push(frame);
  }
  return Buffer.concat(decoded, total);
}

export class DshSessionHistoryProvider implements SessionHistoryProvider {
  readonly scope: string;
  readonly limitation = "读取的是 DSH 官方 v4 持久化会话日志；实时尚未落盘的事件、未知格式与损坏日志会标为不完整。";
  readonly mode = "all" as const;
  private readonly root: string;

  constructor(private readonly options: HistoryOptions = {}) {
    this.root = resolve(options.sessionsRoot ?? join(process.env.DSH_HOME || join(homedir(), ".dsh"), "sessions"));
    this.scope = `dsh:persisted:${createHash("sha256").update(this.root).digest("hex").slice(0, 24)}`;
  }

  async listSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage | SessionHistoryUnsupported> {
    if (this.options.unavailableReason?.()) return unsupported(this.options.unavailableReason());
    const invalid = this.validate(query, 100);
    if (invalid) return unsupported(invalid);
    const root = await this.realRoot();
    if (typeof root !== "string") return root;
    const discovered = await this.discover(root);
    const fingerprint = createHash("sha256").update(JSON.stringify(discovered.entries.map(item => [item.id, item.generation, item.mtime]))).digest("hex");
    const offset = this.cursor(query.cursor, fingerprint, discovered.entries.length, "dsh-list");
    if (offset instanceof Error) throw offset;
    const sessions = discovered.entries.slice(offset, offset + Math.min(query.limit, 100)).map(item => ({ id: item.id, title: item.id, updatedAt: new Date(item.mtime).toISOString() }));
    return {
      supported: true,
      sessions,
      ...(offset + sessions.length < discovered.entries.length ? { nextCursor: `dsh-list:${fingerprint}:${offset + sessions.length}` } : {}),
      complete: discovered.reasons.length === 0,
      missingReasons: discovered.reasons,
      readAt: new Date().toISOString(),
    };
  }

  async readSession(query: SessionHistoryReadQuery): Promise<SessionHistoryReadPage | SessionHistoryUnsupported> {
    if (this.options.unavailableReason?.()) return unsupported(this.options.unavailableReason());
    const invalid = this.validate(query, 1000);
    if (invalid) return unsupported(invalid);
    const since = this.parseSince((query as SessionHistoryReadQuery & { since?: unknown }).since);
    if (since instanceof Error) return unsupported(since.message);
    const root = await this.realRoot();
    if (typeof root !== "string") return root;
    const discovered = await this.discover(root);
    const entry = discovered.entries.find(item => item.id === query.sessionId);
    if (!entry) return unsupported("DSH 会话不在当前可验证的持久化日志列表中");
    const parsed = await this.readEntry(root, entry);
    // 先完整解析并校验日志，再按时间筛选，避免过滤掩盖损坏或未知事件。
    const filteredTurns = since === undefined ? parsed.turns : parsed.turns.filter(turn => turn.time !== undefined && Date.parse(turn.time) >= Date.parse(since));
    const fingerprint = createHash("sha256").update(JSON.stringify(["dsh-read", entry.id, entry.generation, entry.mtime, since ?? null, filteredTurns])).digest("hex");
    const offset = this.cursor(query.cursor, fingerprint, filteredTurns.length, "dsh-read");
    if (offset instanceof Error) throw offset;
    const turns = filteredTurns.slice(offset, offset + Math.min(query.limit, 1000));
    return {
      supported: true,
      session: parsed.session,
      turns,
      ...(offset + turns.length < filteredTurns.length ? { nextCursor: `dsh-read:${fingerprint}:${offset + turns.length}` } : {}),
      complete: parsed.complete,
      missingReasons: parsed.reasons,
      readAt: new Date().toISOString(),
    };
  }

  async readDeliveryState(sessionId: string): Promise<{ cwd: string; sequence: number; presented: Array<{ sequence: number; cwd?: string; paths: string[] }> }> {
    const parsed = await this.readParsedSession(sessionId);
    if (!parsed.cwd) throw new Error("DSH 会话工作目录无法验证");
    return { cwd: parsed.cwd, sequence: parsed.sequence, presented: parsed.presented };
  }

  /** 仅提取诊断白名单，不包含会话正文、推理、工具参数或认证信息。 */
  async readFailureDiagnostics(sessionId: string): Promise<DshFailureDiagnostic[]> {
    return (await this.readParsedSession(sessionId)).failures;
  }

  async readTaskState(sessionId: string, after: number, text: string, inputPaths: readonly string[] = []): Promise<DshTaskState> {
    const parsed = await this.readParsedSession(sessionId);
    const normalize = (value: string) => value.replace(/[\u200b\ufeff]/g, "").replace(/\s+/g, " ").trim();
    const matches = text ? parsed.tasks.filter(task => {
      if (task.sequence <= after) return false;
      if (normalize(task.user) === normalize(text)) return true;
      if (!inputPaths.length) return false;
      // 桌面把非图片附件序列化为 @路径，只接受本次实际上传的路径。
      const root = task.cwd?.replace(/[/\\]+$/, "");
      const references = inputPaths.map(path => {
        const local = root && (path.startsWith(root + "/") || path.startsWith(root + "\\")) ? path.slice(root.length + 1) : path;
        return /\s/u.test(local) ? `@"${local}"` : `@${local}`;
      });
      return normalize(task.user) === normalize(`${text} ${references.join(" ")}`);
    }) : [];
    if (matches.length > 1) throw new Error("DSH 提交后存在重复请求，无法确认原任务结果");
    const task = matches[0];
    if (!task) return { sequence: parsed.sequence };
    const { user: _user, cwd: _cwd, ...result } = task;
    return { sequence: parsed.sequence, task: result };
  }

  private async readParsedSession(sessionId: string): Promise<ParsedSession> {
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512) throw new Error("DSH 会话标识无效");
    const root = await this.realRoot();
    if (typeof root !== "string") throw new Error(root.reason);
    const discovered = await this.discover(root);
    const entry = discovered.entries.find(item => item.id === sessionId);
    if (!entry) throw new Error("DSH 会话尚无可读取的持久化日志");
    const parsed = await this.readEntry(root, entry);
    if (!parsed.complete) throw new Error(parsed.reasons.join("；") || "DSH 会话日志不完整");
    return parsed;
  }

  private async realRoot(): Promise<string | SessionHistoryUnsupported> {
    try {
      const resolved = await realpath(this.root);
      const info = await lstat(this.root);
      if (!info.isDirectory() || info.isSymbolicLink() || resolved !== this.root) return unsupported("DSH 会话目录不是受信任的真实目录");
      return resolved;
    } catch { return unsupported("DSH 持久化会话目录不存在或不可读"); }
  }

  private async discover(root: string): Promise<{ entries: FileEntry[]; reasons: string[] }> {
    const entries: FileEntry[] = [];
    const reasons: string[] = [];
    let projects;
    try { projects = await readdir(root, { withFileTypes: true }); } catch { return { entries, reasons: ["无法完整枚举 DSH 项目会话目录"] }; }
    for (const project of projects) {
      if (!project.isDirectory()) { if (project.isSymbolicLink()) reasons.push("会话目录包含符号链接，已略过"); continue; }
      const projectPath = join(root, project.name);
      if (!await this.inside(root, projectPath)) { reasons.push("项目会话目录路径越界，已略过"); continue; }
      let directories;
      try { directories = await readdir(projectPath, { withFileTypes: true }); } catch { reasons.push("部分项目会话目录不可读"); continue; }
      for (const directory of directories) {
        if (!directory.isDirectory()) { if (directory.isSymbolicLink()) reasons.push("会话目录包含符号链接，已略过"); continue; }
        const dir = join(projectPath, directory.name);
        if (!await this.inside(root, dir)) { reasons.push("会话文件目录路径越界，已略过"); continue; }
        let files;
        try { files = await readdir(dir, { withFileTypes: true }); } catch { reasons.push("部分会话文件目录不可读"); continue; }
        const candidates = files.flatMap(file => {
          const match = file.name.match(/^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/);
          return match ? [{ file, generation: match[1] ? Number(match[1]) : 0, compressed: Boolean(match[2]) }] : [];
        }).sort((a, b) => b.generation - a.generation);
        const canonical = candidates[0];
        if (!canonical) { if (files.some(file => file.name.startsWith("session."))) reasons.push("会话目录使用无法识别的日志格式"); continue; }
        if (canonical.generation !== 4) { reasons.push(`会话 ${directory.name} 使用不支持的 v${canonical.generation} 持久化代际`); continue; }
        if (candidates.length > 1) reasons.push(`会话 ${directory.name} 存在多个日志代际，无法确认规范版本`);
        if (canonical.file.isSymbolicLink() || !canonical.file.isFile()) { reasons.push(`会话 ${directory.name} 的日志不是普通文件`); continue; }
        const path = join(dir, canonical.file.name);
        if (!await this.inside(root, path)) { reasons.push(`会话 ${directory.name} 的日志路径越界`); continue; }
        try {
          const stat = await lstat(path);
          if (stat.size > MAX_COMPRESSED_BYTES) { reasons.push(`会话 ${directory.name} 超过压缩日志大小上限`); continue; }
          entries.push({ path, id: directory.name, mtime: stat.mtimeMs, generation: canonical.generation, compressed: canonical.compressed });
        } catch { reasons.push(`会话 ${directory.name} 日志无法读取`); }
      }
    }
    entries.sort((a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id));
    if (entries.length > MAX_SESSIONS) { entries.length = MAX_SESSIONS; reasons.push(`会话数超过 ${MAX_SESSIONS} 条上限`); }
    return { entries, reasons: [...new Set(reasons)] };
  }

  private async inside(root: string, path: string): Promise<boolean> {
    try {
      const real = await realpath(path);
      const rel = relative(root, real);
      return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    } catch { return false; }
  }

  private async readEntry(root: string, entry: FileEntry): Promise<ParsedSession> {
    const reasons: string[] = [];
    const fail = (reason: string): ParsedSession => ({ session: { id: entry.id, title: entry.id }, turns: [], complete: false, reasons: [...new Set([...reasons, reason])], sequence: -1, presented: [], tasks: [], failures: [] });
    try {
      if (!await this.inside(root, entry.path)) return fail("DSH 会话日志路径越界或为符号链接");
      const before = await lstat(entry.path);
      if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_COMPRESSED_BYTES) return fail("DSH 会话日志不是普通文件或超过读取上限");
      const handle = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.size > MAX_COMPRESSED_BYTES || opened.ino !== before.ino) return fail("DSH 会话日志在打开期间发生变化");
        bytes = await handle.readFile();
        const after = await handle.stat();
        if (opened.ino !== after.ino || opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || bytes.byteLength !== after.size) return fail("DSH 会话日志在读取期间发生变化");
      } finally { await handle.close(); }
      const data = entry.compressed ? decodeDshZstdFrames(bytes) : bytes;
      if (data.byteLength > MAX_EXPANDED_BYTES) return fail("DSH 解压日志超过读取上限");
      const text = data.toString("utf8");
      if (!text.endsWith("\n")) return fail("DSH 会话日志最后一条记录不完整");
      const rows = text.slice(0, -1).split("\n");
      if (!rows.length || rows.length > MAX_TURNS + 1) return fail("DSH 会话记录数量超过读取上限");
      const header = JSON.parse(rows[0]) as Record<string, unknown>;
      if (header.type !== "session" || header.version !== 4 || header.id !== entry.id || !validTime(header.createdAt) || typeof header.isSeeded !== "boolean" || !Number.isSafeInteger(header.delegationDepth) || (header.delegationDepth as number) < 0) return fail("DSH 会话头格式或身份无法验证");
      const turns: SessionHistoryTurn[] = [];
      const presented: ParsedSession["presented"] = [];
      const tasks: TaskTurn[] = [];
      const failures: DshFailureDiagnostic[] = [];
      let provider: string | undefined, model: string | undefined;
      const label = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value) ? value : undefined;
      let turn: number | undefined;
      let complete = true;
      let sequence = -1;
      let cwd = typeof header.cwd === "string" ? header.cwd : undefined;
      for (let index = 1; index < rows.length; index++) {
        let event: any;
        try { event = JSON.parse(rows[index]); } catch { return fail("DSH 会话日志包含损坏记录"); }
        if (!event || event.seq !== index - 1 || typeof event.type !== "string" || !validTime(event.time) || typeof event.data !== "object" || event.data === null) return fail("DSH 会话事件序号、时间或结构无法验证");
        sequence = event.seq;
        if (!KNOWN_EVENTS.has(event.type) && event.ignorable !== true) { complete = false; reasons.push(`存在未知且不可安全忽略的 DSH 事件：${event.type}`); continue; }
        if (event.type === "request/header") {
          provider = label(event.data.header?.config?.provider); model = label(event.data.header?.config?.model);
          continue;
        }
        if (event.type === "assistant/attempt") {
          const { stream, turn: attemptTurn, step } = event.data;
          if (!Array.isArray(stream) || !Number.isSafeInteger(attemptTurn) || attemptTurn < 1 || !Number.isSafeInteger(step) || step < 1) continue;
          for (const item of stream) {
            const chunk = item?.type === "chunk" ? item.chunk : undefined;
            if (chunk?.type !== "finish" || chunk.reason?.kind !== "error") continue;
            const failure = chunk.reason.failure, code = label(failure?.code);
            if (!code) continue;
            const httpStatus = Number.isInteger(failure.status) && failure.status >= 100 && failure.status <= 599 ? failure.status : undefined;
            const upstreamRequestId = typeof failure.message === "string" ? /\brequest_id:\s*([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/i.exec(failure.message)?.[1] : undefined;
            const diagnostic: DshFailureDiagnostic = { sequence, time: new Date(event.time).toISOString(), turn: attemptTurn, step, code, streamEvents: stream.length,
              ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(httpStatus ? { httpStatus } : {}), ...(upstreamRequestId ? { upstreamRequestId } : {}) };
            failures.push(diagnostic); if (failures.length > 100) failures.shift();
            for (const task of tasks.filter(task => task.turn === attemptTurn && !task.end)) task.failure = diagnostic;
          }
          continue;
        }
        if (event.type === "turn/start" || event.type === "turn/end") {
          if (!Number.isSafeInteger(event.data.turn) || event.data.turn < 1 || (event.type === "turn/end" && typeof event.data.reason?.kind !== "string")) {
            complete = false; reasons.push("DSH 轮次事件无法验证"); continue;
          }
          if (event.type === "turn/start") turn = event.data.turn;
          else {
            for (const task of tasks.filter(task => task.turn === event.data.turn)) { task.end = event.data.reason.kind; task.endSequence = sequence; }
            turn = undefined;
          }
          continue;
        }
        if (event.type === "working-directory/change") {
          const next = event.data.cwd;
          if (typeof next !== "string" || !next.trim() || /[\u0000-\u001f]/.test(next) || !(isAbsolute(next) || win32.isAbsolute(next))) {
            complete = false; reasons.push("DSH 工作目录切换记录无效"); continue;
          }
          // 会话头保留初始目录，后续文件交付必须使用最后一次切换后的目录。
          cwd = next;
          continue;
        }
        if (event.type === "deliverables/presented") {
          const files = event.data.files;
          if (!Array.isArray(files) || files.some((file: any) => !file || typeof file.path !== "string" || !file.path.trim())) {
            complete = false; reasons.push("DSH present 事件缺少有效文件路径"); continue;
          }
          presented.push({ sequence, cwd, paths: files.map((file: { path: string }) => file.path) });
          continue;
        }
        if (event.type !== "user/message" && event.type !== "assistant/message") continue;
        const declaredRole = event.type === "user/message" ? event.data.role : event.data.message?.role;
        if (declaredRole !== undefined && declaredRole !== (event.type === "user/message" ? "user" : "assistant")) { complete = false; reasons.push("DSH 消息事件与角色声明冲突，已排除"); continue; }
        const content = event.type === "user/message" ? event.data.content : event.data.message?.content;
        if (!Array.isArray(content)) { complete = false; reasons.push("部分 DSH 消息缺少可验证正文"); continue; }
        const parts: string[] = [];
        for (const block of content) {
          if (!block || typeof block !== "object" || typeof block.type !== "string") { complete = false; reasons.push("部分 DSH 消息包含无法解释的正文块"); continue; }
          if (block.type === "reasoning" || block.type === "tool-call" || (event.type === "user/message" && ["image", "file", "video", "audio"].includes(block.type))) continue;
          if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
          else { complete = false; reasons.push(`DSH ${block.type} 正文块未纳入文本历史读取`); }
        }
        const message = parts.join("\n").trim();
        if (event.type === "user/message" && message && turn !== undefined && (event.data.source === undefined || event.data.source === "user" || event.data.source?.kind === "user")) {
          tasks.push({ turn, sequence, user: message, cwd, text: "" });
        } else if (event.type === "assistant/message" && message) {
          for (const task of tasks.filter(task => task.turn === turn && !task.end && (event.data.turn === undefined || event.data.turn === task.turn))) task.text = message;
        }
        if (message) turns.push({ id: `${entry.id}:${event.seq}`, role: event.type === "user/message" ? "user" : "assistant", text: message, time: new Date(event.time).toISOString() });
      }
      return { session: { id: entry.id, title: entry.id, updatedAt: new Date(before.mtimeMs).toISOString() }, turns, complete, reasons: [...new Set(reasons)], ...(cwd ? { cwd } : {}), sequence, presented, tasks, failures };
    } catch (error) {
      return fail(error instanceof Error && /maximum output length|larger than/.test(error.message) ? "DSH 解压日志超过读取上限" : "DSH 会话日志无法按官方 v4 格式完整解析");
    }
  }

  private cursor(cursor: string | undefined, fingerprint: string, total: number, prefix: "dsh-list" | "dsh-read"): number | Error {
    if (cursor === undefined) return 0;
    const match = cursor.match(/^(dsh-list|dsh-read):([a-f0-9]{64}):(\d+)$/);
    if (!match || match[1] !== prefix || match[2] !== fingerprint) return new Error("DSH 历史游标无效或内容已变化");
    const offset = Number(match[3]);
    return Number.isSafeInteger(offset) && offset >= 0 && offset < total ? offset : new Error("DSH 历史游标位置无效");
  }

  private validate(query: SessionHistoryQuery, max: number): string | undefined {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > max) return `DSH 每页数量必须为 1–${max}`;
    if (query.cursor !== undefined && (typeof query.cursor !== "string" || !query.cursor.trim())) return "DSH 历史游标无效";
    return undefined;
  }

  private parseSince(value: unknown): string | Error | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return new Error("DSH since 必须是 ISO 8601 时间");
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) return new Error("DSH since 必须是有效的 ISO 8601 时间");
    return new Date(timestamp).toISOString();
  }
}

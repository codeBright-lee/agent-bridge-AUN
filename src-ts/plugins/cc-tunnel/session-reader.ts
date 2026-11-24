import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { SessionHistoryPage, SessionHistoryProvider, SessionHistoryQuery, SessionHistoryReadPage, SessionHistoryReadQuery, SessionHistorySession } from "../../session-history";
import { projectClaudeTranscript, type ClaudeTranscriptChange } from "./transcript";

interface ClaudeSdkSession {
  sessionId: string;
  summary: string;
  lastModified?: number;
  cwd?: string;
}
interface ClaudeSdk {
  listSessions(options: { dir: string; includeWorktrees: false; includeProgrammatic: false; limit: number }): Promise<ClaudeSdkSession[]>;
  getSessionMessages(sessionId: string, options: { dir: string }): Promise<unknown[]>;
}
type Cursor = { kind: "list" | "recent" | "read" | "read-recent"; scope: string; revision: string; offset: number; sessionId?: string };
type ChangesCursor = { kind: "changes"; scope: string; sessionId: string; anchor: string | null; fingerprint: string };
export type ClaudeReplyState = { status: "pending"; anchor?: string } | { status: "complete"; text: string; anchor: string } | { status: "invalid"; reason: string };
export interface ClaudeSessionChangesPage {
  session: SessionHistorySession;
  changes: ClaudeTranscriptChange[];
  cursor: string;
  hasMore: boolean;
  resetRequired: boolean;
  truncatedBefore: boolean;
  complete: boolean;
  missingReasons: string[];
  readAt: string;
}
export type ClaudeSdkLoader = () => Promise<ClaudeSdk>;
export interface ClaudeActiveSession { sessionId: string; cwd: string; title: string; updatedAt?: string; }
type ClaudeRecentSession = SessionHistorySession & { cwd: string };

const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<ClaudeSdk>;
const requireFromPlugin = createRequire(__filename);
const MAX_PROJECTS = 50;
const MAX_SESSIONS = 2_000;
const MAX_PAGE = 100;
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

async function loadClaudeSdk(): Promise<ClaudeSdk> {
  const entry = requireFromPlugin.resolve("@anthropic-ai/claude-agent-sdk");
  const metadata = JSON.parse(await readFile(join(dirname(entry), "package.json"), "utf8")) as { version?: unknown };
  if (metadata.version !== "0.3.300") throw new Error(`Claude Agent SDK 版本不匹配：需要 0.3.300，当前为 ${String(metadata.version)}`);
  const sdk = await dynamicImport(pathToFileURL(entry).href);
  if (typeof sdk.listSessions !== "function" || typeof sdk.getSessionMessages !== "function") throw new Error("Claude Agent SDK 缺少只读会话接口");
  return sdk;
}

function decodeCursor(value: string | undefined, kind: Cursor["kind"], scope: string, sessionId?: string): Cursor | undefined {
  if (value === undefined) return undefined;
  if (value.length > 4096) throw new Error("Claude 历史游标超出长度限制");
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Cursor;
    if (!parsed || parsed.kind !== kind || parsed.scope !== scope || !/^[a-f0-9]{64}$/.test(parsed.revision)
      || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || parsed.sessionId !== sessionId) throw new Error();
    return parsed;
  } catch { throw new Error("Claude 历史游标无效或不属于当前会话范围"); }
}

function encodeCursor(cursor: Cursor): string { return Buffer.from(JSON.stringify(cursor)).toString("base64url"); }
function decodeChangesCursor(value: string, scope: string, sessionId: string): ChangesCursor {
  if (value.length > 4096) throw new Error("Claude 增量游标超出长度限制");
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as ChangesCursor;
    if (!parsed || parsed.kind !== "changes" || parsed.scope !== scope || parsed.sessionId !== sessionId
      || parsed.anchor !== null && typeof parsed.anchor !== "string"
      || !/^[a-f0-9]{64}$/.test(parsed.fingerprint)) throw new Error();
    return parsed;
  } catch { throw new Error("Claude 增量游标无效或不属于当前会话范围"); }
}
function encodeChangesCursor(cursor: ChangesCursor): string { return Buffer.from(JSON.stringify(cursor)).toString("base64url"); }
function changeKey(change: ClaudeTranscriptChange): string { return JSON.stringify([change.sourceId, change.blockIndex]); }
function changesFingerprint(changes: ClaudeTranscriptChange[]): string {
  return createHash("sha256").update(JSON.stringify(changes.map(change => [change.sourceId, change.blockIndex, change.role, change.text]))).digest("hex");
}
function validLimit(value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`分页数量必须为 1 至 ${max}`);
  return value;
}
function validTime(value: unknown): string | undefined {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : undefined;
}
function recentOrder(left: SessionHistorySession, right: SessionHistorySession): number {
  return (right.updatedAt ? Date.parse(right.updatedAt) : -Infinity) - (left.updatedAt ? Date.parse(left.updatedAt) : -Infinity)
    || left.id.localeCompare(right.id);
}

export class ClaudeSessionReader implements SessionHistoryProvider {
  readonly mode = "all" as const;
  readonly limitation = "仅读取白名单项目中 Claude SDK 可重建的主会话用户与助理文字；不包含工具、思考或系统内容";
  readonly scope: string;
  readonly projects: readonly string[];
  readonly configRoot: string;

  private constructor(projects: string[], root: string, private readonly loadSdk: ClaudeSdkLoader) {
    this.projects = projects;
    this.configRoot = root;
    this.scope = `claude-projects:${createHash("sha256").update(JSON.stringify([root, projects])).digest("hex").slice(0, 32)}`;
  }

  static async create(config: Readonly<Record<string, unknown>>, loadSdk: ClaudeSdkLoader = loadClaudeSdk): Promise<ClaudeSessionReader> {
    const configured = config.projects;
    if (!Array.isArray(configured) || configured.length < 1 || configured.length > MAX_PROJECTS
      || configured.some(value => typeof value !== "string" || !isAbsolute(value) || /[\u0000-\u001f]/.test(value))) {
      throw new Error(`projects 必须是 1 至 ${MAX_PROJECTS} 个绝对路径组成的白名单`);
    }
    const configuredRoot = config.claudeConfigDir;
    if (configuredRoot !== undefined && (typeof configuredRoot !== "string" || !isAbsolute(configuredRoot) || /[\u0000-\u001f]/.test(configuredRoot))) {
      throw new Error("claudeConfigDir 必须是绝对路径");
    }

    const expectedRoot = resolve(typeof configuredRoot === "string" ? configuredRoot : process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
    const sdkRoot = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
    if (expectedRoot !== sdkRoot) throw new Error("SDK 使用进程级 CLAUDE_CONFIG_DIR；请将插件 claudeConfigDir 与后台环境保持一致");
    const projects: string[] = [];
    for (const value of configured) {
      const path = await realpath(value as string);
      if (!(await stat(path)).isDirectory()) throw new Error(`Claude 白名单项目不是目录：${value}`);
      if (projects.includes(path)) throw new Error(`Claude 白名单项目重复：${path}`);
      projects.push(path);
    }
    const root = await realpath(expectedRoot).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return expectedRoot;
      throw error;
    });
    await loadSdk();
    return new ClaudeSessionReader(projects, root, loadSdk);
  }

  async listSessions(query: SessionHistoryQuery): Promise<SessionHistoryPage> {
    const limit = validLimit(query.limit, 50);
    const cursor = decodeCursor(query.cursor, "list", this.scope);
    const { sessions, revision, missingReasons } = await this.discover();
    if (cursor && cursor.revision !== revision) throw new Error("Claude 会话目录已变化，旧游标失效，请重新列举");
    const offset = cursor?.offset ?? 0;
    const page = sessions.slice(offset, offset + limit).map(({ project: _project, ...session }) => session);
    const nextOffset = offset + page.length;
    const nextCursor = nextOffset < sessions.length ? encodeCursor({ kind: "list", scope: this.scope, revision, offset: nextOffset }) : undefined;
    const reasons = [...missingReasons];
    if (nextCursor) reasons.push("会话目录仍有后续分页");
    return { supported: true, sessions: page, ...(nextCursor ? { nextCursor } : {}), complete: reasons.length === 0, missingReasons: reasons, readAt: new Date().toISOString() };
  }

  async listRecentSessions(query: SessionHistoryQuery, active: ClaudeActiveSession[], ambiguousIds: ReadonlySet<string> = new Set()): Promise<SessionHistoryPage & { sessions: ClaudeRecentSession[] }> {
    const limit = validLimit(query.limit, 50);
    const cursor = decodeCursor(query.cursor, "recent", this.scope);
    const discovered = await this.discover();
    const merged = new Map<string, ClaudeRecentSession>(discovered.sessions.filter(session => !ambiguousIds.has(session.id))
      .map(({ project, ...session }) => [session.id, { ...session, cwd: project }]));
    const missingReasons = [...discovered.missingReasons];
    for (const session of active) {
      if (ambiguousIds.has(session.sessionId) || discovered.ambiguousIds.has(session.sessionId)) continue;
      const cwd = await this.activeProject(session);
      const prior = merged.get(session.sessionId);
      if (prior && prior.cwd !== cwd) {
        merged.delete(session.sessionId);
        missingReasons.push(`会话 ${session.sessionId} 的活动会话项目与历史项目不一致，已从话题目录排除`);
        continue;
      }
      const updatedAt = [prior?.updatedAt, validTime(session.updatedAt)].filter((value): value is string => value !== undefined)
        .sort((left, right) => Date.parse(left) - Date.parse(right)).at(-1);
      merged.set(session.sessionId, { id: session.sessionId, title: prior?.title ?? session.title, cwd, ...(updatedAt ? { updatedAt } : {}) });
    }
    const sessions = [...merged.values()].sort(recentOrder);
    if (ambiguousIds.size) missingReasons.push("部分 Claude 会话对应多个活动进程，已从话题目录排除，未猜测终端");
    const revision = createHash("sha256").update(JSON.stringify([this.scope, sessions, missingReasons])).digest("hex");
    if (cursor && cursor.revision !== revision) throw new Error("Claude 会话目录已变化，旧游标失效，请重新列举");
    const offset = cursor?.offset ?? 0;
    if (offset > sessions.length) throw new Error("Claude 目录游标超出当前会话数量");
    const page = sessions.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const nextCursor = nextOffset < sessions.length ? encodeCursor({ kind: "recent", scope: this.scope, revision, offset: nextOffset }) : undefined;
    return { supported: true, sessions: page, ...(nextCursor ? { nextCursor } : {}), complete: missingReasons.length === 0 && !nextCursor, missingReasons, readAt: new Date().toISOString() };
  }

  async readSession(query: SessionHistoryReadQuery, active?: ClaudeActiveSession): Promise<SessionHistoryReadPage> {
    return this.readHistory(query, active, false);
  }

  async readRecentSession(query: SessionHistoryReadQuery, active?: ClaudeActiveSession): Promise<SessionHistoryReadPage> {
    return this.readHistory(query, active, true);
  }

  private async readHistory(query: SessionHistoryReadQuery, active: ClaudeActiveSession | undefined, recent: boolean): Promise<SessionHistoryReadPage> {
    const limit = validLimit(query.limit, MAX_PAGE);
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(query.sessionId)) throw new Error("Claude 会话 ID 格式无效");
    const kind = recent ? "read-recent" : "read";
    const cursor = decodeCursor(query.cursor, kind, this.scope, query.sessionId);
    const discovered = await this.discover();
    const target = await this.exactSession(discovered.sessions, query.sessionId, active, discovered.ambiguousIds);
    const project = target.project;
    const sdk = await this.loadSdk();
    const messages = await sdk.getSessionMessages(query.sessionId, { dir: project });
    const transcript = projectClaudeTranscript(messages);
    if (cursor && cursor.revision !== transcript.revision) throw new Error("Claude 会话历史已变化，旧游标失效，请重新读取");
    const offset = cursor?.offset ?? (recent ? transcript.turns.length : 0);
    if (offset > transcript.turns.length) throw new Error("Claude 历史游标超出当前会话长度");
    const turns = recent ? transcript.turns.slice(Math.max(0, offset - limit), offset) : transcript.turns.slice(offset, offset + limit);
    const nextOffset = recent ? offset - turns.length : offset + turns.length;
    const nextCursor = (recent ? nextOffset > 0 : nextOffset < transcript.turns.length)
      ? encodeCursor({ kind, scope: this.scope, revision: transcript.revision, sessionId: query.sessionId, offset: nextOffset }) : undefined;
    const missingReasons = [...new Set([...discovered.missingReasons, ...transcript.missingReasons])];
    if (nextCursor) missingReasons.push("会话历史仍有后续分页");
    const session: SessionHistorySession = { id: target.id, title: target.title, ...(target.updatedAt ? { updatedAt: target.updatedAt } : {}), ...(recent ? { cwd: project } : {}) };
    return { supported: true, session, turns, ...(nextCursor ? { nextCursor } : {}), complete: missingReasons.length === 0, missingReasons, readAt: new Date().toISOString() };
  }

  async readRequestReply(sessionId: string, requestId: string, projectPath: string): Promise<ClaudeReplyState> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)
      || !isAbsolute(projectPath) || /[\u0000-\u001f\u007f]/.test(projectPath)) return { status: "invalid", reason: "Claude 会话、项目或请求关联标识无效" };
    let project: string;
    try { project = await realpath(projectPath); }
    catch { return { status: "invalid", reason: "Claude 活动会话项目目录不可用" }; }
    if (!this.projects.includes(project)) return { status: "invalid", reason: "Claude 活动会话项目不在白名单中" };
    const sdk = await this.loadSdk();
    const rawMessages = await sdk.getSessionMessages(sessionId, { dir: project });
    const transcript = projectClaudeTranscript(rawMessages);
    if (!transcript.complete) return { status: "invalid", reason: `Claude 会话转录不完整：${transcript.missingReasons.join("；")}` };
    const marker = `<!-- cc-tunnel-request:${requestId} -->`;
    const userTurns = transcript.turns.map((turn, index) => ({ turn, index }))
      .filter(({ turn }) => turn.role === "user" && turn.text.includes(marker));
    if (userTurns.length > 1) return { status: "invalid", reason: "Claude 转录中出现重复请求关联标记" };
    if (!userTurns.length) return { status: "pending" };
    const anchor = createHash("sha256").update(JSON.stringify(transcript.turns.slice(0, userTurns[0].index + 1))).digest("hex");

    const rows = new Map<string, Record<string, unknown>>();
    for (const item of rawMessages) {
      if (!record(item) || typeof item.uuid !== "string") continue;
      rows.set(item.uuid, item);
    }
    const reply: string[] = [];
    const start = userTurns[0].index + 1;
    for (const turn of transcript.turns.slice(start)) {
      if (turn.role === "user") return { status: "invalid", reason: "Claude 在回复该 AUN 请求前接收了另一条用户输入" };
      reply.push(turn.text);
      const row = turn.id ? rows.get(turn.id) : undefined;
      const message = row && record(row.message) ? row.message : undefined;
      if (message?.stop_reason === "end_turn") {
        const text = reply.join("\n").trim();
        return text && text.length <= 60_000 ? { status: "complete", text, anchor } : { status: "invalid", reason: "Claude 回复为空或超过 60,000 字符上限" };
      }
      if (message?.stop_reason && message.stop_reason !== "tool_use") return { status: "invalid", reason: `Claude 回合未正常完成：${String(message.stop_reason)}` };
    }
    return { status: "pending", anchor };
  }

  async readChanges(query: { sessionId: string; cursor?: string; limit: number }, active?: ClaudeActiveSession): Promise<ClaudeSessionChangesPage> {
    const limit = validLimit(query.limit, MAX_PAGE);
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(query.sessionId)) throw new Error("Claude 会话 ID 格式无效");
    const cursor = query.cursor === undefined ? undefined : decodeChangesCursor(query.cursor, this.scope, query.sessionId);
    const discovered = await this.discover();
    const target = await this.exactSession(discovered.sessions, query.sessionId, active, discovered.ambiguousIds);
    const sdk = await this.loadSdk();
    const transcript = projectClaudeTranscript(await sdk.getSessionMessages(query.sessionId, { dir: target.project }));
    const changes = transcript.changes;
    const missingReasons = [...new Set([...discovered.missingReasons, ...transcript.missingReasons])];
    const session: SessionHistorySession = { id: target.id, title: target.title, ...(target.updatedAt ? { updatedAt: target.updatedAt } : {}) };
    if (!cursor) {
      const messageIds = [...new Set(changes.map(change => change.sourceId))];
      const selectedIds = new Set(messageIds.slice(-limit));
      const start = changes.findIndex(change => selectedIds.has(change.sourceId));
      let page = start < 0 ? [] : changes.slice(start).filter(change => selectedIds.has(change.sourceId));
      let truncatedBefore = messageIds.length > limit;
      if (page.length > MAX_PAGE) {
        page = page.slice(-MAX_PAGE);
        truncatedBefore = true;
        missingReasons.push(`首次镜像文字块超过 ${MAX_PAGE} 条上限，已限制为最近 ${MAX_PAGE} 条文字块`);
      }
      if (messageIds.length > limit) missingReasons.push(`首次镜像仅返回最近 ${limit} 条消息`);
      const anchor = page.length ? changeKey(page.at(-1)!) : null;
      return { session, changes: page, cursor: encodeChangesCursor({ kind: "changes", scope: this.scope, sessionId: query.sessionId, anchor, fingerprint: changesFingerprint(changes.slice(0, anchor === null ? 0 : changes.length)) }), hasMore: false, resetRequired: false, truncatedBefore, complete: missingReasons.length === 0 && !truncatedBefore, missingReasons, readAt: new Date().toISOString() };
    }

    const anchorIndex = cursor.anchor === null ? -1 : changes.findIndex(change => changeKey(change) === cursor.anchor);
    if (cursor.anchor !== null && anchorIndex < 0
      || changesFingerprint(changes.slice(0, anchorIndex + 1)) !== cursor.fingerprint) {
      return { session, changes: [], cursor: "", hasMore: false, resetRequired: true, truncatedBefore: false, complete: false,
        missingReasons: [...missingReasons, "Claude 会话在同步锚点前发生分支、压缩或截断，需显式重建镜像"], readAt: new Date().toISOString() };
    }
    const pending = changes.slice(anchorIndex + 1);
    const page = pending.slice(0, limit);
    const nextIndex = anchorIndex + page.length;
    const nextAnchor = nextIndex < 0 ? null : changeKey(changes[nextIndex]);
    const nextCursor = encodeChangesCursor({ kind: "changes", scope: this.scope, sessionId: query.sessionId, anchor: nextAnchor, fingerprint: changesFingerprint(changes.slice(0, nextIndex + 1)) });
    return { session, changes: page, cursor: nextCursor, hasMore: pending.length > page.length, resetRequired: false, truncatedBefore: false,
      complete: missingReasons.length === 0 && pending.length <= page.length, missingReasons, readAt: new Date().toISOString() };
  }

  private async exactSession(sessions: Array<SessionHistorySession & { project: string }>, sessionId: string,
    active?: ClaudeActiveSession, ambiguousIds?: ReadonlySet<string>): Promise<SessionHistorySession & { project: string }> {
    const matches = sessions.filter(session => session.id === sessionId);
    if (ambiguousIds?.has(sessionId) || matches.length > 1) throw new Error("Claude 会话在多个白名单项目中重复，拒绝猜测项目");
    if (active && active.sessionId !== sessionId) throw new Error("Claude 活动会话 ID 不匹配");
    const project = active ? await this.activeProject(active) : undefined;
    if (matches.length === 1) {
      if (project && project !== matches[0].project) throw new Error("Claude 活动会话项目与历史项目不一致");
      return matches[0];
    }
    // 新开的交互终端在首条用户消息前可能还没有 SDK 目录记录，调用方须先核验活动进程。
    if (!active || !project) throw new Error("Claude 会话不存在于当前项目白名单");
    return { id: sessionId, title: active.title, project };
  }

  private async activeProject(active: ClaudeActiveSession): Promise<string> {
    if (!isAbsolute(active.cwd) || /[\u0000-\u001f\u007f]/.test(active.cwd)) throw new Error("Claude 活动会话项目路径无效");
    const project = await realpath(active.cwd);
    if (!this.projects.includes(project)) throw new Error("Claude 活动会话项目不在白名单中");
    return project;
  }

  private async discover(): Promise<{ sessions: Array<SessionHistorySession & { project: string }>; revision: string; missingReasons: string[]; ambiguousIds: Set<string> }> {
    const sdk = await this.loadSdk();
    const sessions: Array<SessionHistorySession & { project: string }> = [];
    const sessionProjects = new Map<string, string>();
    const ambiguousIds = new Set<string>();
    const missingReasons: string[] = [];
    for (const project of this.projects) {
      let entries: ClaudeSdkSession[];
      try { entries = await sdk.listSessions({ dir: project, includeWorktrees: false, includeProgrammatic: false, limit: MAX_SESSIONS }); }
      catch (error) { missingReasons.push(`项目 ${project} 的 Claude 会话目录读取失败：${error instanceof Error ? error.message : String(error)}`); continue; }
      if (!Array.isArray(entries)) { missingReasons.push(`项目 ${project} 的 Claude 会话目录结构无效`); continue; }
      if (entries.length >= MAX_SESSIONS) missingReasons.push(`项目 ${project} 的会话目录达到 ${MAX_SESSIONS} 条扫描上限`);
      for (const item of entries) {
        if (!item || typeof item.sessionId !== "string" || !item.sessionId.trim() || typeof item.summary !== "string"
          || item.cwd !== undefined && typeof item.cwd !== "string") {
          missingReasons.push(`项目 ${project} 返回了无法验证的会话条目`);
          continue;
        }
        if (item.cwd) {
          let cwd: string;
          try { cwd = await realpath(item.cwd); } catch { missingReasons.push(`会话 ${item.sessionId} 的项目路径无法核验`); continue; }
          if (cwd !== project) { missingReasons.push(`会话 ${item.sessionId} 的项目路径与白名单不一致`); continue; }
        }
        if (sessionProjects.has(item.sessionId)) {
          ambiguousIds.add(item.sessionId);
          missingReasons.push(`会话 ${item.sessionId} 同时出现在多个白名单项目中，已跳过`);
          continue;
        }
        sessionProjects.set(item.sessionId, project);
        const updatedAt = typeof item.lastModified === "number" ? validTime(item.lastModified) : undefined;
        if (!updatedAt) missingReasons.push(`会话 ${item.sessionId} 缺少可信更新时间，已排到有时间的会话之后`);
        sessions.push({ id: item.sessionId, title: item.summary || item.sessionId, ...(updatedAt ? { updatedAt } : {}), project });
      }
    }
    const uniqueSessions = sessions.filter(session => !ambiguousIds.has(session.id)).sort(recentOrder);
    const revision = createHash("sha256").update(JSON.stringify([this.scope, missingReasons, uniqueSessions.map(({ id, title, updatedAt, project }) => [id, title, updatedAt, project])])).digest("hex");
    return { sessions: uniqueSessions, revision, missingReasons: [...new Set(missingReasons)], ambiguousIds };
  }
}

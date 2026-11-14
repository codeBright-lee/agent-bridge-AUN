import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { abortable, type AgentResponse, type SessionControlRequest } from "./agent";
import type { ChannelMessage } from "./channel";

export interface ChannelSession { source: string; logicalSessionId: string; agentPlugin: string; sessionId: string; updatedAt: string; name?: string; newSession?: boolean; }
export interface ChannelRunResult extends AgentResponse {
  source?: string;
  logicalSessionId?: string;
  agentPlugin?: string;
  request?: ChannelMessage;
  response?: AgentResponse;
}
export function channelSourceKey(message: ChannelMessage): string {
  return JSON.stringify([message.channel, message.recipientId || "", message.chatId || "", message.peerId, message.threadId || ""]);
}
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const validName = (value: unknown): value is string => typeof value === "string" && Array.from(value).length <= 80 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const validSession = (value: unknown): value is ChannelSession => {
  if (!isRecord(value)) return false;
  return [value.source, value.agentPlugin, value.sessionId, value.updatedAt].every(item => typeof item === "string")
    && (value.name === undefined || validName(value.name))
    && (value.newSession === undefined || typeof value.newSession === "boolean");
};
const unsupportedCommands = /^(?:\/(?:s|session|slist|name|rename|del|status|stop|pause|resume|compact|fork|rewind|rw|repair|renew))(?:[ \t]+[^\r\n]*)?$/;
const commandError = (error: unknown): string => error instanceof Error ? error.message : String(error);

export interface ChannelSessionCommandOptions {
  busy?: boolean;
  deleteSession?: (entry: ChannelSession) => Promise<void>;
}

interface CommandSnapshot {
  createdAt: number;
  signature: string;
  entries: ChannelSession[];
}

export class ChannelSessions {
  private sessions: Record<string, ChannelSession> = {};
  private active: Record<string, string> = {};
  private loaded?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly snapshots = new Map<string, CommandSnapshot>();
  constructor(private readonly directory: string) {}

  private async load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const data = JSON.parse(await readFile(join(this.directory, "channel-sessions.json"), "utf8"));
        if (!isRecord(data)) throw new Error("通道会话文件格式无效");
        const sessions: Record<string, ChannelSession> = {};
        const active: Record<string, string> = {};
        if (data.version === 1) {
          if (!isRecord(data.sessions) || !isRecord(data.active)) throw new Error("通道会话文件格式无效");
          for (const [id, entry] of Object.entries(data.sessions)) {
            if (!validSession(entry) || entry.logicalSessionId !== id || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new Error("通道会话记录无效");
            sessions[id] = entry;
          }
          for (const [source, id] of Object.entries(data.active)) {
            if (typeof id !== "string" || sessions[id]?.source !== source) throw new Error("通道活动绑定无效");
            active[source] = id;
          }
        } else {
          for (const [source, entry] of Object.entries(data)) {
            if (!validSession(entry) || entry.source !== source) throw new Error("通道会话记录无效");
            const logicalSessionId = randomUUID();
            sessions[logicalSessionId] = { ...entry, logicalSessionId };
            active[source] = logicalSessionId;
          }
        }
        if (data.version !== 1) await this.persist(active, sessions);
        else { this.sessions = sessions; this.active = active; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { this.loaded = undefined; throw error; }
      }
    })();
    await this.loaded;
  }

  private async persist(active: Record<string, string>, sessions: Record<string, ChannelSession>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const file = join(this.directory, "channel-sessions.json");
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 1, active, sessions }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      signal?.throwIfAborted();
      // 检查取消后同步提交并发布绑定，避免异步间隙写回迟到结果。
      renameSync(temporary, file);
      this.active = active;
      this.sessions = sessions;
    } finally { await rm(temporary, { force: true }); }
  }

  private save(entry: ChannelSession, signal?: AbortSignal): Promise<void> {
    const save = this.writes.catch(() => {}).then(async () => {
      signal?.throwIfAborted();
      await this.persist({ ...this.active, [entry.source]: entry.logicalSessionId }, { ...this.sessions, [entry.logicalSessionId]: entry }, signal);
    });
    this.writes = save;
    return abortable(save, signal);
  }

  private async saveDirectory(change: () => Promise<void>): Promise<void> {
    const save = this.writes.catch(() => {}).then(change);
    this.writes = save;
    await save;
  }

  async list(): Promise<ChannelSession[]> { await this.load(); return Object.values(this.sessions).map(entry => ({ ...entry })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }

  isBusy(source: string): boolean { return this.pending.has(source); }

  async current(message: ChannelMessage, agentPlugin: string, signal?: AbortSignal): Promise<ChannelSession> {
    signal?.throwIfAborted();
    await abortable(this.load(), signal);
    signal?.throwIfAborted();
    const source = channelSourceKey(message);
    const current = this.writes.catch(() => {}).then(async () => {
      signal?.throwIfAborted();
      const entry = this.sessions[this.active[source]];
      if (entry?.agentPlugin === agentPlugin) return { ...entry };
      const next = { source, logicalSessionId: randomUUID(), agentPlugin, sessionId: randomUUID(), updatedAt: new Date().toISOString(), newSession: true };
      signal?.throwIfAborted();
      await this.persist({ ...this.active, [source]: next.logicalSessionId }, { ...this.sessions, [next.logicalSessionId]: next }, signal);
      signal?.throwIfAborted();
      return { ...next };
    });
    this.writes = current.then(() => undefined, () => undefined);
    return abortable(current, signal);
  }

  async run(message: ChannelMessage, agentPlugin: string, call: (sessionId: string, newSession: boolean, logicalSessionId: string) => Promise<AgentResponse>, control?: (request: SessionControlRequest) => Promise<AgentResponse>, signal?: AbortSignal): Promise<ChannelRunResult> {
    const source = channelSourceKey(message);
    const hasAttachments = Boolean(message.attachments?.length);
    const commandText = agentPlugin === "manager" ? "" : message.text?.trim() ?? "";
    const command = hasAttachments ? undefined : commandText.match(/^\/new(?:[ \t]+([^\r\n]+))?$/);
    const unsupported = hasAttachments ? undefined : commandText.match(unsupportedCommands);
    if (unsupported) return { text: `会话命令 ${unsupported[0].split(/[ \t]/, 1)[0]} 本期暂不支持` };
    if (!hasAttachments && /^\/clear(?:[ \t]+[^\r\n]*)?$/.test(commandText ?? "")) return { text: "/clear 已移除，请使用 /new 新建会话" };
    if (!hasAttachments && commandText === "/help") return { text: [
      control ? "/new [名称]：新建并切换会话" : "/new [名称]：当前 Agent 插件不支持新建会话",
      "话题中不支持 /new；/renew 及其他会话命令当前暂不支持",
      "/clear 已移除，请使用 /new",
    ].join("\n") };
    if (command && command[1]?.trim() && !validName(command[1].trim())) return { text: "会话名称无效：最多 80 个字符，不能包含换行或控制字符" };
    if (command && message.threadId) return { text: "话题中不支持 /new，请使用 /renew 轮换话题会话（当前尚未支持）" };
    if (command && !control) return { text: "当前 Agent 插件不支持新建会话" };
    if (command && this.pending.has(source)) throw new Error("当前会话正在执行任务，请等待完成后再新建会话");
    const previous = this.pending.get(source) ?? Promise.resolve();
    const turn = abortable(previous.catch(() => {}), signal).then(async () => {
      signal?.throwIfAborted();
      await abortable(this.load(), signal);
      signal?.throwIfAborted();
      const writes = this.writes;
      await abortable(writes.catch(() => {}), signal);
      signal?.throwIfAborted();
      const active = this.sessions[this.active[source]];
      const entry = !command && active?.agentPlugin === agentPlugin ? active : undefined;
      const sessionId = entry?.sessionId ?? randomUUID();
      const logicalSessionId = entry?.logicalSessionId ?? randomUUID();
      const response = command
        ? await abortable(control!({ operation: "new", sessionId, ...(command[1]?.trim() ? { name: command[1].trim() } : {}), ...(signal ? { signal } : {}) }), signal)
        : await abortable(call(sessionId, !entry || entry.newSession === true, logicalSessionId), signal);
      signal?.throwIfAborted();
      if (command && (typeof response.sessionId !== "string" || !response.sessionId.trim())) throw new Error("插件未返回有效的新会话标识，原会话绑定保持不变");
      const next = { source, logicalSessionId, agentPlugin, sessionId: response.sessionId || sessionId, updatedAt: new Date().toISOString(), ...(command ? { ...(command[1]?.trim() ? { name: command[1].trim() } : {}), newSession: true } : entry?.name ? { name: entry.name } : {}) };
      signal?.throwIfAborted();
      await this.save(next, signal);
      signal?.throwIfAborted();
      return command ? response : { ...response, source, logicalSessionId: next.logicalSessionId, agentPlugin, request: message, response };
    });
    this.pending.set(source, turn);
    try { return await turn; } finally { if (this.pending.get(source) === turn) this.pending.delete(source); }
  }

  /** 处理个人助理专属的轻量会话命令。 */
  async command(message: ChannelMessage, agentPlugin: string, control?: (request: SessionControlRequest) => Promise<AgentResponse>, options: ChannelSessionCommandOptions = {}): Promise<AgentResponse | undefined> {
    if (message.attachments?.length) return undefined;
    const text = message.text?.trim() ?? "";
    const match = text.match(/^\/(list|switch|name|rename|current|status|history|delete|help)(?:[ \t]+([^\r\n]*))?$/);
    if (!match) return undefined;
    const operation = match[1];
    const argument = match[2]?.trim() ?? "";
    const source = channelSourceKey(message);
    const busy = Boolean(options.busy || this.isBusy(source));
    if (message.threadId && !["status", "current", "history", "help"].includes(operation)) return { text: "话题中不支持此命令，仅支持 /stop、/status、/current、/history、/help" };
    if (["switch", "name", "rename", "delete"].includes(operation) && busy) return { text: "当前会话正在执行任务，请先使用 /stop 后再修改会话目录" };
    try {
      await this.load();
      if (operation === "help") {
        if (argument) return { text: "用法：/help" };
        return { text: [
        "/new [名称]：新建并切换会话",
        "/stop：停止当前任务；/cancel：停止并新建会话",
        "/list：列出本来源的个人助理会话",
        "/switch <编号|完整ID>：切换会话",
        "/name <名称>、/rename <名称>：修改当前会话名称",
        "/current：显示当前会话",
        "/status：显示绑定和执行状态",
        "/history [1-50]：查看保留的成功历史",
        "/delete <编号|完整ID>：删除非当前会话",
        "/help：查看会话命令帮助",
        "话题中仅允许 /stop、/status、/current、/history、/help；列表按来源和 Agent 插件隔离。",
        "任务执行中请先 /stop，或使用 /cancel 停止并新建。",
      ].join("\n") };
      }
      const entries = this.entriesFor(source, agentPlugin);
      const current = this.sessions[this.active[source]]?.agentPlugin === agentPlugin ? this.sessions[this.active[source]] : undefined;
      if (operation === "list") {
        if (argument) return { text: "用法：/list" };
        this.snapshots.set(this.snapshotKey(source, agentPlugin), { createdAt: Date.now(), signature: this.directorySignature(source, agentPlugin), entries: entries.map(entry => ({ ...entry })) });
        if (!entries.length) return { text: "当前没有个人助理会话" };
        return { text: entries.map((entry, index) => `${index + 1}. ${entry.name || "未命名"} ${entry.logicalSessionId}${entry.logicalSessionId === current?.logicalSessionId ? " 当前" : ""} ${entry.updatedAt}`).join("\n") };
      }
      if (operation === "current") {
        if (argument) return { text: "用法：/current" };
        return { text: current ? `当前会话：${current.name || "未命名"}\n逻辑 ID：${current.logicalSessionId}` : "当前没有个人助理会话" };
      }
      if (operation === "status") {
        if (argument) return { text: "用法：/status" };
        const base = current ? `当前会话：${current.name || "未命名"}（${current.logicalSessionId}）\n状态：${busy ? "正在执行" : "空闲"}` : `当前没有个人助理会话\n状态：${busy ? "正在执行" : "空闲"}`;
        if (!control) return { text: base };
        try {
          const result = await control({ operation: "status", sessionId: current?.sessionId ?? "" });
          return { text: result.text ? `${base}\n${result.text}` : base };
        } catch (error) { return { text: `${base}\n状态查询失败：${commandError(error)}` }; }
      }
      if (operation === "history") {
        if (argument && !/^(?:[1-9]|[1-4]\d|50)$/.test(argument)) return { text: "用法：/history [1-50]" };
        if (!current) return { text: "当前没有个人助理会话" };
        if (!control) return { text: "当前插件暂不支持读取历史" };
        try {
          const result = await control({ operation: "history", sessionId: current.sessionId, limit: argument ? Number(argument) : 10 });
          return result;
        } catch (error) { return { text: `历史读取失败：${commandError(error)}` }; }
      }
      if (operation === "name" || operation === "rename") {
        if (!argument || !validName(argument)) return { text: "名称无效：用法 /name <名称>，最多 80 个字符且不能包含换行或控制字符" };
        if (!current) return { text: "当前没有可重命名的个人助理会话" };
        await this.saveDirectory(async () => {
          this.assertMutable(source, options);
          const entry = this.sessions[this.active[source]];
          if (entry?.agentPlugin !== agentPlugin) throw new Error("当前会话绑定已改变，请重试");
          const next = { ...entry, name: argument, updatedAt: new Date().toISOString() };
          await this.persist({ ...this.active }, { ...this.sessions, [next.logicalSessionId]: next });
        });
        return { text: `会话名称已改为：${argument}` };
      }
      if (!argument) return { text: `用法：/${operation} <编号或完整 ID>` };
      const selected = this.resolveEntry(source, agentPlugin, argument);
      if (!selected) return { text: "会话不存在、不属于当前来源，或完整 ID 无效，请先运行 /list" };
      if (operation === "switch") {
        await this.saveDirectory(async () => {
          this.assertMutable(source, options);
          const entry = this.resolveEntry(source, agentPlugin, argument);
          if (!entry) throw new Error("会话不存在或不属于当前来源");
          await this.persist({ ...this.active, [source]: entry.logicalSessionId }, { ...this.sessions });
        });
        return { text: `已切换到会话：${selected.name || "未命名"}（${selected.logicalSessionId}）` };
      }
      if (!options.deleteSession) return { text: "当前插件未提供会话删除能力" };
      if (selected.logicalSessionId === current?.logicalSessionId) return { text: "不能删除当前会话，请先使用 /new 或 /switch 切换" };
      try {
        await this.saveDirectory(async () => {
          this.assertMutable(source, options);
          const entry = this.resolveEntry(source, agentPlugin, argument);
          if (!entry) throw new Error("会话不存在或不属于当前来源");
          if (entry.logicalSessionId === this.active[source]) throw new Error("不能删除当前会话，请先使用 /new 或 /switch 切换");
          await options.deleteSession!({ ...entry });
          const sessions = { ...this.sessions }; delete sessions[entry.logicalSessionId];
          await this.persist({ ...this.active }, sessions);
        });
      } catch (error) { return { text: `删除失败：${commandError(error)}；绑定仍保留，可重试` }; }
      return { text: `已删除会话：${selected.name || selected.logicalSessionId}` };
    } catch (error) {
      return { text: `会话命令失败：${commandError(error)}` };
    }
  }

  private snapshotKey(source: string, agentPlugin: string): string { return `${source}\u0000${agentPlugin}`; }

  private assertMutable(source: string, options: ChannelSessionCommandOptions): void {
    if (options.busy || this.isBusy(source)) throw new Error("当前会话正在执行任务，请先使用 /stop 后再修改会话目录");
  }

  private directorySignature(source: string, agentPlugin: string): string {
    return JSON.stringify([this.sessions[this.active[source]]?.agentPlugin === agentPlugin ? this.active[source] : undefined, this.entriesFor(source, agentPlugin)]);
  }

  private entriesFor(source: string, agentPlugin: string): ChannelSession[] {
    return Object.values(this.sessions).filter(entry => entry.source === source && entry.agentPlugin === agentPlugin).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private resolveEntry(source: string, agentPlugin: string, value: string): ChannelSession | undefined {
    const entries = this.entriesFor(source, agentPlugin);
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return entries.find(entry => entry.logicalSessionId === value);
    if (!/^[1-9]\d*$/.test(value)) throw new Error("会话编号无效，请使用 /list 中的正整数编号或完整 ID");
    const snapshot = this.snapshots.get(this.snapshotKey(source, agentPlugin));
    if (!snapshot) throw new Error("请先运行 /list，再使用会话编号");
    if (Date.now() - snapshot.createdAt > 300_000) throw new Error("会话编号已过期，请重新运行 /list");
    if (snapshot.signature !== this.directorySignature(source, agentPlugin)) throw new Error("会话目录已变化，请重新运行 /list");
    const entry = snapshot.entries[Number(value) - 1];
    if (!entry) throw new Error("会话编号无效，已超出列表范围，请重新运行 /list");
    return entry && this.sessions[entry.logicalSessionId]?.source === source && this.sessions[entry.logicalSessionId]?.agentPlugin === agentPlugin ? { ...this.sessions[entry.logicalSessionId] } : undefined;
  }

  async switchTo(message: ChannelMessage, agentPlugin: string, activate: (logicalSessionId: string) => Promise<AgentResponse>, signal?: AbortSignal): Promise<ChannelRunResult> {
    const source = channelSourceKey(message);
    if (this.pending.has(source)) throw new Error("当前会话正在执行任务，请等待完成后再切换历史会话");
    const turn = Promise.resolve().then(async () => {
      await abortable(this.load(), signal);
      signal?.throwIfAborted();
      const logicalSessionId = randomUUID();
      const response = await abortable(activate(logicalSessionId), signal);
      signal?.throwIfAborted();
      if (typeof response.sessionId !== "string" || !response.sessionId.trim()) throw new Error("历史会话切换未返回有效的后端会话标识，原活动会话保持不变");
      const next = { source, logicalSessionId, agentPlugin, sessionId: response.sessionId, updatedAt: new Date().toISOString() };
      await this.save(next, signal);
      return { ...response, source, logicalSessionId, agentPlugin };
    });
    this.pending.set(source, turn);
    try { return await turn; } finally { if (this.pending.get(source) === turn) this.pending.delete(source); }
  }
}

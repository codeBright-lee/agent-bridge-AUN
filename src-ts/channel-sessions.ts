import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentResponse, SessionControlRequest } from "./agent";
import type { ChannelMessage } from "./channel";

export interface ChannelSession { source: string; logicalSessionId: string; agentPlugin: string; sessionId: string; updatedAt: string; newSession?: boolean; }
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
const validSession = (value: unknown): value is ChannelSession => {
  if (!isRecord(value)) return false;
  return [value.source, value.agentPlugin, value.sessionId, value.updatedAt].every(item => typeof item === "string")
    && (value.newSession === undefined || typeof value.newSession === "boolean");
};
const unsupportedCommands = /^(?:\/(?:s|session|slist|name|rename|del|status|stop|pause|resume|compact|fork|rewind|rw|repair|renew))(?:[ \t]+[^\r\n]*)?$/;

export class ChannelSessions {
  private sessions: Record<string, ChannelSession> = {};
  private active: Record<string, string> = {};
  private loaded?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private readonly pending = new Map<string, Promise<unknown>>();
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

  private async persist(active: Record<string, string>, sessions: Record<string, ChannelSession>): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const file = join(this.directory, "channel-sessions.json");
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 1, active, sessions }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
    this.active = active;
    this.sessions = sessions;
  }

  private save(entry: ChannelSession): Promise<void> {
    const save = this.writes.catch(() => {}).then(() => this.persist({ ...this.active, [entry.source]: entry.logicalSessionId }, { ...this.sessions, [entry.logicalSessionId]: entry }));
    this.writes = save;
    return save;
  }

  async list(): Promise<ChannelSession[]> { await this.load(); return Object.values(this.sessions).map(entry => ({ ...entry })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }

  isBusy(source: string): boolean { return this.pending.has(source); }

  async current(message: ChannelMessage, agentPlugin: string): Promise<ChannelSession> {
    await this.load();
    const source = channelSourceKey(message);
    const current = this.writes.catch(() => {}).then(async () => {
      const entry = this.sessions[this.active[source]];
      if (entry) return { ...entry };
      const next = { source, logicalSessionId: randomUUID(), agentPlugin, sessionId: randomUUID(), updatedAt: new Date().toISOString(), newSession: true };
      await this.persist({ ...this.active, [source]: next.logicalSessionId }, { ...this.sessions, [next.logicalSessionId]: next });
      return { ...next };
    });
    this.writes = current.then(() => undefined, () => undefined);
    return current;
  }

  async run(message: ChannelMessage, agentPlugin: string, call: (sessionId: string, newSession: boolean, logicalSessionId: string) => Promise<AgentResponse>, control?: (request: SessionControlRequest) => Promise<AgentResponse>): Promise<ChannelRunResult> {
    const source = channelSourceKey(message);
    const hasAttachments = Boolean(message.attachments?.length);
    const command = hasAttachments ? undefined : message.text?.trim().match(/^\/new(?:[ \t]+([^\r\n]+))?$/);
    const unsupported = hasAttachments ? undefined : message.text?.trim().match(unsupportedCommands);
    if (unsupported) return { text: `会话命令 ${unsupported[0].split(/[ \t]/, 1)[0]} 本期暂不支持` };
    if (!hasAttachments && /^\/clear(?:[ \t]+[^\r\n]*)?$/.test(message.text?.trim() ?? "")) return { text: "/clear 已移除，请使用 /new 新建会话" };
    if (!hasAttachments && message.text?.trim() === "/help") return { text: [
      control ? "/new [名称]：新建并切换会话" : "/new [名称]：当前 Agent 插件不支持新建会话",
      "话题中不支持 /new；/renew 及其他会话命令当前暂不支持",
      "/clear 已移除，请使用 /new",
    ].join("\n") };
    if (command && message.threadId) return { text: "话题中不支持 /new，请使用 /renew 轮换话题会话（当前尚未支持）" };
    if (command && !control) return { text: "当前 Agent 插件不支持新建会话" };
    if (command && this.pending.has(source)) throw new Error("当前会话正在执行任务，请等待完成后再新建会话");
    const previous = this.pending.get(source) ?? Promise.resolve();
    const turn = previous.catch(() => {}).then(async () => {
      await this.load();
      const active = this.sessions[this.active[source]];
      const entry = !command && active?.agentPlugin === agentPlugin ? active : undefined;
      const sessionId = entry?.sessionId ?? randomUUID();
      const logicalSessionId = entry?.logicalSessionId ?? randomUUID();
      const response = command
        ? await control!({ operation: "new", sessionId, ...(command[1]?.trim() ? { name: command[1].trim() } : {}) })
        : await call(sessionId, !entry || entry.newSession === true, logicalSessionId);
      if (command && (typeof response.sessionId !== "string" || !response.sessionId.trim())) throw new Error("插件未返回有效的新会话标识，原会话绑定保持不变");
      const next = { source, logicalSessionId, agentPlugin, sessionId: response.sessionId || sessionId, updatedAt: new Date().toISOString(), ...(command ? { newSession: true } : {}) };
      await this.save(next);
      return command ? response : { ...response, source, logicalSessionId: next.logicalSessionId, agentPlugin, request: message, response };
    });
    this.pending.set(source, turn);
    try { return await turn; } finally { if (this.pending.get(source) === turn) this.pending.delete(source); }
  }

  async switchTo(message: ChannelMessage, agentPlugin: string, activate: (logicalSessionId: string) => Promise<AgentResponse>): Promise<ChannelRunResult> {
    const source = channelSourceKey(message);
    if (this.pending.has(source)) throw new Error("当前会话正在执行任务，请等待完成后再切换历史会话");
    const turn = Promise.resolve().then(async () => {
      await this.load();
      const logicalSessionId = randomUUID();
      const response = await activate(logicalSessionId);
      if (typeof response.sessionId !== "string" || !response.sessionId.trim()) throw new Error("历史会话切换未返回有效的后端会话标识，原活动会话保持不变");
      const next = { source, logicalSessionId, agentPlugin, sessionId: response.sessionId, updatedAt: new Date().toISOString() };
      await this.save(next);
      return { ...response, source, logicalSessionId, agentPlugin };
    });
    this.pending.set(source, turn);
    try { return await turn; } finally { if (this.pending.get(source) === turn) this.pending.delete(source); }
  }
}

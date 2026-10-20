import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentResponse, SessionControlRequest } from "./agent";
import type { ChannelMessage } from "./channel";

interface Session { source: string; agentPlugin: string; sessionId: string; updatedAt: string; newSession?: boolean; }
const unsupportedCommands = /^(?:\/(?:s|session|slist|name|rename|del|status|stop|pause|resume|compact|fork|rewind|rw|repair|renew))(?:[ \t]+[^\r\n]*)?$/;

export class ChannelSessions {
  private sessions: Record<string, Session> = {};
  private loaded?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(private readonly directory: string) {}

  private async load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const data = JSON.parse(await readFile(join(this.directory, "channel-sessions.json"), "utf8"));
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("通道会话文件格式无效");
        for (const [key, value] of Object.entries(data)) {
          const entry = value as Session;
          if (!entry || typeof entry.sessionId !== "string" || typeof entry.source !== "string" || typeof entry.agentPlugin !== "string" || typeof entry.updatedAt !== "string" || (entry.newSession !== undefined && typeof entry.newSession !== "boolean")) throw new Error("通道会话记录无效");
          this.sessions[key] = entry;
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    })();
    await this.loaded;
  }

  async list(): Promise<Session[]> { await this.load(); return Object.values(this.sessions).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }

  async run(message: ChannelMessage, agentPlugin: string, call: (sessionId: string, newSession: boolean) => Promise<AgentResponse>, control?: (request: SessionControlRequest) => Promise<AgentResponse>): Promise<AgentResponse> {
    const source = JSON.stringify([message.channel, message.recipientId || "", message.chatId || "", message.peerId, message.threadId || ""]);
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
      const entry = this.sessions[source];
      const sessionId = !command && entry?.agentPlugin === agentPlugin ? entry.sessionId : randomUUID();
      const response = command
        ? await control!({ operation: "new", sessionId, ...(command[1]?.trim() ? { name: command[1].trim() } : {}) })
        : await call(sessionId, !entry || entry.agentPlugin !== agentPlugin || entry.newSession === true);
      if (command && (typeof response.sessionId !== "string" || !response.sessionId.trim())) throw new Error("插件未返回有效的新会话标识，原会话绑定保持不变");
      const next = { source, agentPlugin, sessionId: response.sessionId || sessionId, updatedAt: new Date().toISOString(), ...(command ? { newSession: true } : {}) };
      const save = this.writes.catch(() => {}).then(async () => {
        const snapshot = { ...this.sessions, [source]: next };
        await mkdir(this.directory, { recursive: true });
        const file = join(this.directory, "channel-sessions.json");
        await writeFile(`${file}.tmp`, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
        await rename(`${file}.tmp`, file);
        this.sessions = snapshot;
      });
      this.writes = save;
      await save;
      return response;
    });
    this.pending.set(source, turn);
    try { return await turn; } finally { if (this.pending.get(source) === turn) this.pending.delete(source); }
  }
}

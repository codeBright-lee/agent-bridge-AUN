import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentResponse } from "./agent";
import type { ChannelMessage } from "./channel";

interface Session { source: string; agentPlugin: string; sessionId: string; updatedAt: string; }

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
          if (!entry || typeof entry.sessionId !== "string" || typeof entry.source !== "string" || typeof entry.agentPlugin !== "string" || typeof entry.updatedAt !== "string") throw new Error("通道会话记录无效");
          this.sessions[key] = entry;
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    })();
    await this.loaded;
  }

  async list(): Promise<Session[]> { await this.load(); return Object.values(this.sessions).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }

  async run(message: ChannelMessage, agentPlugin: string, call: (sessionId: string) => Promise<AgentResponse>): Promise<AgentResponse> {
    const source = JSON.stringify([message.channel, message.recipientId || "", message.chatId || "", message.peerId, message.threadId || ""]);
    const previous = this.pending.get(source) ?? Promise.resolve();
    const turn = previous.catch(() => {}).then(async () => {
      await this.load();
      const entry = this.sessions[source];
      const sessionId = entry?.agentPlugin === agentPlugin ? entry.sessionId : randomUUID();
      const response = await call(sessionId);
      const next = { source, agentPlugin, sessionId: response.sessionId || sessionId, updatedAt: new Date().toISOString() };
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

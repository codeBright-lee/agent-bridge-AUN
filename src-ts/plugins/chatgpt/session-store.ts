import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface ChatgptSession {
  id: string;
  host: string;
  title: string;
  updatedAt?: string;
  lastUserMessage?: string;
  lastAssistantReply?: string;
}
interface Snapshot {
  version: 1;
  endpoint: string;
  updatedAt: string;
  sessions: ChatgptSession[];
  bindings: Record<string, ChatgptSession>;
  pendingBindings?: Record<string, string[]>;
}

export function validSession(value: unknown): value is ChatgptSession {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return ["id", "host", "title"].every(key => typeof item[key] === "string" && Boolean(item[key]))
    && ["updatedAt", "lastUserMessage", "lastAssistantReply"].every(key => item[key] === undefined || typeof item[key] === "string");
}

export class ChatgptSessionStore {
  sessions: ChatgptSession[] = [];
  bindings: Record<string, ChatgptSession> = {};
  pendingBindings: Record<string, string[]> = {};
  updatedAt = "";
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly directory: string | undefined, private readonly endpoint: string) {}

  async load(): Promise<void> {
    if (!this.directory) return;
    try {
      const value = JSON.parse(await readFile(join(this.directory, "chatgpt-sessions.json"), "utf8"));
      if (value.version !== 1 || value.endpoint !== this.endpoint || !Array.isArray(value.sessions)
        || !value.sessions.every(validSession) || typeof value.updatedAt !== "string"
        || !value.bindings || typeof value.bindings !== "object" || Array.isArray(value.bindings)
        || !Object.values(value.bindings).every(validSession)
        || (value.pendingBindings !== undefined && (!value.pendingBindings || typeof value.pendingBindings !== "object" || Array.isArray(value.pendingBindings)
          || !Object.values(value.pendingBindings).every(ids => Array.isArray(ids) && ids.every(id => typeof id === "string"))))) return;
      this.sessions = value.sessions.slice(0, 20);
      this.bindings = Object.fromEntries(Object.entries(value.bindings));
      this.pendingBindings = Object.fromEntries(Object.entries(value.pendingBindings ?? {}));
      this.updatedAt = value.updatedAt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
  }

  fresh(): boolean { return Date.now() - Date.parse(this.updatedAt) < 10 * 60_000; }

  synchronize(entries: ChatgptSession[]): void {
    const previous = this.sessions;
    const seen = new Set<string>();
    this.sessions = entries.filter(validSession).filter(item => {
      const key = JSON.stringify([item.host, item.id]);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).map(item => ({ ...previous.find(old => old.id === item.id && old.host === item.host), ...item }))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).slice(0, 20);
    this.updatedAt = new Date().toISOString();
  }

  remember(entry: ChatgptSession, user: string, reply: string): void {
    const next = { ...entry, lastUserMessage: user.slice(0, 500), lastAssistantReply: reply.slice(0, 500), updatedAt: new Date().toISOString() };
    this.sessions = [next, ...this.sessions.filter(old => old.id !== entry.id || old.host !== entry.host)].slice(0, 20);
  }

  match(query: string): ChatgptSession[] {
    const text = query.trim().toLocaleLowerCase();
    if (!text) return [];
    const exact = this.sessions.filter(item => item.id === query || item.title.toLocaleLowerCase() === text);
    return exact.length ? exact : this.sessions.filter(item => `${item.title}\n${item.lastUserMessage ?? ""}`.toLocaleLowerCase().includes(text));
  }

  save(): Promise<void> {
    const snapshot: Snapshot = { version: 1, endpoint: this.endpoint, updatedAt: this.updatedAt, sessions: this.sessions, bindings: this.bindings, pendingBindings: this.pendingBindings };
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    const write = this.writes.catch(() => {}).then(async () => {
      if (!this.directory) return;
      await mkdir(this.directory, { recursive: true });
      const file = join(this.directory, "chatgpt-sessions.json");
      await writeFile(`${file}.tmp`, text, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    this.writes = write;
    return write;
  }
  async drain(): Promise<void> { await this.writes.catch(() => {}); }
}

export function formatSessions(entries: ChatgptSession[]): string {
  if (!entries.length) return "当前侧栏暂无可用会话。";
  return entries.map((item, index) => `${index + 1}. ${item.title}\n   主机：${item.host}；会话：${item.id}${item.updatedAt ? `；最近使用：${item.updatedAt}` : ""}`).join("\n");
}

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ModelMessage } from "./model-client";

const FILE_NAME = "model-sessions.json";
const MAX_SESSIONS = 128;
const MAX_MESSAGES = 40;
const MAX_CHARS = 120_000;

export class PersonalAssistantSessionMemory {
  private readonly sessions = new Map<string, ModelMessage[]>();
  private loaded = false;

  constructor(private readonly dataDir: string, private readonly warn?: (message: string, fields?: Record<string, unknown>) => void) {}

  async load(sessionId: string): Promise<ModelMessage[]> {
    await this.ensureLoaded();
    return [...(this.sessions.get(sessionId) ?? [])];
  }

  async save(sessionId: string, messages: ModelMessage[]): Promise<void> {
    await this.ensureLoaded();
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, trimMessages(messages));
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    try {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      const file = join(this.dataDir, FILE_NAME);
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(Object.fromEntries(this.sessions), null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
      await chmod(file, 0o600);
    } catch (error) {
      this.warn?.("个人助理会话历史保存失败", { error: error instanceof Error ? error.message : "未知错误" });
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(join(this.dataDir, FILE_NAME), "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("历史文件格式无效");
      for (const [id, value] of Object.entries(raw)) if (isSessionId(id) && Array.isArray(value)) this.sessions.set(id, trimMessages(value));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.warn?.("个人助理会话历史读取失败，已使用空历史", { error: error instanceof Error ? error.message : "未知错误" });
    }
  }
}

function trimMessages(messages: unknown[]): ModelMessage[] {
  const valid = messages.filter(isMessage).map(message => ({ ...message }));
  let result = valid.slice(-MAX_MESSAGES);
  while (JSON.stringify(result).length > MAX_CHARS && result.length > 1) result = result.slice(1);
  return result;
}

function isSessionId(value: string): boolean { return value.length > 0 && value.length <= 128; }
function isMessage(value: unknown): value is ModelMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as ModelMessage;
  return typeof message.role === "string" && ["user", "assistant", "tool"].includes(message.role) && (message.content === undefined || typeof message.content === "string" || message.content === null) && (!message.tool_calls || Array.isArray(message.tool_calls));
}

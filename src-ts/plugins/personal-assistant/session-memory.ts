import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ModelMessage } from "./model-client";

const MAX_SESSIONS = 128;
const MAX_MESSAGES = 40;
const MAX_CHARS = 120_000;

export class PersonalAssistantSessionMemory {
  private readonly sessions = new Map<string, ModelMessage[]>();
  private loaded?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly dataDir: string, private readonly warn?: (message: string, fields?: Record<string, unknown>) => void) {
    this.file = join(dataDir, "model-sessions.json");
  }

  async load(sessionId: string): Promise<ModelMessage[]> {
    await this.ensureLoaded();
    await this.writes;
    return structuredClone(this.sessions.get(sessionId) ?? []);
  }

  async save(sessionId: string, messages: ModelMessage[]): Promise<void> {
    await this.ensureLoaded();
    const task = this.writes.then(async () => {
      const trimmed = trimMessages(messages);
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, trimmed);
      while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
      const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
        await writeFile(temporary, `${JSON.stringify(Object.fromEntries(this.sessions))}\n`, { mode: 0o600, flag: "wx" });
        await rename(temporary, this.file);
        await chmod(this.file, 0o600);
      } catch { this.warn?.("个人助理会话历史保存失败，本次回复仍有效；重载前可继续使用内存历史"); }
      finally { await rm(temporary, { force: true }).catch(() => {}); }
    });
    this.writes = task.catch(() => { this.warn?.("个人助理会话历史格式无效，本轮未保存"); });
    await this.writes;
  }

  private ensureLoaded(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        if ((await stat(this.file)).size > MAX_SESSIONS * MAX_CHARS * 4) throw new Error("历史文件超过限制");
        const raw: unknown = JSON.parse(await readFile(this.file, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("历史文件格式无效");
        for (const [id, value] of Object.entries(raw).slice(-MAX_SESSIONS)) {
          if (!id || id.length > 128 || !Array.isArray(value)) continue;
          try { this.sessions.set(id, trimMessages(value)); }
          catch { this.warn?.("个人助理丢弃了一条格式无效的会话历史"); }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.warn?.("个人助理会话历史读取失败，已使用空历史");
      }
    })();
    return this.loaded;
  }
}

function trimMessages(messages: unknown[]): ModelMessage[] {
  const result: ModelMessage[] = [];
  const pending = new Set<string>();
  let next: "user" | "assistant" | "tool" = "user";
  for (const value of messages) {
    if (!value || typeof value !== "object") throw new Error("会话消息无效");
    const m = value as ModelMessage;
    if (m.role !== next || (m.content !== undefined && m.content !== null && typeof m.content !== "string")) throw new Error("会话消息顺序无效");
    if (m.role === "assistant" && m.tool_calls?.length) {
      if (!Array.isArray(m.tool_calls) || m.tool_calls.length > 8) throw new Error("工具调用无效");
      const calls = m.tool_calls.map(call => {
        if (typeof call?.id !== "string" || !call.id || pending.has(call.id) || call.type !== "function" || typeof call.function?.name !== "string" || typeof call.function.arguments !== "string") throw new Error("工具调用无效");
        pending.add(call.id);
        return { id: call.id, type: "function" as const, function: { name: call.function.name, arguments: call.function.arguments } };
      });
      result.push({ role: "assistant", content: m.content ?? null, tool_calls: calls });
      next = "tool";
    } else if (m.role === "tool") {
      if (typeof m.content !== "string" || !m.tool_call_id || !pending.delete(m.tool_call_id)) throw new Error("工具结果无效");
      result.push({ role: "tool", content: m.content, tool_call_id: m.tool_call_id, ...(typeof m.name === "string" ? { name: m.name } : {}) });
      if (!pending.size) next = "assistant";
    } else {
      if (typeof m.content !== "string") throw new Error("会话正文无效");
      result.push({ role: m.role, content: m.content });
      next = m.role === "user" ? "assistant" : "user";
    }
  }
  if (next !== "user") throw new Error("会话轮次未完成");
  // 以整轮用户消息裁剪，避免留下缺少工具调用的孤立 tool 消息。
  while (result.length > MAX_MESSAGES || JSON.stringify(result).length > MAX_CHARS) {
    const end = result.findIndex((message, index) => index > 0 && message.role === "user");
    result.splice(0, end < 0 ? result.length : end);
  }
  return result;
}

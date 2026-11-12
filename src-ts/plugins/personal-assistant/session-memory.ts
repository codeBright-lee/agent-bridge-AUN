import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ModelMessage } from "./model-client";

const MAX_SESSIONS = 128;
const MAX_MESSAGES = 40;
const MAX_CHARS = 120_000;

export class PersonalAssistantSessionMemory {
  private sessions = new Map<string, ModelMessage[]>();
  private owners = new Map<string, string>();
  private completeOwners = new Set<string>();
  private loaded?: Promise<void>;
  private loadFailed = false;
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

  async save(sessionId: string, messages: ModelMessage[], signal?: AbortSignal, owner?: string): Promise<void> {
    try {
      await this.update((sessions, owners, completeOwners) => {
        const trimmed = trimMessages(messages);
        sessions.delete(sessionId);
        sessions.set(sessionId, trimmed);
        if (owner) owners.set(sessionId, owner);
        if (owner && [...sessions.keys()].every(id => owners.has(id))) completeOwners.add(owner);
        while (sessions.size > MAX_SESSIONS) {
          const oldest = sessions.keys().next().value!;
          sessions.delete(oldest);
          owners.delete(oldest);
        }
      }, signal);
    } catch {
      signal?.throwIfAborted();
      this.warn?.("个人助理会话历史格式无效，本轮未保存");
    }
  }

  async delete(sessionId: string, signal?: AbortSignal, owner?: string): Promise<void> {
    await this.update((sessions, owners, completeOwners) => {
      if (owner && !completeOwners.has(owner) && [...sessions.keys()].some(id => id !== sessionId && !owners.has(id))) throw new Error("个人助理存在旧版历史无法确认会话归属，未删除；请先通过原模型来源成功续聊以迁移记录");
      for (const id of sessions.keys()) {
        if (id === sessionId || owner && owners.get(id) === owner) {
          sessions.delete(id);
          owners.delete(id);
        }
      }
      if (owner) completeOwners.delete(owner);
    }, signal, true);
  }

  async markComplete(owner: string, signal?: AbortSignal): Promise<void> {
    try { await this.update((_sessions, _owners, completeOwners) => { completeOwners.add(owner); }, signal, true); }
    catch (error) {
      signal?.throwIfAborted();
      throw new Error("个人助理新会话历史归属登记失败", { cause: error });
    }
  }

  private async update(change: (sessions: Map<string, ModelMessage[]>, owners: Map<string, string>, completeOwners: Set<string>) => void, signal?: AbortSignal, strict = false): Promise<void> {
    signal?.throwIfAborted();
    await this.ensureLoaded();
    signal?.throwIfAborted();
    if (strict && this.loadFailed) throw new Error("个人助理会话历史删除失败：原历史文件读取失败");
    const task = this.writes.then(async () => {
      signal?.throwIfAborted();
      const sessions = new Map(this.sessions);
      const owners = new Map(this.owners);
      const completeOwners = new Set(this.completeOwners);
      change(sessions, owners, completeOwners);
      const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
        signal?.throwIfAborted();
        const metadata = { ...(completeOwners.size ? { __complete: [...completeOwners] } : {}), ...Object.fromEntries(owners) };
        const data = { ...(owners.size || completeOwners.size ? { __owners: metadata } : {}), ...Object.fromEntries(sessions) };
        await writeFile(temporary, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: "wx", signal });
        signal?.throwIfAborted();
        // 重命名与内存提交保持同步，避免取消在异步重命名期间留下迟到历史。
        renameSync(temporary, this.file);
        signal?.throwIfAborted();
        this.sessions = sessions;
        this.owners = owners;
        this.completeOwners = completeOwners;
        this.loadFailed = false;
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        signal?.throwIfAborted();
        if (strict) throw new Error("个人助理会话历史删除失败", { cause: error });
        this.sessions = sessions;
        this.owners = owners;
        this.completeOwners = completeOwners;
        this.warn?.("个人助理会话历史保存失败，本次回复仍有效；重载前可继续使用内存历史");
      }
    });
    this.writes = task.catch(() => {});
    await task;
  }

  private ensureLoaded(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        if ((await stat(this.file)).size > MAX_SESSIONS * MAX_CHARS * 4) throw new Error("历史文件超过限制");
        const raw: unknown = JSON.parse(await readFile(this.file, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("历史文件格式无效");
        const owners = (raw as Record<string, unknown>).__owners;
        if (owners !== undefined && (!owners || typeof owners !== "object" || Array.isArray(owners))) throw new Error("历史归属格式无效");
        const completeOwners = (owners as Record<string, unknown> | undefined)?.__complete;
        if (completeOwners !== undefined && (!Array.isArray(completeOwners) || !completeOwners.every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)))) throw new Error("完整历史归属格式无效");
        if (Array.isArray(completeOwners)) completeOwners.forEach(owner => this.completeOwners.add(owner));
        for (const [id, value] of Object.entries(raw).filter(([id]) => id !== "__owners").slice(-MAX_SESSIONS)) {
          if (!id || id.length > 128 || !Array.isArray(value)) continue;
          try {
            const owner = (owners as Record<string, unknown> | undefined)?.[id];
            if (owner !== undefined && (typeof owner !== "string" || !/^[a-f0-9]{64}$/.test(owner))) throw new Error("历史归属无效");
            this.sessions.set(id, trimMessages(value));
            if (typeof owner === "string") this.owners.set(id, owner);
          } catch {
            this.loadFailed = true;
            this.warn?.("个人助理丢弃了一条格式无效的会话历史");
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.loadFailed = true;
          this.warn?.("个人助理会话历史读取失败，已使用空历史");
        }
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

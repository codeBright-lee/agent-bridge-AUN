import type { AgentAttachment } from "../../agent";
import { attachmentFilename, validateAttachments } from "../../attachments";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

export interface HermesCompletion { sessionId: string; text: string }

export interface HermesTransport {
  connect(): Promise<void>;
  close(): void;
  createSession(title: string): Promise<string>;
  resumeSession(sessionId: string): Promise<void>;
  complete(task: string, sessionId: string, timeoutMs?: number, signal?: AbortSignal, attachments?: AgentAttachment[]): Promise<HermesCompletion>;
}

export interface HermesGatewayClientOptions {
  transport?: HermesTransport;
  hermesHome?: string;
  pythonPath?: string;
  timeoutMs?: number;
}

function parseJsonLines(output: string): unknown {
  for (const line of output.split(/\r?\n/).reverse()) {
    const text = line.trim();
    if (!text || text.startsWith("<Objs")) continue;
    try { return JSON.parse(text); } catch { /* 安装器的日志行不是协议响应，继续找最后一个 JSON。 */ }
  }
  throw new Error("Hermes Gateway 未返回 JSON 状态");
}

async function findPython(root: string, configured?: string): Promise<string> {
  if (configured) return configured;
  try {
    for (const entry of (await readdir(join(root, "tools"))).sort().reverse()) {
      if (!entry.startsWith("python-")) continue;
      const candidate = process.platform === "win32" ? join(root, "tools", entry, "python.exe") : join(root, "tools", entry, "bin", "python3");
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* 非引导安装使用 PATH 中的 Python。 */ }
  return process.platform === "win32" ? "python.exe" : "python3";
}

class PythonHermesTransport implements HermesTransport {
  private connectedState = false;
  private readonly pending = new Set<() => void>();
  private readonly root: string;
  private readonly python?: string;
  private readonly timeoutMs: number;
  private readonly helper: string;

  constructor(options: HermesGatewayClientOptions) {
    this.root = resolve(options.hermesHome ?? process.env.HERMES_HOME ?? (process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "hermes") : join(homedir(), ".hermes")));
    this.python = options.pythonPath;
    this.timeoutMs = options.timeoutMs ?? 1_200_000;
    this.helper = join(dirname(__filename), "gateway-client.py");
  }

  async connect(): Promise<void> {
    await this.run({ op: "health" });
    this.connectedState = true;
  }

  close(): void { this.connectedState = false; for (const cancel of this.pending) cancel(); }

  async createSession(title: string): Promise<string> {
    this.requireConnected();
    const value = await this.run({ op: "create", title });
    if (!value || typeof value.sessionId !== "string" || !value.sessionId) throw new Error("Hermes Gateway 未返回会话 ID");
    return value.sessionId;
  }

  async resumeSession(sessionId: string): Promise<void> {
    this.requireConnected();
    await this.run({ op: "resume", sessionId });
  }

  async complete(task: string, sessionId: string, timeoutMs = this.timeoutMs, signal?: AbortSignal, attachments?: AgentAttachment[]): Promise<HermesCompletion> {
    this.requireConnected();
    validateAttachments(attachments);
    const encoded = attachments?.map(item => ({ kind: item.kind, filename: attachmentFilename(item.filename), contentType: item.contentType, data: Buffer.from(item.data).toString("base64") }));
    const value = await this.run({ op: "complete", task, sessionId, timeoutMs, attachments: encoded }, signal, timeoutMs + 15_000);
    if (!value || typeof value.sessionId !== "string" || typeof value.text !== "string" || !value.text.trim()) throw new Error("Hermes Gateway 未返回文字");
    return { sessionId: value.sessionId, text: value.text };
  }

  private requireConnected(): void { if (!this.connectedState) throw new Error("Hermes Gateway 客户端未连接"); }

  private requireActive(payload: Record<string, unknown>): void { if (payload.op !== "health") this.requireConnected(); }

  private run(payload: Record<string, unknown>, signal?: AbortSignal, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, reject) => {
      if (!existsSync(this.helper)) return reject(new Error("Hermes 插件缺少 Gateway 通信入口"));
      void findPython(this.root, this.python).then(python => {
        signal?.throwIfAborted();
        this.requireActive(payload);
        const child = spawn(python, [this.helper], { env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", HERMES_HOME: this.root, HERMES_AGENT_SOURCE: join(this.root, "hermes-agent") }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let stdout = ""; let settled = false;
        const finish = (error?: unknown, value?: Record<string, unknown>) => { if (settled) return; settled = true; this.pending.delete(cancel); clearTimeout(timer); signal?.removeEventListener("abort", abort); error ? reject(error) : resolvePromise(value ?? {}); };
        const cancel = () => { child.kill(); finish(new Error("Hermes 已停止等待，桌面任务可能仍在运行，请在桌面检查")); };
        const abort = cancel;
        this.pending.add(cancel);
        const timer = setTimeout(() => { child.kill(); finish(new Error("Hermes Gateway 等待超时，桌面任务可能仍在运行，请在桌面检查")); }, Math.max(1_000, timeoutMs));
        signal?.addEventListener("abort", abort, { once: true });
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", chunk => { stdout += String(chunk); if (stdout.length > 8 * 1024 * 1024) cancel(); });
        child.stderr.resume();
        child.stdin.on("error", () => finish(new Error("Hermes Gateway 输入失败")));
        child.on("error", () => finish(new Error("Hermes Python 启动失败，请检查 pythonPath")));
        child.on("close", code => {
          if (settled) return;
          let value: unknown;
          try { value = parseJsonLines(stdout); } catch { finish(new Error(`Hermes Gateway 通信进程退出（${code ?? "unknown"}）`)); return; }
          if (!value || typeof value !== "object" || (value as { ok?: unknown }).ok !== true) {
            const message = ((value as { error?: unknown } | null)?.error ?? "Hermes Gateway 通信失败") || "Hermes Gateway 通信失败";
            finish(new Error(String(message))); return;
          }
          finish(undefined, value as Record<string, unknown>);
        });
        child.stdin.end(JSON.stringify(payload), "utf8");
      }).catch(error => reject(error));
    });
  }
}

export class HermesGatewayClient implements HermesTransport {
  private readonly transport: HermesTransport;
  private isConnected = false;

  constructor(options: HermesGatewayClientOptions = {}) {
    this.transport = options.transport ?? new PythonHermesTransport(options);
  }

  connected(): boolean { return this.isConnected; }
  async connect(): Promise<void> { await this.transport.connect(); this.isConnected = true; }
  close(): void { this.transport.close(); this.isConnected = false; }
  createSession(title: string): Promise<string> { return this.transport.createSession(title); }
  resumeSession(sessionId: string): Promise<void> { return this.transport.resumeSession(sessionId); }
  complete(task: string, sessionId: string, timeoutMs?: number, signal?: AbortSignal, attachments?: AgentAttachment[]): Promise<HermesCompletion> { return this.transport.complete(task, sessionId, timeoutMs, signal, attachments); }
}

export function sessionTitle(task: string): string {
  const text = task.trim().replace(/\s+/g, " ");
  return `Agent Bridge：${text.slice(0, 80) || randomUUID()}`;
}

import { abortable, AgentOperationError } from "./agent";
import { setTimeout as delay } from "node:timers/promises";
import { windowsDesktopEndpointIdentity } from "./plugins/desktop-launch";

export interface DesktopCdpTarget { id?: string; type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string; }
export interface DesktopCdpOptions {
  label: string;
  port: number;
  forwardedPort?: number;
  initialize?(signal: AbortSignal, command: DesktopCdpConnection["command"]): Promise<void>;
  windowsExecutable?(): string | undefined | Promise<string | undefined>;
  select(targets: readonly DesktopCdpTarget[]): DesktopCdpTarget | undefined;
  onTarget?(target: DesktopCdpTarget): void;
  onEvent?(method: string, params: unknown): void;
  onDisconnect?(): void;
  fetchImpl?: typeof fetch;
  webSocket?: (url: string) => WebSocket;
}

export interface DesktopCdpConnect {
  timeoutMs: number;
  signal?: AbortSignal;
  attempts?: number;
  retryDelayMs?: number;
  retry?(error: unknown): boolean;
  sameTarget?: true;
}

export interface DesktopCdpConnection {
  connect(options: DesktopCdpConnect): Promise<void>;
  connected(): boolean;
  connectionToken(): object | undefined;
  disconnect(error?: Error): void;
  setPort(port: number): void;
  command(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<any>;
  /** 仅重做调用方明确提供的只读回查，不启动进程或重放提交。 */
  read<T>(operation: () => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T>;
}

export class DesktopCdpTransportError extends Error { override name = "DesktopCdpTransportError"; }
export function isDesktopCdpTransportError(error: unknown): boolean {
  // 独立插件与后台分别加载模块，错误仍须跨包识别。
  return error instanceof Error && error.name === "DesktopCdpTransportError";
}

export async function retryDesktopCdp<T>(operation: () => Promise<T>, options: {
  signal?: AbortSignal;
  attempts: number;
  retry(error: unknown): boolean;
  delayMs: number;
  maxDelayMs?: number;
}): Promise<T> {
  let delayMs = options.delayMs;
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    try { return await operation(); }
    catch (error) {
      options.signal?.throwIfAborted();
      if (attempt >= options.attempts || !options.retry(error)) throw error;
      await delay(delayMs, undefined, { signal: options.signal });
      delayMs = Math.min(delayMs * 2, options.maxDelayMs ?? options.delayMs);
    }
  }
}

interface Opening { controller: AbortController; pending: Promise<void>; waiters: number; }

export type DesktopCdpLog = (stage: string, details: Record<string, unknown>) => void;

export class DesktopCdp implements DesktopCdpConnection {
  private socket?: WebSocket;
  private targetIdentity?: string;
  private lastTargetIdentity?: string;
  private opening?: Opening;
  private sequence = 0;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();
  private port: number;

  constructor(private readonly options: DesktopCdpOptions, private readonly lifecycle: AbortSignal, private readonly log?: DesktopCdpLog) {
    this.port = options.port;
    lifecycle.addEventListener("abort", () => this.disconnect(new DesktopCdpTransportError("插件已重载、停止或卸载，CDP 连接已撤销", { cause: lifecycle.reason })), { once: true });
  }

  connected(): boolean { return this.targetIdentity !== undefined && this.socket?.readyState === WebSocket.OPEN; }
  connectionToken(): object | undefined { return this.connected() ? this.socket : undefined; }

  setPort(port: number): void {
    if (port === this.port) return;
    this.disconnect(this.failure("端口已变更"));
    this.port = port;
  }

  async connect(options: DesktopCdpConnect): Promise<void> {
    const signal = options.signal ? AbortSignal.any([this.lifecycle, options.signal]) : this.lifecycle;
    signal?.throwIfAborted();
    const original = options.sameTarget ? this.lastTargetIdentity : undefined;
    if (options.sameTarget && original === undefined) throw this.failure("缺少原页面目标记录");
    let attempt = 0;
    await retryDesktopCdp(async () => {
      attempt++;
      if (!this.connected() || this.opening) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
        await this.joinOpening(deadline, original, attempt);
      }
    }, { signal, attempts: options.attempts ?? 1, delayMs: options.retryDelayMs ?? 0, retry: options.retry ?? (() => false) });
    if (original !== undefined && original !== this.targetIdentity) throw this.failure("原桌面实例或页面目标已变化");
  }

  private async joinOpening(signal: AbortSignal, original: string | undefined, attempt: number): Promise<void> {
    if (!this.opening) {
      const controller = new AbortController();
      const started = Date.now();
      const port = this.port;
      let phase = "目标发现";
      const pending = this.open(controller.signal, original, value => { phase = value; }).then(() => {
        this.log?.("CDP 连接成功", { port, attempt, durationMs: Date.now() - started, sameTarget: original !== undefined });
      }, error => {
        this.log?.("CDP 连接失败", { port, attempt, phase, durationMs: Date.now() - started, sameTarget: original !== undefined, cancelled: controller.signal.aborted });
        throw error;
      }).finally(() => {
        if (this.opening?.controller === controller) this.opening = undefined;
      });
      this.opening = { controller, pending, waiters: 0 };
    }
    const opening = this.opening;
    opening.waiters++;
    try { await abortable(opening.pending, signal); }
    finally {
      if (--opening.waiters === 0 && this.opening === opening) this.disconnect(this.failure("建连等待已取消"));
    }
  }

  disconnect(error = this.failure("已断开")): void {
    const opening = this.opening;
    this.opening = undefined;
    opening?.controller.abort(error);
    if (this.socket) this.drop(this.socket, error);
  }

  private failure(message: string, cause?: unknown): DesktopCdpTransportError {
    return new DesktopCdpTransportError(`${this.options.label} CDP ${message}（端口 ${this.port}）`, { cause });
  }

  private async open(signal: AbortSignal, original: string | undefined, setPhase: (phase: string) => void): Promise<void> {
    const endpoint = `127.0.0.1:${this.port}`;
    let response: Response;
    try { response = await (this.options.fetchImpl ?? fetch)(`http://${endpoint}/json`, { signal, redirect: "error" }); }
    catch (cause) { throw this.failure("目标发现失败", cause); }
    signal.throwIfAborted();
    if (!response.ok) throw this.failure(`/json HTTP ${response.status}`);
    const raw: unknown = await response.json();
    if (!Array.isArray(raw)) throw this.failure("目标列表无效");
    const targets = raw.filter((entry): entry is DesktopCdpTarget => Boolean(entry && typeof entry === "object"
      && ["id", "type", "title", "url", "webSocketDebuggerUrl"].every(key => entry[key] === undefined || typeof entry[key] === "string")));
    const target = this.options.select(targets);
    if (!target?.webSocketDebuggerUrl) throw this.failure("未找到匹配的页面目标");
    let url: URL;
    try { url = new URL(target.webSocketDebuggerUrl); }
    catch (cause) { throw this.failure("WebSocket 地址无效", cause); }
    if (url.protocol !== "ws:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      || ![this.port, this.options.forwardedPort].includes(Number(url.port || 80)) || url.username || url.password || !url.pathname.startsWith("/devtools/page/")) {
      throw this.failure("WebSocket 地址与本机调试端点不符");
    }
    url.hostname = "127.0.0.1";
    url.port = String(this.port);
    signal.throwIfAborted();
    setPhase("WebSocket");
    const socket = (this.options.webSocket ?? (address => new WebSocket(address)))(url.href);
    this.socket = socket;
    try {
      await abortable(new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => { this.drop(socket, error); reject(error); };
        socket.onopen = () => resolve();
        socket.onclose = () => failed(this.failure("已断开"));
        socket.onerror = () => failed(this.failure("WebSocket 连接失败"));
        socket.onmessage = event => {
          if (this.socket !== socket) return;
          let message: { id?: number; method?: string; params?: unknown };
          try { message = JSON.parse(String(event.data)); } catch { return; }
          if (!message || typeof message !== "object") return;
          if (typeof message.id === "number") this.pending.get(message.id)?.resolve(message);
          else if (this.connected() && typeof message.method === "string") this.options.onEvent?.(message.method, message.params);
        };
      }), signal);
      let owner: string | undefined;
      if (process.platform === "win32" && this.options.windowsExecutable) {
        setPhase("进程归属");
        try {
          const executable = await this.options.windowsExecutable();
          signal.throwIfAborted();
          if (!executable) throw new Error("无法定位本机桌面程序");
          owner = await windowsDesktopEndpointIdentity(executable, this.port, signal);
        } catch (cause) { throw this.failure("进程归属校验失败", cause); }
      }
      signal.throwIfAborted();
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) throw this.failure("WebSocket 已断开");
      const identity = JSON.stringify([owner, this.port, url.pathname]);
      if (original !== undefined && identity !== original) throw this.failure("原桌面实例或页面目标已变化");
      setPhase("页面初始化");
      await this.options.initialize?.(signal, (method, params, timeoutMs, commandSignal) =>
        this.send(socket, method, params, timeoutMs, commandSignal ? AbortSignal.any([signal, commandSignal]) : signal));
      signal.throwIfAborted();
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) throw this.failure("初始化期间连接已变更");
      this.options.onTarget?.(target);
      this.targetIdentity = identity;
      this.lastTargetIdentity = identity;
    } catch (cause) {
      const error = cause instanceof DesktopCdpTransportError ? cause : this.failure("连接或页面初始化失败", cause);
      this.drop(socket, error);
      throw error;
    }
  }

  private drop(socket: WebSocket, error: Error): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.targetIdentity = undefined;
    for (const pending of this.pending.values()) pending.reject(error);
    if (socket.readyState < WebSocket.CLOSING) socket.close();
    this.options.onDisconnect?.();
  }

  async command(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    this.lifecycle.throwIfAborted();
    signal?.throwIfAborted();
    const socket = this.socket;
    if (!socket || !this.connected()) throw this.failure(`尚未连接（方法 ${method}）`);
    return this.send(socket, method, params, timeoutMs, signal);
  }

  async read<T>(operation: () => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const active = signal ? AbortSignal.any([this.lifecycle, signal]) : this.lifecycle;
    active.throwIfAborted();
    try { return await abortable(operation(), active); }
    catch (error) {
      if (!(error instanceof DesktopCdpTransportError)) throw error;
      const deadline = AbortSignal.any([active, AbortSignal.timeout(timeoutMs)]);
      try {
        deadline.throwIfAborted();
        await this.connect({ timeoutMs, sameTarget: true, signal: deadline });
        return await abortable(operation(), deadline);
      } catch (cause) {
        this.lifecycle.throwIfAborted();
        signal?.throwIfAborted();
        throw new AgentOperationError("DESKTOP_CDP_RESULT_UNKNOWN", "回查桌面原任务", new Error("原任务结果未知；未启动或重启桌面，未重复提交，请查询原请求", { cause }));
      }
    }
  }

  private send(socket: WebSocket, method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    signal?.throwIfAborted();
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) throw this.failure("连接已断开");
    const id = ++this.sequence;
    const request = JSON.stringify({ id, method, params });
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.pending.delete(id); signal?.removeEventListener("abort", abort); };
      const abort = () => { done(); reject(signal?.reason); };
      const timer = setTimeout(() => {
        this.log?.("CDP 命令超时", { port: this.port, method, timeoutMs, durationMs: Date.now() - started });
        this.drop(socket, this.failure(`${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve: value => { done(); resolve(value); }, reject: error => { done(); reject(error); } });
      signal?.addEventListener("abort", abort, { once: true });
      try { socket.send(request); }
      catch (cause) {
        this.log?.("CDP 命令发送失败", { port: this.port, method, durationMs: Date.now() - started });
        this.drop(socket, this.failure(`${method} 发送失败`, cause));
      }
    });
  }
}

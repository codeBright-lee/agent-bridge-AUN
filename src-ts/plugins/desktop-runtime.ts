import { assertWindowsDesktopInteractiveAvailable, errorHasCode, isWindowsExecutableRunning, launchManagedAndWait, launchWindowsDesktopInteractive, prepareDesktopPort, selectDesktopPort, terminateOwnedProcess, terminateWindowsDesktop, type ManagedDesktopProcess } from "./desktop-launch";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DesktopCdpConnection, DesktopCdpOptions } from "../desktop-cdp";

export interface DesktopRecoveryRequest<T> {
  executable: string;
  preferredPort: number;
  forceNewPort?: boolean;
  /** 沙盒修复等明确要求重启的操作，不复用排队期间恢复的连接。 */
  forceRestart?: boolean;
  /** 仅在确认无冲突实例时拉起，不结束任何已存在的进程。 */
  preserveOtherInstances?: true;
  ownedProcess?: ManagedDesktopProcess;
  args(port: number): string[];
  beforeLaunch?(port: number): Promise<void> | void;
  connect(): Promise<T>;
  timeoutMs: number;
  onProcess(child: ManagedDesktopProcess | undefined): void;
  launch?: (file: string, args: string[], signal?: AbortSignal) => ManagedDesktopProcess | Promise<ManagedDesktopProcess>;
  signal?: AbortSignal;
}
export interface DesktopRuntime {
  createCdp?(options: DesktopCdpOptions): DesktopCdpConnection;
  /** 当前宿主能正确等待异步交互会话启动回执。旧宿主缺少此能力。 */
  supportsAsyncLaunch?: true;
  /** 按端点串行执行原生幂等启动命令，不清理端口或结束已有进程。 */
  ensureEndpoint?<T>(request: DesktopEndpointRequest<T>): Promise<T>;
  recover<T>(request: DesktopRecoveryRequest<T>): Promise<T>;
  retain(executable: string, port: number): Promise<void>;
}

export interface DesktopEndpointRequest<T> {
  endpoint: string;
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  connect(): Promise<T>;
  retryable(error: unknown): boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export function isDesktopCdpUnavailable(error: unknown): boolean {
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].some(code => errorHasCode(error, code) || String(error).includes(code))) return true;
  const seen = new Set<object>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if ((current as { name?: unknown }).name === "TimeoutError" || /无法连接千问办公 CDP .*TimeoutError/.test(String(current))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function startDesktopRecoveryWatch(options: {
  eligible(): boolean;
  probe(): Promise<void>;
  enqueue(work: () => Promise<void>): Promise<void>;
  onError(error: unknown): void;
  onCheck?(health: Readonly<{ status: string; consecutiveFailures: number; lastCheckedAt?: number }>): void;
  intervalMs?: number;
}): { check(): Promise<void>; stop(): Promise<void>; readonly health: { status: "unknown" | "ready" | "degraded"; consecutiveFailures: number; lastCheckedAt?: number; lastFailureAt?: number; lastError?: string } } {
  let stopped = false;
  let checking: Promise<void> | undefined;
  const health: { status: "unknown" | "ready" | "degraded"; consecutiveFailures: number; lastCheckedAt?: number; lastFailureAt?: number; lastError?: string } = { status: "unknown", consecutiveFailures: 0 };
  const check = (): Promise<void> => {
    if (stopped || !options.eligible()) return Promise.resolve();
    if (checking) return checking;
    checking = options.enqueue(async () => {
      if (stopped || !options.eligible()) return;
      try {
        await options.probe();
        health.lastCheckedAt = Date.now();
        health.status = "ready";
        health.consecutiveFailures = 0;
        delete health.lastError;
      } catch (error) {
        health.lastCheckedAt = Date.now();
        health.lastFailureAt = health.lastCheckedAt;
        health.status = "degraded";
        health.consecutiveFailures++;
        const previousError = health.lastError;
        health.lastError = error instanceof Error ? error.message : String(error);
        if (previousError !== health.lastError) try { options.onError(error); } catch { /* 只记录巡检失败，不能让定时器获得恢复权限。 */ }
      }
      try { options.onCheck?.({ status: health.status, consecutiveFailures: health.consecutiveFailures, lastCheckedAt: health.lastCheckedAt }); } catch { /* 日志失败不影响探活。 */ }
    }).finally(() => { checking = undefined; });
    return checking;
  };
  const timer = setInterval(() => { void check(); }, options.intervalMs ?? 60_000);
  timer.unref();
  return { check, stop: async () => { stopped = true; clearInterval(timer); await checking; }, health };
}

/** 新后台和独立插件共用的恢复流程，旧后台也能通过插件更新获得修复。 */
export async function recoverDesktop<T>(request: DesktopRecoveryRequest<T>): Promise<T> {
  const { signal } = request;
  signal?.throwIfAborted();
  if (process.platform === "win32") assertWindowsDesktopInteractiveAvailable();
  if (request.preserveOtherInstances && process.platform !== "win32") throw new Error("当前平台无法确认桌面实例归属，已跳过自动启动");
  if (!request.preserveOtherInstances && request.ownedProcess) {
    await terminateOwnedProcess(request.ownedProcess);
    request.onProcess(undefined);
  }
  signal?.throwIfAborted();
  let port: number;
  if (request.preserveOtherInstances) {
    await assertNoDesktopConflict(request.executable, signal);
    port = await selectDesktopPort(request.preferredPort, request.forceNewPort);
  } else {
    try { port = await prepareDesktopPort(request.executable, request.preferredPort, process.platform, terminateWindowsDesktop, request.forceNewPort); }
    catch (cause) { throw new Error(`桌面恢复前清理旧实例或分配端口失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause }); }
  }
  signal?.throwIfAborted();
  await request.beforeLaunch?.(port);
  signal?.throwIfAborted();
  if (request.preserveOtherInstances) await assertNoDesktopConflict(request.executable, signal);
  const launch = request.launch ?? (process.platform === "win32" ? (file: string, args: string[], signal?: AbortSignal) => launchWindowsDesktopInteractive(file, args, {}, [], signal) : undefined);
  return launchManagedAndWait(request.executable, request.args(port), request.connect, request.timeoutMs, request.onProcess, launch, signal);
}

async function assertNoDesktopConflict(executable: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const running = await isWindowsExecutableRunning(executable);
  signal?.throwIfAborted();
  if (running) throw new Error("已保留已运行的桌面实例，未自动重启，请检查该实例的 CDP 状态");
}

/** Windows 插件按自身版本恢复，避免旧宿主把异步启动回执当作 ChildProcess。 */
export function recoverDesktopForPlugin<T>(runtime: DesktopRuntime | undefined, request: DesktopRecoveryRequest<T>): Promise<T> {
  return (process.platform === "win32" && runtime?.supportsAsyncLaunch !== true) || !runtime ? recoverDesktop(request) : runtime.recover(request);
}

export async function retainDesktop(executable: string, port: number): Promise<void> {
  await terminateWindowsDesktop(executable, port);
}

export async function readDesktopPort(dataDir: string | undefined, preferredPort: number): Promise<number> {
  if (!dataDir) return preferredPort;
  try {
    const saved = JSON.parse(await readFile(join(dataDir, "desktop-cdp.json"), "utf8"));
    return saved?.preferredPort === preferredPort && Number.isInteger(saved.port) && saved.port > 0 && saved.port <= 65535 ? saved.port : preferredPort;
  } catch { return preferredPort; }
}

export async function writeDesktopPort(dataDir: string | undefined, preferredPort: number, port: number): Promise<void> {
  if (!dataDir) return;
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, "desktop-cdp.json");
  await writeFile(`${path}.tmp`, JSON.stringify({ preferredPort, port }), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

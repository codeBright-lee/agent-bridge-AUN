import { launchManagedAndWait, prepareDesktopPort, terminateOwnedProcess, terminateWindowsDesktop, type ManagedDesktopProcess } from "./desktop-launch";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface DesktopRecoveryRequest<T> {
  executable: string;
  preferredPort: number;
  forceNewPort?: boolean;
  /** 沙盒修复等明确要求重启的操作，不复用排队期间恢复的连接。 */
  forceRestart?: boolean;
  ownedProcess?: ManagedDesktopProcess;
  args(port: number): string[];
  beforeLaunch?(port: number): Promise<void> | void;
  connect(): Promise<T>;
  timeoutMs: number;
  onProcess(child: ManagedDesktopProcess | undefined): void;
  launch?: (file: string, args: string[]) => ManagedDesktopProcess;
  signal?: AbortSignal;
}
export interface DesktopRuntime {
  recover<T>(request: DesktopRecoveryRequest<T>): Promise<T>;
  retain(executable: string, port: number): Promise<void>;
}

/** 新后台和独立插件共用的恢复流程，旧后台也能通过插件更新获得修复。 */
export async function recoverDesktop<T>(request: DesktopRecoveryRequest<T>): Promise<T> {
  const { signal } = request;
  signal?.throwIfAborted();
  if (request.ownedProcess) {
    await terminateOwnedProcess(request.ownedProcess);
    request.onProcess(undefined);
  }
  signal?.throwIfAborted();
  let port: number;
  try { port = await prepareDesktopPort(request.executable, request.preferredPort, process.platform, terminateWindowsDesktop, request.forceNewPort); }
  catch (cause) { throw new Error(`桌面恢复前清理旧实例或分配端口失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause }); }
  signal?.throwIfAborted();
  await request.beforeLaunch?.(port);
  signal?.throwIfAborted();
  return launchManagedAndWait(request.executable, request.args(port), request.connect, request.timeoutMs, request.onProcess, request.launch, signal);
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

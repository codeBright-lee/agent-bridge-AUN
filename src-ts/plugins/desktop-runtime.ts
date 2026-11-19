import { launchManagedAndWait, prepareDesktopPort, terminateOwnedProcess, terminateWindowsDesktop, type ManagedDesktopProcess } from "./desktop-launch";

export interface DesktopRecoveryRequest<T> {
  executable: string;
  preferredPort: number;
  forceNewPort?: boolean;
  /** 沙盒修复等明确要求重启的操作，不复用排队期间恢复的连接。 */
  forceRestart?: boolean;
  ownedProcess?: ManagedDesktopProcess;
  profileDirectory?: string;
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
  return launchManagedAndWait(request.executable, request.args(port), request.profileDirectory, request.connect, request.timeoutMs, request.onProcess, request.launch, signal);
}

export async function retainDesktop(executable: string, port: number): Promise<void> {
  await terminateWindowsDesktop(executable, port);
}

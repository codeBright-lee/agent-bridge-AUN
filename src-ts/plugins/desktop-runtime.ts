import { isWindowsExecutableRunning, launchManagedAndWait, prepareDesktopPort, terminateOwnedProcess, terminateWindowsDesktop, type ManagedDesktopProcess } from "./desktop-launch";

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
  const ownsRunningProcess = request.ownedProcess && request.ownedProcess.exitCode == null && !request.ownedProcess.signalCode;
  if (!ownsRunningProcess && !request.forceRestart && await isWindowsExecutableRunning(request.executable)) {
    throw new Error(`客户端已运行但 CDP 不可用，请关闭客户端后重试以开启 CDP；已保留原窗口和用户数据：${request.executable}`);
  }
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

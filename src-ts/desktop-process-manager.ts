import { resolve } from "node:path";
import { abortable } from "./agent";
import { DesktopCdp, type DesktopCdpLog } from "./desktop-cdp";
import type { ManagedDesktopProcess } from "./plugins/desktop-launch";
import { recoverDesktop, retainDesktop, type DesktopRecoveryRequest, type DesktopRuntime } from "./plugins/desktop-runtime";

/** 后台按安装路径串行恢复，避免多个消息同时清理并拉起同一桌面。 */
export class DesktopProcessManager {
  private readonly pending = new Map<string, Promise<unknown>>();

  forPlugin(signal: AbortSignal, onProcess: (child: ManagedDesktopProcess | undefined) => void, onRecovered?: () => void, cdp?: { signal: AbortSignal; log: DesktopCdpLog }): DesktopRuntime {
    return {
      createCdp: options => new DesktopCdp(options, cdp ? AbortSignal.any([signal, cdp.signal]) : signal, cdp?.log),
      supportsAsyncLaunch: true,
      recover: async request => {
        const result = await this.run(request, signal, onProcess);
        signal.throwIfAborted();
        request.signal?.throwIfAborted();
        onRecovered?.();
        return result;
      },
      retain: (executable, port) => this.exclusive(executable, signal, async () => { await retainDesktop(executable, port); signal.throwIfAborted(); }),
    };
  }

  private async run<T>(request: DesktopRecoveryRequest<T>, signal: AbortSignal, onProcess: (child: ManagedDesktopProcess | undefined) => void): Promise<T> {
    const combined = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
    return this.exclusive(request.executable, combined, async () => {
      combined.throwIfAborted();
      if (!request.forceRestart || request.preserveOtherInstances) {
        try { const result = await abortable(request.connect(), combined); combined.throwIfAborted(); return result; }
        catch { combined.throwIfAborted(); }
      }
      return recoverDesktop({ ...request, signal: combined, onProcess: child => { onProcess(child); request.onProcess(child); } });
    });
  }

  private async exclusive<T>(executable: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const key = process.platform === "win32" ? resolve(executable).toLowerCase() : resolve(executable);
    const previous = this.pending.get(key);
    const task = (previous ?? Promise.resolve()).catch(() => {}).then(() => { signal.throwIfAborted(); return work(); });
    this.pending.set(key, task);
    try { return await task; }
    finally { if (this.pending.get(key) === task) this.pending.delete(key); }
  }
}

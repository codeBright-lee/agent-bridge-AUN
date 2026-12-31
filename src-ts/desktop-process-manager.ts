import { resolve } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { abortable } from "./agent";
import { DesktopCdp, type DesktopCdpLog } from "./desktop-cdp";
import type { ManagedDesktopProcess } from "./plugins/desktop-launch";
import { recoverDesktop, retainDesktop, type DesktopRecoveryRequest, type DesktopRuntime } from "./plugins/desktop-runtime";
import { runDesktopCommand, waitFor } from "./plugins/desktop-launch";

/** 后台按安装路径串行恢复，避免多个消息同时清理并拉起同一桌面。 */
export class DesktopProcessManager {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly restarting = new AsyncLocalStorage<{ key: string; active: boolean }>();

  restart<T>(executable: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return this.exclusive(executable, signal, async () => {
      const lease = { key: this.key(executable), active: true };
      try { return await this.restarting.run(lease, work); }
      finally { lease.active = false; }
    });
  }

  forPlugin(signal: AbortSignal, onProcess: (child: ManagedDesktopProcess | undefined) => void, onRecovered?: () => void, cdp?: { signal: AbortSignal; log: DesktopCdpLog }): DesktopRuntime {
    return {
      createCdp: options => new DesktopCdp(options, cdp ? AbortSignal.any([signal, cdp.signal]) : signal, cdp?.log),
      supportsAsyncLaunch: true,
      ensureEndpoint: request => {
        const combined = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
        return this.exclusive(request.endpoint, combined, async () => {
          try { return await abortable(request.connect(), combined); }
          catch (error) { combined.throwIfAborted(); if (!request.retryable(error)) throw error; }
          const stopped = new AbortController(), deadline = AbortSignal.any([combined, stopped.signal, AbortSignal.timeout(request.timeoutMs)]);
          const child = await runDesktopCommand(request.executable, request.args, request.env, deadline);
          return waitFor(async () => {
            if (child && (child.exitCode !== null && child.exitCode !== 0 || child.signalCode)) {
              const error = new Error(`原生服务启动命令失败（${child.exitCode ?? child.signalCode}），请检查桌面进程日志`);
              stopped.abort(error); throw error;
            }
            try { return await request.connect(); }
            catch (error) { if (!request.retryable(error)) stopped.abort(error); throw error; }
          }, request.timeoutMs, 250, deadline);
        });
      },
      recover: async request => {
        const result = await this.run(request, signal, onProcess);
        signal.throwIfAborted();
        request.signal?.throwIfAborted();
        onRecovered?.();
        return result;
      },
      retain: (executable, port) => this.exclusive(executable, signal, async () => {
        if (!this.restarting.getStore()?.active) await retainDesktop(executable, port);
        signal.throwIfAborted();
      }),
    };
  }

  private async run<T>(request: DesktopRecoveryRequest<T>, signal: AbortSignal, onProcess: (child: ManagedDesktopProcess | undefined) => void): Promise<T> {
    const combined = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
    return this.exclusive(request.executable, combined, async () => {
      combined.throwIfAborted();
      if (this.restarting.getStore()?.active) request = { ...request, preserveOtherInstances: true };
      if (!request.forceRestart || request.preserveOtherInstances) {
        try { const result = await abortable(request.connect(), combined); combined.throwIfAborted(); return result; }
        catch { combined.throwIfAborted(); }
      }
      return recoverDesktop({ ...request, signal: combined, onProcess: child => { onProcess(child); request.onProcess(child); } });
    });
  }

  private key(executable: string): string {
    return process.platform === "win32" ? resolve(executable).toLowerCase() : resolve(executable);
  }

  private async exclusive<T>(executable: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const key = this.key(executable);
    const restart = this.restarting.getStore();
    // 重启后的插件启动仍用原来的恢复流程，并沿用本次维护持有的路径锁。
    if (restart?.active && restart.key === key) return work();
    const previous = this.pending.get(key);
    const task = (previous ?? Promise.resolve()).catch(() => {}).then(() => { signal.throwIfAborted(); return work(); });
    this.pending.set(key, task);
    try { return await task; }
    finally { if (this.pending.get(key) === task) this.pending.delete(key); }
  }
}

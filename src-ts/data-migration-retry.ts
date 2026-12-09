export const DATA_MIGRATION_RETRY_MS = 5 * 60 * 1000;

/** 暂缓项释放后交接后台，不在在线插件持有状态文件时移动目录。 */
export function startDataMigrationRetry(options: {
  isIdle: () => boolean;
  cleanup: () => Promise<{ removed: string[]; deferred: string[] }>;
  restart: () => Promise<boolean>;
  report: (error?: unknown, deferred?: string[]) => void;
}): () => void {
  let running = false, stopped = false;
  const timer = setInterval(() => {
    if (stopped || running || !options.isIdle()) return;
    running = true;
    void (async () => {
      const result = await options.cleanup();
      if (stopped) return;
      if (result.deferred.length) { options.report(undefined, result.deferred); return; }
      if (options.isIdle() && await options.restart()) stop();
    })().catch(error => options.report(error)).finally(() => { running = false; });
  }, DATA_MIGRATION_RETRY_MS);
  timer.unref?.();
  const stop = () => { stopped = true; clearInterval(timer); };
  return stop;
}

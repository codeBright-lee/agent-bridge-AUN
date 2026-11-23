export interface LoadedThread { id: string; cwd?: string }

export function chooseLoadedThread(threads: readonly LoadedThread[], requestedId?: string, configuredId?: string, cwd?: string): LoadedThread {
  const candidates = cwd && !requestedId ? threads.filter(thread => thread.cwd === cwd) : [...threads];
  const wanted = requestedId || configuredId;
  if (wanted) {
    const match = candidates.find(thread => thread.id === wanted);
    if (!match) throw new Error(`Codex 线程未加载：${wanted}`);
    return match;
  }
  if (!candidates.length) throw new Error("没有已加载的 Codex 线程，请先在 CMD 中打开 Codex 会话");
  if (candidates.length !== 1) throw new Error(`检测到多个已加载 Codex 线程（${candidates.map(thread => thread.id).join(", ")}），不能猜测目标；请配置 threadId`);
  return candidates[0];
}

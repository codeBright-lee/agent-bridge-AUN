import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { appendBoundedOutput } from "./bounded-output";

/** 同步保存退出证据，不接管异常，保留 Node 原有的失败退出行为。 */
export function trackDaemonLifecycle(stateDir: string): (reason: string) => void {
  let reason = "未请求停止";
  const record = (event: string, fields: Record<string, unknown> = {}) => {
    try {
      const directory = join(stateDir, "logs");
      mkdirSync(directory, { recursive: true });
      appendBoundedOutput(join(directory, "daemon-lifecycle.log"), Buffer.from(JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...fields }) + "\n"));
    } catch { /* 诊断写入失败不能影响后台或掩盖原始异常。 */ }
  };
  record("启动", { node: process.version });
  process.on("uncaughtExceptionMonitor", error => { reason = "未捕获异常"; record(reason, { error: error.stack ?? error.message }); });
  process.once("exit", code => record("退出", { code, reason }));
  return value => { reason = value; record("请求退出", { reason }); };
}

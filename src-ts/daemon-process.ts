import { realpathSync } from "node:fs";

/** 只识别直接运行本安装 CLI 的后台进程，避免旧地址文件中的 PID 被其他程序复用。 */
export function isDaemonCommand(commandLine: string | string[], cli: string): boolean {
  const normalize = (value: string) => {
    try { value = realpathSync.native(value); } catch { /* 不存在的路径仍按原始路径比较。 */ }
    return value.replace(/[\\/]+/g, "/").toLowerCase();
  };
  const values = Array.isArray(commandLine) ? commandLine : [...commandLine.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]);
  const args = values.map(normalize);
  return args[1] === normalize(cli) && ["start", "--serve"].includes(args[2]);
}

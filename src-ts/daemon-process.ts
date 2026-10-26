/** 只识别直接运行本安装 CLI 的后台进程，避免旧地址文件中的 PID 被其他程序复用。 */
export function isDaemonCommand(commandLine: string, cli: string): boolean {
  const normalize = (value: string) => value.replace(/[\\/]+/g, "/").toLowerCase();
  const args = [...commandLine.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => normalize(match[1] ?? match[2]));
  return args[1] === normalize(cli) && ["start", "--serve"].includes(args[2]);
}

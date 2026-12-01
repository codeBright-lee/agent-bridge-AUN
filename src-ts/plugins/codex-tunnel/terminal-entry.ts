import { access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { terminalGroupRequest } from "./terminal-group";

// 新空线程在首条用户消息后才落盘；等待期间保留已打开的终端，不伪造对话。
async function main(): Promise<void> {
  const [rollout, executable, ...args] = process.argv.slice(2);
  if (!rollout || !executable) throw new Error("Codex 终端缺少会话或程序路径");
  if (process.env.MAB_CODEX_TERMINAL_GROUP_SOCKET && process.env.MAB_CODEX_TERMINAL_LAUNCH_ID) await terminalGroupRequest(process.env.MAB_CODEX_TERMINAL_GROUP_SOCKET, { type: "started", launchId: process.env.MAB_CODEX_TERMINAL_LAUNCH_ID });
  if (rollout !== "-") process.stdout.write("等待 AUN 首条消息，然后连接 Codex 会话…\n");
  for (;;) {
    if (rollout === "-") break;
    try { await access(rollout); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await setTimeout(200);
  }
  const env = { ...process.env };
  const desktopBus = env.MAB_CODEX_DESKTOP_DBUS_SESSION_BUS_ADDRESS;
  if (desktopBus !== undefined) { if (desktopBus) env.DBUS_SESSION_BUS_ADDRESS = desktopBus; else delete env.DBUS_SESSION_BUS_ADDRESS; delete env.MAB_CODEX_DESKTOP_DBUS_SESSION_BUS_ADDRESS; }
  delete env.MAB_CODEX_TERMINAL_GROUP_SOCKET; delete env.MAB_CODEX_TERMINAL_LAUNCH_ID;
  const child = spawn(executable, args, { stdio: "inherit", shell: false, env });
  child.once("error", error => { console.error(`Codex 终端启动失败：${error.message}`); process.exitCode = 1; });
  child.once("exit", code => { process.exitCode = code ?? 1; });
}
void main().catch(error => { console.error(`Codex 会话等待失败：${error.message}`); process.exitCode = 1; });

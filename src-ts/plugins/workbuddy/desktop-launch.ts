import { spawn } from "node:child_process";
import type { ManagedDesktopProcess } from "../desktop-launch";

export function launchWorkbuddyDesktop(executable: string, args: string[], profileDirectory: string, port: number): ManagedDesktopProcess {
  // WorkBuddy 会覆盖 Chromium 的用户目录参数，必须使用它自己的环境变量隔离实例。
  const env: NodeJS.ProcessEnv = { ...process.env, WORKBUDDY_USER_DATA_DIR: profileDirectory, WORKBUDDY_REMOTE_DEBUGGING_PORT: String(port) };
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(executable, [...args, "--lang=zh-CN", "--accept-lang=zh-CN,zh"], { env, detached: true, stdio: "ignore", windowsHide: false });
}

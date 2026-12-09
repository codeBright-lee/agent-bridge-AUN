import { spawn } from "node:child_process";
import type { ManagedDesktopProcess } from "../desktop-launch";

export function launchWorkbuddyDesktop(executable: string, args: string[], port: number): ManagedDesktopProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKBUDDY_REMOTE_DEBUGGING_PORT: String(port) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.WORKBUDDY_USER_DATA_DIR;
  return spawn(executable, [...args, "--lang=zh-CN", "--accept-lang=zh-CN,zh"], { env, detached: true, stdio: "ignore", windowsHide: false });
}

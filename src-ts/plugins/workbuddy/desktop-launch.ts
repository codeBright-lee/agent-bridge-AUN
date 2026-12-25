import { spawn } from "node:child_process";
import { launchWindowsDesktopInteractive, type ManagedDesktopProcess } from "../desktop-launch";

export function launchWorkbuddyDesktop(executable: string, args: string[], port: number, signal?: AbortSignal): ManagedDesktopProcess | Promise<ManagedDesktopProcess> {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKBUDDY_REMOTE_DEBUGGING_PORT: String(port) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.WORKBUDDY_USER_DATA_DIR;
  const launchArgs = [...args, "--lang=zh-CN", "--accept-lang=zh-CN,zh"];
  return process.platform === "win32"
    ? launchWindowsDesktopInteractive(executable, launchArgs, { WORKBUDDY_REMOTE_DEBUGGING_PORT: env.WORKBUDDY_REMOTE_DEBUGGING_PORT }, ["ELECTRON_RUN_AS_NODE", "WORKBUDDY_USER_DATA_DIR"], signal)
    : spawn(executable, launchArgs, { env, detached: true, stdio: "ignore", windowsHide: false });
}

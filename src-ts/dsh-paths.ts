import { dirname, join } from "node:path";
import { findWindowsExecutable } from "./plugins/desktop-launch";

export interface DshPaths {
  executable: string;
  cli: string;
  patch: string;
}

export async function resolveDshPaths(patch: string, configured?: string): Promise<DshPaths> {
  const executable = await findWindowsExecutable("DeepSeek Harness.exe", configured ?? (process.env.DSH_INSTALL_DIR ? join(process.env.DSH_INSTALL_DIR, "DeepSeek Harness.exe") : undefined));
  if (!executable) throw new Error("未找到 DeepSeek Harness 可执行文件，请先安装 DSH 或重新检测客户端路径");
  return {
    executable,
    cli: join(dirname(executable), "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"),
    patch,
  };
}

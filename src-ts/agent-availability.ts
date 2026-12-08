import { findWindowsExecutable } from "./plugins/desktop-launch";
import { findExecutable } from "./plugins/workbuddy/executable";

export async function agentAvailability(id: string, config: Readonly<Record<string, unknown>>, status: string): Promise<{ available: boolean; reason: string }> {
  const configured = typeof config.executablePath === "string" ? config.executablePath : undefined;
  const executable = id === "workbuddy" ? findExecutable(configured)
    : id === "qwenwork" ? await findWindowsExecutable("QwenWorkCN.exe", configured)
    : id === "doubao" ? await findWindowsExecutable("Doubao.exe", configured)
    : id === "dsh" ? await findWindowsExecutable("DeepSeek Harness.exe", configured) : true;
  if (!executable) return { available: false, reason: "未找到可执行文件" };
  return { available: status === "ready", reason: status === "ready" ? "" : "插件未就绪" };
}

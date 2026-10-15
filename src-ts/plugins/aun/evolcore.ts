import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runEc(args: string[]): Promise<any> {
  try {
    const { stdout } = await execFileAsync("ec", args, { shell: process.platform === "win32", timeout: 15_000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout) { try { return JSON.parse(stdout); } catch { /* 保留原始命令错误 */ } }
    throw error;
  }
}

export async function configureAidForPlugin(pluginId: string, aid: string, port: number, run = runEc): Promise<void> {
  if (!aid) return;
  if (!/^[a-z0-9_-]+$/.test(pluginId)) throw new Error("插件 ID 格式无效");
  // 通过 daemon 的统一插件代理访问所有 Agent；否则 qwenwork 的裸 /v1 路由在有插件 HTTP 注册表时不存在。
  const path = pluginId === "dsh" ? "/dsh/v1" : `/api/agents/${pluginId}/v1`;
  for (const [key, value] of [
    ["baseagents.ecagent.baseUrl", `http://127.0.0.1:${port}${path}`],
    ["baseagents.ecagent.apiKey", "mab-local"],
    ["baseagents.ecagent.model", pluginId],
    ["active_baseagent", "ecagent"],
  ]) {
    const result = await run(["agent", "set", aid, key, value, "--format", "json"]);
    if (!result?.ok) throw new Error(`配置 AID ${aid} 失败：${key}；${result?.code ?? ""} ${result?.error ?? "未知错误"}`);
  }
  const result = await run(["agent", "reload", aid, "--format", "json"]);
  if (!result?.ok) throw new Error(`重载 AID ${aid} 失败：${result?.code ?? ""} ${result?.error ?? "未知错误"}`);
}

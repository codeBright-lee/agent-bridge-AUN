import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listExistingAids } from "../../local-aids";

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
  const path = pluginId === "dsh" ? "/dsh/v1" : pluginId === "qwenwork" ? "/v1" : `/api/agents/${pluginId}/v1`;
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

export async function listConnectedAids(run = runEc): Promise<string[]> {
  const result = await run(["agent", "list", "--format", "json"]);
  if (!result.ok || !Array.isArray(result.agents)) throw new Error("读取 EvolCore Agent 列表失败");
  const candidates = result.agents.filter((agent: any) => agent.status === "running" && typeof agent.aid === "string" && /^[a-zA-Z0-9.-]+$/.test(agent.aid) && agent.channels?.some((channel: string) => channel.startsWith("aun#")));
  const details = await Promise.all(candidates.map((agent: any) => run(["agent", "show", agent.aid, "--format", "json"]).catch(() => null)));
  const local = new Set(await listExistingAids());
  return details.filter((detail: any) => detail?.ok && detail.status === "running" && detail.connection?.status === "connected" && local.has(detail.aid)).map((detail: any) => detail.aid).sort();
}

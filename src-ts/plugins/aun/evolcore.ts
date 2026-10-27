import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir, writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const execFileAsync = promisify(execFile);

export async function runEc(args: string[], home?: string): Promise<any> {
  try {
    const { stdout } = await execFileAsync("ec", args, { shell: process.platform === "win32", timeout: 60_000, env: { ...process.env, ...(home ? { EVOLCORE_HOME: home } : {}) }, windowsHide: true, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout) { try { return JSON.parse(stdout); } catch { /* 保留原始命令错误 */ } }
    throw error;
  }
}

async function ecIsRunning(home: string): Promise<boolean> {
  const records: number[] = [];
  try { records.push(Number(await readFile(join(home, "daemon.pid"), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const directory = join(home, "data", "instance");
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; names = []; }
  for (const name of names.filter(name => /^main-\d+\.json$/.test(name))) {
    records.push(JSON.parse(await readFile(join(directory, name), "utf8")).pid);
  }
  return records.some(pid => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  });
}

export async function configureAidForPlugin(pluginId: string, aid: string, port: number, run = runEc, home = process.env.EVOLCORE_HOME ?? join(homedir(), ".evolcore")): Promise<"ec" | "json"> {
  if (!/^[a-z0-9][a-z0-9_.-]+$/i.test(aid) || !aid.includes(".")) throw new Error("AID 格式无效");
  if (!/^[a-z0-9_-]+$/.test(pluginId)) throw new Error("插件 ID 格式无效");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("后台端口无效");
  const path = pluginId === "dsh" ? "/dsh/v1" : `/api/agents/${pluginId}/v1`;
  const ecagent = { baseUrl: `http://127.0.0.1:${port}${path}`, apiKey: "mab-local", model: pluginId };
  try {
    // MAB 直接接收 AUN 消息，先停用该 AID 的 EvolCore Agent，避免双重回复。
    const disabled = await run(["agent", "disable", aid, "--format", "json"], home);
    if (!disabled?.ok) throw new Error(`停用原 Agent 失败：${disabled?.code ?? ""} ${disabled?.error ?? "未知错误"}`);
    for (const [key, value] of [
      ...Object.entries(ecagent).map(([key, value]) => [`baseagents.ecagent.${key}`, value]),
      ["active_baseagent", "ecagent"],
    ]) {
      const result = await run(["agent", "set", aid, key, value, "--format", "json"], home);
      if (!result?.ok) throw new Error(`配置 ${key} 失败：${result?.code ?? ""} ${result?.error ?? "未知错误"}`);
    }
    const result = await run(["agent", "reload", aid, "--format", "json"], home);
    if (!result?.ok) throw new Error(`重载失败：${result?.code ?? ""} ${result?.error ?? "未知错误"}`);
    return "ec";
  } catch (commandError) {
    const file = join(home, "agents", aid, "config.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config) || config.baseagents && (typeof config.baseagents !== "object" || Array.isArray(config.baseagents))) throw new Error(`AID ${aid} 原配置格式无效，未覆盖文件`);
    config.enabled = false;
    config.active_baseagent = "ecagent";
    config.baseagents = { ...config.baseagents, ecagent: { ...config.baseagents?.ecagent, ...ecagent } };
    const temporary = `${file}.mab-${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
    // 写盘不能关闭运行中的旧 Agent；存在活跃实例时必须确认重载成功。
    if (await ecIsRunning(home)) {
      try {
        const result = await run(["agent", "reload", aid, "--format", "json"], home);
        if (!result?.ok) throw new Error(result?.error ?? "重载失败");
      } catch (error) {
        throw new AggregateError([commandError, error], `AID ${aid} 配置已保存，但 EvolCore 仍在运行，原 Agent 未确认停用：${error instanceof Error ? error.message : error}`);
      }
    }
    return "json";
  }
}

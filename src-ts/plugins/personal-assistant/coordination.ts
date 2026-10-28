import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const isAid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$/.test(value);
const isAgentId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const isThreadId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);

export interface CoordinatorOptions {
  ecPath?: string;
  selfAid: string;
  allowedAgents: readonly { id: string; aids: readonly string[] }[];
  execFile?: (file: string, args: string[]) => Promise<{ stdout: string }>;
}

export interface DispatchRequest { agentId: string; aid: string; task: string; }
export interface ThreadStatus { status: "pending" | "completed" | "failed" | "cancelled"; aid: string; threadId: string; history: unknown; }

export function createCoordinator(options: CoordinatorOptions) {
  if (!isAid(options.selfAid)) throw new Error("selfAid 无效");
  const allowed = new Map<string, Set<string>>();
  for (const agent of options.allowedAgents) {
    if (!isAgentId(agent.id) || !Array.isArray(agent.aids) || agent.aids.some((aid) => !isAid(aid))) throw new Error("Agent 白名单无效");
    allowed.set(agent.id, new Set(agent.aids));
  }
  const run = options.execFile ?? (async (file, args) => execFileAsync(file, args, { timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "utf8", windowsHide: true }));
  const command = async (args: string[]) => {
    const { stdout } = await run(options.ecPath ?? "ec", args);
    let value: unknown;
    try { value = JSON.parse(stdout); } catch { throw new Error("EvolCore 返回了无效 JSON"); }
    if (!value || typeof value !== "object" || Array.isArray(value) || (value as { ok?: unknown }).ok === false) throw new Error("EvolCore 命令失败");
    return value as Record<string, unknown>;
  };

  return {
    async dispatch({ agentId, aid, task }: DispatchRequest) {
      if (!isAgentId(agentId) || !isAid(aid) || !allowed.get(agentId)?.has(aid)) throw new Error("目标 Agent/AID 不在白名单中");
      if (typeof task !== "string" || !task.trim() || task.length > 20_000) throw new Error("任务长度无效");
      const thread = await command(["thread", "create", aid, "--name", `个人助理派活-${agentId}`, "--format", "json"]);
      const threadId = thread.thread_id ?? thread.threadId ?? thread.id;
      if (!isThreadId(threadId)) throw new Error("EvolCore 未返回有效 threadId");
      await command(["msg", "send", options.selfAid, aid, "--text", task, "--thread", threadId, "--return", "required", "--format", "json"]);
      return { status: "pending" as const, agentId, aid, threadId };
    },
    async getStatus({ aid, threadId }: { aid: string; threadId: string }): Promise<ThreadStatus> {
      if (!isAid(aid)) throw new Error("AID 无效");
      if (!isThreadId(threadId)) throw new Error("threadId 无效");
      const history = await command(["thread", "history", threadId, "--format", "json"]);
      const state = history.status ?? history.state;
      const status = state === "completed" || state === "failed" || state === "cancelled" ? state : "pending";
      return { status, aid, threadId, history };
    },
  };
}

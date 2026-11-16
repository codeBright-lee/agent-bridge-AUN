import type { AgentResponse } from "../../agent";
import type { AgentAbility, RequestManagement } from "../../plugin";
import { isDesktopAgent } from "../../desktop-agents";

export const TASK_ABILITY_PATHS = ["agent/task/run", "agent/chat/run", "agent/image/generate", "agent/video/generate", "agent/document/generate"] as const;
export const desktopAgents = (agents: AgentAbility[]) => agents.filter(agent => isDesktopAgent(agent.id) && !agent.capabilities.includes("management"));

export function bridgeCatalog(bridgeAid: string, items: AgentAbility[]) {
  const agents = desktopAgents(items);
  const abilities: Array<{ path: string; name: string; summary: string; agentIds: string[] }> = [];
  for (const agent of agents.filter(item => item.callable && item.abilityStatus === "known")) {
    for (const ability of agent.abilities ?? []) {
      if (!(TASK_ABILITY_PATHS as readonly string[]).includes(ability.path)) continue;
      const existing = abilities.find(item => item.path === ability.path);
      if (existing) existing.agentIds.push(agent.id);
      else abilities.push({ ...ability, agentIds: [agent.id] });
    }
  }
  return {
    bridgeAid, summary: "本桥汇总本机桌面 Agent 的声明能力；上级 Agent 自主选择本桥及桌面，通过 AUN 文本命令派发任务。",
    transport: "aun.text", taskCommand: "/abcall <桌面ID> [--ability <任务能力路径>] <消息正文>",
    agents, abilities,
  };
}

export async function checkDesktop(management: RequestManagement, allowedAgents: readonly string[], id: string, path?: string): Promise<AgentAbility> {
  const agent = isDesktopAgent(id) && desktopAgents(await management.listAgents()).find(agent => agent.id === id);
  if (!agent || allowedAgents.length && !allowedAgents.includes(id) || !agent.callable) throw Error("目标不是已授权本机桌面，或当前不可调用；请先查询桌面目录。");
  if (path && (agent.abilityStatus !== "known" || !agent.abilities?.some(ability => ability.path === path))) throw Error(`${id} ${agent.abilityReason || (agent.abilityStatus === "known" ? `未声明 ${path}` : "能力未知")}；未派发任务，请重新查询桌面目录。`);
  return agent;
}

export function requireImage(response: AgentResponse, path?: string): void {
  if (path === "agent/image/generate" && !response.images?.length && !response.attachments?.some(item => item.kind === "image")) throw Error(`目标未返回实际图片，本次生图未完成。${response.text ? `桌面回复：${response.text}` : ""}`);
}

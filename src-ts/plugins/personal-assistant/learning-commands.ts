import type { LearningRuntime } from "./learning-runtime";

export type LearningCommand =
  | { kind: "list" } | { kind: "read"; id: string }
  | { kind: "learn"; name: string } | { kind: "run"; id: string; task: string } | { kind: "share"; id: string }
  | { kind: "enable" | "disable" | "restore"; id: string } | { kind: "reload" }
  | { kind: "memory-list" } | { kind: "memory-set"; fact: string }
  | { kind: "confirm" | "forget"; id: string } | { kind: "invalid" };

export function parseLearningCommand(task: string): LearningCommand | undefined {
  if (!/^\/assistant (?:skill|memory)(?:\s|$)/.test(task)) return undefined;
  if (/[\r\n]/.test(task)) return { kind: "invalid" };
  const value = task.slice("/assistant ".length);
  if (value === "skill list") return { kind: "list" };
  if (value === "skill reload") return { kind: "reload" };
  if (value === "memory list") return { kind: "memory-list" };
  const match = (prefix: string) => value.match(new RegExp(`^${prefix} ([a-z0-9][a-z0-9/-]{0,127})$`));
  const read = match("skill read"); if (read) return { kind: "read", id: read[1] };
  const learn = match("skill learn"); if (learn) return { kind: "learn", name: learn[1] };
  const share = match("skill share"); if (share) return { kind: "share", id: share[1] };
  const run = value.match(/^skill run ([a-z0-9][a-z0-9/-]{0,127}) ([\s\S]{1,20000})$/); if (run) return { kind: "run", id: run[1], task: run[2] };
  const enable = value.match(/^skill (enable|disable|restore) ([a-z0-9][a-z0-9/-]{0,127})$/); if (enable) return { kind: enable[1] as "enable" | "disable" | "restore", id: enable[2] };
  const set = value.match(/^memory set ([\s\S]{1,2000})$/); if (set) return { kind: "memory-set", fact: set[1] };
  const memory = value.match(/^memory (confirm|forget) ([a-zA-Z0-9-]{1,128})$/); if (memory) return { kind: memory[1] as "confirm" | "forget", id: memory[2] };
  return { kind: "invalid" };
}

export async function executeLearningCommand(command: LearningCommand, runtime: LearningRuntime): Promise<{ text?: string; modelTask?: string; skillContext?: string }> {
  switch (command.kind) {
    case "list": return { text: JSON.stringify(await runtime.skillsList()) };
    case "read": return { text: JSON.stringify(await runtime.skillRead(command.id)) };
    case "share": return { text: JSON.stringify(await runtime.shareSkill(command.id)) };
    case "reload": return { text: await runtime.reloadSkills() };
    case "enable": return { text: JSON.stringify(await runtime.setSkill(command.id, true)) };
    case "disable": return { text: JSON.stringify(await runtime.setSkill(command.id, false)) };
    case "restore": return { text: JSON.stringify(await runtime.restoreSkill(command.id)) };
    case "memory-list": return { text: JSON.stringify(await runtime.preferences()) };
    case "memory-set": return { text: JSON.stringify(await runtime.writeMemory({ action: "save", fact: command.fact, evidence: command.fact }, true)) };
    case "confirm": return { text: JSON.stringify(await runtime.confirmMemory(command.id)) };
    case "forget": return { text: JSON.stringify(await runtime.forgetMemory(command.id, true)) };
    case "learn": {
      await runtime.markExplicitLearn(command.name);
      return { modelTask: `请将当前用户本会话已完成的流程整理为技能 ${command.name}，先查已有技能，调用 skill_save 保存并启用。仅使用本会话的用户任务和实际结果，不得从 Owner 或全局会话学习；没有已完成流程时如实说明。未经执行验证的技能必须说明尚未验证。`, skillContext: command.name };
    }
    case "run": {
      const skill = await runtime.skillRead(command.id);
      if (skill.state !== "active") throw new Error("该技能尚未生效，请先启用。");
      return { modelTask: command.task, skillContext: `<skill-reference id="${skill.id}">\n${skill.content}\n</skill-reference>` };
    }
    case "invalid": return { text: "不支持该个人助理命令，请检查命令格式后重试。" };
  }
}

import { buildControlSelector } from "../../desktop-layouts/controls";
import type { LayoutControl, LayoutIdentity, LayoutProfile } from "../../desktop-layouts/profile";

export interface DoubaoLayoutEvidence {
  page: string;
  version?: string;
  inputs: Array<{ tag: string; attributes: Record<string, string>; editable: boolean; inert: boolean; ancestors: Array<{ tag: string; attributes: Record<string, string> }> }>;
  actions: Array<{ tag: string; attributes: Record<string, string>; inert: boolean; ancestors: Array<{ tag: string; attributes: Record<string, string> }> }>;
}

export function layoutMaintenancePrompt(skill: string, identity: LayoutIdentity, evidence: DoubaoLayoutEvidence): string {
  return `${skill.trim()}\n\n当前桌面身份：${JSON.stringify(identity)}\n\n脱敏窗口结构：\n${JSON.stringify(evidence)}\n\n请只依据以上结构输出 Skill 规定的单个 JSON 对象；不要复述 Skill、身份或窗口结构。`;
}

function completeJsonObjects(text: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  let start = -1, depth = 0, string = false, escaped = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (start < 0) {
      if (character === "{") { start = index; depth = 1; string = false; escaped = false; }
      continue;
    }
    if (string) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') string = false;
      continue;
    }
    if (character === '"') string = true;
    else if (character === "{") depth++;
    else if (character === "}" && --depth === 0) {
      try {
        const value: unknown = JSON.parse(text.slice(start, index + 1));
        if (value && typeof value === "object" && !Array.isArray(value)) results.push(value as Record<string, unknown>);
      } catch { /* 无效对象不参与候选选择。 */ }
      start = -1;
    }
  }
  return results;
}

export function parseLayoutMaintenanceReply(text: string, identity: LayoutIdentity, revision: number, minPluginVersion: string, evidence: DoubaoLayoutEvidence): LayoutProfile | undefined {
  if (!text || text.length > 64 * 1024) return;
  const values = completeJsonObjects(text);
  if (values.some(value => value.decision === "unresolved")) return;
  const candidates = values.filter(value => value.decision === "ready" && value.controls && typeof value.controls === "object" && !Array.isArray(value.controls));
  const distinct = new Map(candidates.map(value => [JSON.stringify(value.controls), value.controls]));
  if (distinct.size !== 1) return;
  const controls = [...distinct.values()][0] as Record<string, unknown>;
  if (!controls.input || !controls["new-session"] || Object.keys(controls).length !== 2
    || Object.keys(controls).some(name => !/^[a-z][a-z0-9-]{0,63}$/.test(name))) return;
  try {
    for (const control of Object.values(controls)) {
      if (!control || typeof control !== "object" || Array.isArray(control)) return;
      buildControlSelector(control as Parameters<typeof buildControlSelector>[0]);
    }
    const matchesPart = (control: Pick<LayoutControl, "tag" | "attributes">, node: { tag: string; attributes: Record<string, string> }) =>
      (!control.tag || control.tag.toLowerCase() === node.tag) && Object.keys(control.attributes).length > 0
      && Object.entries(control.attributes).every(([key, value]) => node.attributes[key] === value);
    const matches = (control: LayoutControl, node: DoubaoLayoutEvidence["actions"][number]) => !node.inert
      && Object.keys(control).every(key => ["tag", "attributes", "ancestor"].includes(key)) && matchesPart(control, node)
      && (!control.ancestor || Object.keys(control.ancestor).every(key => ["tag", "attributes"].includes(key))
        && node.ancestors.some(ancestor => matchesPart(control.ancestor!, ancestor)));
    if (!evidence.inputs.some(node => node.editable && matches(controls.input as LayoutControl, node))) return;
    if (!evidence.actions.some(node => matches(controls["new-session"] as LayoutControl, node)
      && /(?:create|new)[_.: -]*(?:office[_.: -]*)?(?:conversation|chat|task)|新建|新工作任务|新对话|新任务/i
        .test([node, ...node.ancestors].flatMap(item => Object.values(item.attributes)).join(" ")))) return;
    return { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity, revision, min_plugin_version: minPluginVersion, controls: controls as LayoutProfile["controls"] };
  } catch { return; }
}

export function layoutMaintenanceUnresolved(text: string): boolean {
  return completeJsonObjects(text).some(value => value.decision === "unresolved");
}

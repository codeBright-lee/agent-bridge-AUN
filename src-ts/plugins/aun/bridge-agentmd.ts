const bridgePurpose = /桌面\s*桥接|desktop[\s-]*bridge/i;
const defaultDescription = "本机桌面桥接：先 /abhelp 或 /ablist --json 查询可用桌面，再 /abcall 派发任务；遵循现有调用授权。";

/** 使用关联 AID 的原有称呼标明桥接用途，不推测 IP、桌面能力或访问权限。 */
export function bridgeAgentMdProfile(aid: string, frontmatter: Record<string, unknown>): { name: string; description: string } {
  const label = aid.split(".")[0];
  const previousName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const name = bridgePurpose.test(previousName) ? previousName
    : !previousName || previousName === label || previousName === aid ? `${label} 桌面桥接`
      : `${previousName}（${label} 桌面桥接）`;
  const description = typeof frontmatter.description === "string" && bridgePurpose.test(frontmatter.description)
    ? frontmatter.description : defaultDescription;
  return { name, description };
}

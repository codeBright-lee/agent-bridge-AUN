const bridgePurpose = /桌面\s*桥接|desktop[\s-]*bridge/i;
const defaultDescription = "本机桌面桥接：先 /abhelp 或 /ablist --json 查询可用桌面，再 /abcall 派发任务；遵循现有调用授权。";
const returnGuidance = "结果默认回传；管家收到后立即汇报用户原会话，不等待用户追问。";

/** 使用关联 AID 的原有称呼标明桥接用途，不推测 IP、桌面能力或访问权限。 */
export function bridgeAgentMdProfile(aid: string, frontmatter: Record<string, unknown>): { name: string; description: string } {
  const label = aid.split(".")[0];
  const previousName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const name = bridgePurpose.test(previousName) ? previousName
    : !previousName || previousName === label || previousName === aid ? `${label} 桌面桥接`
      : `${previousName}（${label} 桌面桥接）`;
  const description = typeof frontmatter.description === "string" && bridgePurpose.test(frontmatter.description)
    ? frontmatter.description : defaultDescription;
  const updated = `${description}\n${returnGuidance}`;
  return { name, description: description.includes(returnGuidance) || Array.from(updated).length > 100 ? description : updated };
}

/** 解除管理关联时撤下用途声明；保留身份，不让旧名片继续充当管理入口。 */
export function retiredBridgeAgentMdProfile(aid: string, frontmatter: Record<string, unknown>): { name: string; description: string } {
  const previousName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const name = previousName.replace(/（[^（）]*桌面\s*桥接）$/, "").trim();
  return {
    name: name && !bridgePurpose.test(name) ? name : aid.split(".")[0],
    description: "此 AID 已解除本机管理关联，当前不提供 /abcall 任务入口。",
  };
}

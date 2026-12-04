export interface QwenSkillRoute {
  id: string;
  search: string;
  name: string;
  publisher: string;
  version: string;
  mentionId: string;
  desktopVersion: string;
}

export interface QwenSkillOpenResult {
  status: "opened" | "already-open";
  routeId: string;
  skillId: string;
  skillName: string;
  path: string[];
  modelInvoked: false;
}

// .246 上 2026-12-03 实测的链路；新增技能必须先核对真实详情和新对话标记。
export const qwenSkillRoutes: readonly QwenSkillRoute[] = [
  { id: "stock", search: "股票", name: "A 股行情与基本面速查—鲸腾", publisher: "鲸腾网络", version: "1.0.0", mentionId: "skill:aghq-jbmsc", desktopVersion: "2.4.3-26120204" },
  { id: "drama", search: "短剧", name: "短剧剧本创作", publisher: "JS-mark", version: "1.0.0", mentionId: "skill:js-mark-drama-writer", desktopVersion: "2.4.3-26120204" },
];

export function matchQwenSkillRoute(intent: string): QwenSkillRoute {
  const text = intent.normalize("NFKC").toLowerCase();
  const matches = qwenSkillRoutes.filter(route => text.replace(/\s+/g, "").includes(route.name.replace(/\s+/g, "").toLowerCase())
    || (route.id === "stock" ? /股票|a\s*股|股价|证券行情|股市行情|\bstocks?\b/.test(text) : /短剧|剧本|\bdrama\b/.test(text)));
  if (!matches.length) throw new Error("该语义尚未匹配已保存的技能链路，请先发现并验证对应入口");
  if (matches.length !== 1) throw new Error("该语义匹配多条技能链路，请分别指定股票或短剧技能");
  return matches[0];
}

export function qwenSkillTemplate(route: QwenSkillRoute): string {
  return route.name + "\n \n请描述你想完成的任务和期望结果。也可以附上相关文件，并说明输出格式或其他要求";
}

interface Question { id: string; question: string; isSecret?: boolean; options?: { label: string; description?: string }[] | null }
export interface CodexInteraction { id: string | number; method: string; params: Record<string, any> }
const decisionNames: Record<string, string> = { accept: "批准一次", acceptForSession: "本会话允许", decline: "拒绝", cancel: "取消本次任务" };
function decisions(input: CodexInteraction): string[] {
  const allowed = input.params.availableDecisions;
  return (Array.isArray(allowed) ? allowed : ["accept", "acceptForSession", "decline", "cancel"])
    .filter((value): value is string => typeof value === "string" && value in decisionNames);
}
function questions(input: CodexInteraction): Question[] {
  const item = input.params.item;
  const values = input.params.questions ?? (input.method === "item/completed" && Array.isArray(item?.questions) ? item.questions.map((q: any, i: number) => ({
    id: JSON.stringify(["request_user_input_async", item.id, i]), question: q?.title,
    options: Array.isArray(q?.options) ? q.options.map((label: unknown) => ({ label })) : q?.options,
  })) : undefined);
  return Array.isArray(values) && values.length && values.every(q => typeof q?.id === "string" && typeof q.question === "string" && q.question.trim()
    && (q.options == null || Array.isArray(q.options) && q.options.every((o: any) => typeof o?.label === "string" && o.label.trim()))) ? values : [];
}
export function asyncInteraction(params: Record<string, any>): CodexInteraction | undefined {
  if (params.item?.type !== "agentMessage" || typeof params.item.id !== "string" || !params.item.id
    || typeof params.turnId !== "string" || !params.turnId) return;
  const input: CodexInteraction = { id: `async:${params.item.id}`, method: "item/completed", params: { ...params } };
  const items = questions(input);
  if (items.length) { input.params.questions = items; return input; }
}
export function asyncQuestionReplies(text: string): Array<{ questionItemId: string; question: string; answer: string }> {
  text = text.trim();
  if (text.startsWith("# Context from my IDE setup:\n")) {
    const separator = "\n## My request for Codex:\n", index = text.lastIndexOf(separator);
    if (index < 0) return [];
    text = text.slice(index + separator.length);
  }
  const match = /^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/.exec(text.trim());
  if (!match) return [];
  try {
    const value = JSON.parse(match[1]), replies = Array.isArray(value) ? value : [value];
    return replies.length && replies.every(q => typeof q?.questionItemId === "string" && typeof q.question === "string" && typeof q.answer === "string") ? replies : [];
  } catch { return []; }
}
export function interactionPrompt(input: CodexInteraction): string {
  const p = input.params;
  const title = input.method === "item/completed" ? "Codex 有新的问题，原任务可继续执行。" : "Codex 正在等待你的选择，原任务保留。";
  if (["item/tool/requestUserInput", "item/completed"].includes(input.method)) {
    const items = questions(input);
    if (items.length && items.every(q => !q.isSecret)) return [title, ...items.map((q, i) => [
      `${items.length > 1 ? `${i + 1}）` : ""}${q.question}`,
      ...(q.options ?? []).map((o, n) => `${n + 1}. ${o.label}${o.description ? `：${o.description}` : ""}`),
    ].join("\n")), items.length > 1 ? "请按题目顺序每行回复一个编号或答案。" : "请在本话题回复编号或答案，继续原任务。"].join("\n\n");
  }
  if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(input.method)) return [title,
    input.method.includes("commandExecution") ? "执行命令审批" : "文件修改审批",
    p.reason, p.command, p.cwd ? `工作目录：${p.cwd}` : undefined, p.grantRoot ? `允许目录：${p.grantRoot}` : undefined,
    ...decisions(input).map((d, i) => `${i + 1}. ${decisionNames[d]}`), "请在本话题回复编号或选项文字；仅按你明确选择的范围授权。",
  ].filter(Boolean).join("\n");
  // 不认识的原生交互仍要显式告知，不能默默等到超时或猜测批准。
  return `${title}\n原生请求：${input.method}\n此请求需在 Codex 终端处理，完成后在本话题回复“继续”读取原任务结果。`;
}
export function interactionAnswer(input: CodexInteraction, text: string): unknown {
  if (["item/tool/requestUserInput", "item/completed"].includes(input.method)) {
    const items = questions(input), lines = text.trim().split(/\r?\n/).map(line => line.trim());
    if (!items.length || items.some(q => q.isSecret)) throw new Error("此问题需在 Codex 终端回答");
    if (lines.length !== items.length || lines.some(line => !line)) throw new Error("请按题目顺序每行回复一个答案");
    const answers: Record<string, { answers: string[] }> = {};
    items.forEach((q, i) => {
      const value = lines[i], index = /^\d+$/.test(value) ? Number(value) - 1 : undefined;
      if (index !== undefined && q.options?.length && !q.options[index]) throw new Error("选项编号无效");
      answers[q.id] = { answers: [index !== undefined && q.options?.length ? q.options[index].label : value] };
    });
    if (input.method === "item/completed") return `<send_user_message_question_reply>\n${JSON.stringify(items.map(q => ({
      questionItemId: q.id, question: q.question.replace(/[\r\n]/g, " "), answer: answers[q.id].answers[0],
    })))}\n</send_user_message_question_reply>`;
    return { answers };
  }
  if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(input.method)) {
    const values = decisions(input), answer = text.trim();
    const decision = /^\d+$/.test(answer) ? values[Number(answer) - 1] : values.find(d => decisionNames[d] === answer);
    if (!decision) throw new Error("请回复当前审批选项的编号或完整文字");
    return { decision };
  }
  throw new Error("请先在 Codex 终端处理该原生请求，再回复“继续”");
}

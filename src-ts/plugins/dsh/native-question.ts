/** 在页面内调用 DSH 已挂载的原生问答入口，不模拟普通聊天或自动选择推荐项。 */
export async function mabDshQuestion(sessionId: string, answer?: string, expectedKey?: string): Promise<{ key: string; text: string; accepted?: boolean } | null> {
  const content = document.querySelector('[data-conversation-content][data-conversation-session]');
  if (content?.getAttribute("data-conversation-session") !== sessionId) throw new Error("DSH_QUESTION_SESSION_CHANGED：问题所属会话已变化，未提交答案");
  const panels = [...document.querySelectorAll<HTMLElement>("[data-question-key]")].filter(node => node.getClientRects().length);
  let pending: any;
  for (const panel of panels) {
    const reactKey = Object.keys(panel).find(key => key.startsWith("__reactFiber$"));
    let fiber = reactKey ? (panel as any)[reactKey] : undefined;
    let candidate: any;
    // 只读取当前面板的祖先属性，不扫描其它会话的组件或缓存。
    for (let depth = 0; fiber && depth < 40; depth++, fiber = fiber.return) {
      const value = fiber.memoizedProps?.pending ?? fiber.memoizedProps?.matched;
      if (value?.key === panel.getAttribute("data-question-key") && value.sessionId === sessionId && Array.isArray(value.questions)) { candidate = value; break; }
    }
    if (!candidate || typeof candidate.answer !== "function" || typeof candidate.snapshot !== "function") throw new Error("DSH_QUESTION_UNSUPPORTED：已显示选择面板，但无法识别原生答复入口，请升级插件；未自动选择");
    if (candidate.review !== undefined || candidate.snapshot().closed) continue;
    if (pending) throw new Error("DSH_QUESTION_AMBIGUOUS：发现多个待答面板，未提交答案");
    pending = candidate;
  }
  if (!pending) {
    if (answer !== undefined) throw new Error("DSH_QUESTION_EXPIRED：原问题已关闭或失效，未将答案作为新任务发送");
    return null;
  }
  const snapshot = pending.snapshot();
  if (snapshot.channel === "none") throw new Error("DSH_QUESTION_UNAVAILABLE：问题尚无可用答复通道，原任务未重发");
  const questions = pending.questions as Array<{ id: string; question: string; detail?: string; multiSelect?: boolean; options?: Array<{ label: string; description?: string }> }>;
  if (!questions.length || questions.length > 20 || questions.some(q => !q || typeof q.id !== "string" || !q.id || typeof q.question !== "string" || !q.question || q.options !== undefined && (!Array.isArray(q.options) || q.options.length > 50 || q.options.some(o => !o || typeof o.label !== "string" || !o.label)))) throw new Error("DSH_QUESTION_INVALID：原生题目或选项格式无效");
  const text = ["DSH 正在等待你的选择（原任务保留）：", ...questions.map((q, i) => [
    `问题 ${i + 1}：${q.question}${q.multiSelect ? "（可多选）" : ""}`, q.detail,
    ...(q.options ?? []).map((o, n) => `${n + 1}. ${o.label}${o.description ? `：${o.description}` : ""}`),
  ].filter(Boolean).join("\n")), questions.length === 1 ? "请在当前 AUN 对话回复选项编号或直接输入答案；多选用逗号分隔。" : "请在当前 AUN 对话逐行回答，例如：1: 2（第 1 题选第 2 项），2: 我的答案。"].join("\n\n");
  if (answer === undefined) {
    pending.takeTime?.();
    return { key: pending.key, text };
  }
  if (pending.key !== expectedKey) throw new Error("DSH_QUESTION_CHANGED：待答问题已变化，未提交旧问题的答案");
  const values = new Map<number, string>();
  if (questions.length === 1) values.set(1, answer.trim());
  else for (const line of answer.trim().split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s*[:：]\s*(.+)$/);
    if (!match || values.has(Number(match[1])) || Number(match[1]) < 1 || Number(match[1]) > questions.length) return { key: pending.key, text: `尚未提交：请按题号逐行回答所有问题。\n\n${text}` };
    values.set(Number(match[1]), match[2].trim());
  }
  const answers = questions.map((q, i) => {
    const value = values.get(i + 1) ?? "";
    const options = q.options ?? [];
    if (!value) return null;
    if (/^\d+(?:\s*[,，、]\s*\d+)*$/.test(value) && options.length) {
      const indices = [...new Set(value.split(/[,，、]/).map(Number))];
      if ((!q.multiSelect && indices.length !== 1) || indices.some(n => n < 1 || n > options.length)) return null;
      return { id: q.id, selected: indices.map(n => options[n - 1].label) };
    }
    const option = options.find(o => o.label === value);
    return { id: q.id, selected: option ? [option.label] : [], ...(!option ? { custom: value } : {}) };
  });
  if (answers.some(value => value === null)) return { key: pending.key, text: `尚未提交：选项编号无效或题目未答全。\n\n${text}` };
  await pending.answer({ answers });
  return { key: pending.key, text, accepted: true };
}

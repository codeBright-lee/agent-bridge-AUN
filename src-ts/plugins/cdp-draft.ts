import { appendFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 空闲时先备份旧草稿，再通过编辑器原生删除事件清理，避免只修改 DOM。 */
export async function recoverCdpDraft(
  evaluate: (expression: string) => Promise<unknown>,
  editorSelector: string,
  stopSelector: string,
  dataDir = join(tmpdir(), "agent-bridge-draft-recovery"),
  expected?: { text: string; url: string },
): Promise<void> {
  const state = await evaluate(`(() => ({
    text: document.querySelector(${JSON.stringify(editorSelector)})?.innerText ?? null,
    generating: Boolean(document.querySelector(${JSON.stringify(stopSelector)})),
    url: document.URL ?? ''
  }))()`) as { text: string | null; generating: boolean; url: string };
  if (state.generating) throw new Error("桌面端正在生成回复，不能清理输入或切换会话");
  if (state.text === null) throw new Error("桌面端输入框未就绪");
  if (expected && (state.text !== expected.text || state.url !== expected.url)) return;
  if (!state.text?.trim()) return;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await appendFile(join(dataDir, "draft-recovery.jsonl"), JSON.stringify({ time: new Date().toISOString(), url: state.url, text: state.text }) + "\n", { encoding: "utf8", mode: 0o600 });
  const cleared = await evaluate(`(() => {
    const editor = document.querySelector(${JSON.stringify(editorSelector)});
    const unchanged = () => editor && document.querySelector(${JSON.stringify(editorSelector)}) === editor
      && editor.innerText === ${JSON.stringify(state.text)} && (document.URL ?? '') === ${JSON.stringify(state.url)}
      && !document.querySelector(${JSON.stringify(stopSelector)});
    if (!unchanged()) return false;
    editor.focus();
    if (!unchanged()) return false;
    // 千问编辑器由 React 管理内部值，优先调用编辑器控制器，避免只清空 DOM。
    let fiber = editor[Object.keys(editor).find(key => key.startsWith('__reactFiber')) ?? ''];
    for (let depth = 0; fiber && depth < 24; depth++, fiber = fiber.return) {
      const controller = fiber.memoizedProps?.ref?.current;
      if (controller && typeof controller.clear === 'function') {
        controller.clear();
        return !editor.innerText.trim();
      }
      if (controller && typeof controller.setValue === 'function') {
        controller.setValue('');
        return !editor.innerText.trim();
      }
    }
    const selection = window.getSelection();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand('delete');
    const current = document.querySelector(${JSON.stringify(editorSelector)});
    return Boolean(current && !current.innerText.trim());
  })()`);
  if (cleared !== true) throw new Error("旧草稿已备份，但输入内容发生变化或清理失败，保留当前内容");
}

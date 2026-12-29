import type { LayoutControl } from "./profile";

// 桌面包只携带这个无依赖模块，不能通过白名单间接加载宿主的 Ajv 和 semver。
export const LAYOUT_ATTRIBUTE_NAMES = new Set<string>(["role", "aria-label", "contenteditable", "data-testid", "data-voice-input-target", "data-slot", "data-appearance", "data-slate-editor", "data-composer-input", "data-composer-seat", "data-conversation-content", "data-codex-composer", "data-part-type", "data-conversation-user-text", "uia-automation-id", "uia-control-type", "uia-name", "uia-class-name"]);
export const LAYOUT_CLASS_TOKENS = new Set<string>(["chat-input-editor-text", "data-slate-editor", "composer", "hero"]);

function cssString(value: string): string {
  return value.replace(/[^A-Za-z0-9 _-]/g, character => `\\${character.codePointAt(0)!.toString(16)} `);
}

function descriptorPart(input: Pick<LayoutControl, "tag" | "attributes" | "classTokens">): string {
  const tag = input.tag ? input.tag.toLowerCase() : "*";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(tag === "*" ? "a" : tag)) throw new Error("布局控件标签无效");
  const attributes = Object.entries(input.attributes).map(([name, value]) => {
    if (!LAYOUT_ATTRIBUTE_NAMES.has(name) || typeof value !== "string" || value.length > 256) throw new Error(`布局控件属性无效：${name}`);
    return `[${name}="${cssString(value)}"]`;
  }).sort().join("");
  const classes = (input.classTokens ?? []).map(token => {
    if (!LAYOUT_CLASS_TOKENS.has(token) || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(token)) throw new Error(`布局控件类名无效：${token}`);
    return `.${token}`;
  }).sort().join("");
  return `${tag}${attributes}${classes}`;
}

export function buildControlSelector(control: LayoutControl): string {
  const current = descriptorPart(control);
  return control.ancestor ? `${descriptorPart(control.ancestor)} ${current}` : current;
}

/** 仅生成定位和可见性探测表达式，不包含点击、输入、提交或其它副作用。 */
export function buildControlProbeExpression(control: LayoutControl, scopedSelector?: string): string {
  const validatedSelector = buildControlSelector(control);
  const selector = JSON.stringify(scopedSelector ?? validatedSelector);
  return `(() => { const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[hidden],[aria-hidden="true"],[inert]'); const matches = [...document.querySelectorAll(${selector})]; return { matches: matches.length, visible: matches.some(visible), blocked: matches.some(node => node.closest('[disabled],[aria-disabled="true"]')) }; })()`;
}


import type { LayoutControl } from "./profile";
import { LAYOUT_ATTRIBUTE_NAMES, LAYOUT_CLASS_TOKENS } from "./profile";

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
export function buildControlProbeExpression(control: LayoutControl): string {
  const selector = JSON.stringify(buildControlSelector(control));
  return `(() => { const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[hidden],[aria-hidden="true"],[inert]'); const matches = [...document.querySelectorAll(${selector})]; return { matches: matches.length, visible: matches.length === 1 && visible(matches[0]), blocked: matches.some(node => node.closest('[disabled],[aria-disabled="true"]')) }; })()`;
}


import { parser, Strikethrough, Table } from "@lezer/markdown";

const markdownParser = parser.configure([Strikethrough, Table]);
const literalNodes = new Set([
  "Autolink", "Link", "Image", "LinkReference", "InlineCode", "FencedCode", "CodeBlock",
  "HTMLTag", "HTMLBlock", "Comment", "ProcessingInstruction",
]);
const urlStart = /https?:\/\//i;
const bareUrl = /(?<![A-Za-z0-9_/@\\])https?:\/\/[^\s<>"'`|，。！？；：、（）【】《》「」『』“”‘’]+/gi;
const unfinishedUrl = /(?<![A-Za-z0-9_/@\\])(?:h|ht|htt|http|https|https?:\/?|https?:\/\/[^\s<>"'`|，。！？；：、（）【】《》「」『』“”‘’]*)$/i;

function urlEnd(candidate: string): number {
  let parentheses = 0, brackets = 0;
  for (const character of candidate) {
    if (character === "(") parentheses++;
    if (character === ")") parentheses--;
    if (character === "[") brackets++;
    if (character === "]") brackets--;
  }
  let end = candidate.length;
  while (end) {
    const last = candidate[end - 1];
    if (last === ")" && parentheses < 0) parentheses++;
    else if (last === "]" && brackets < 0) brackets++;
    else if (!/[.,!?;:…]/.test(last)) break;
    end--;
  }
  return end;
}

function* replyParts(text: string): Iterable<{ text: string; link?: true }> {
  if (!urlStart.test(text)) { yield { text }; return; }
  // 带 URL 字段的 JSON 回执保留原字节，供调用方解析。
  if (/^\s*[\[{]/.test(text)) {
    try { JSON.parse(text); yield { text }; return; } catch { /* 普通 Markdown 正文 */ }
  }
  const literal: { from: number; to: number }[] = [];
  const closingMarks = new Map<number, { from: number; open: number }>();
  markdownParser.parse(text).iterate({ enter(node) {
    if (node.name === "EmphasisMark" || node.name === "StrikethroughMark") {
      const parent = node.node.parent;
      if (parent?.to === node.to) closingMarks.set(node.to, { from: node.from, open: parent.from });
    }
    if (!literalNodes.has(node.name)) return;
    literal.push({ from: node.from, to: node.to });
    return false;
  } });
  let cursor = 0, range = 0;
  for (const match of text.matchAll(bareUrl)) {
    const from = match.index;
    while (range < literal.length && literal[range].to <= from) range++;
    if (literal[range]?.from <= from) continue;
    const next = literal[range];
    const ipv6 = /^https?:\/\/\[[\da-f:.]+\]/i.exec(match[0]);
    const candidate = next && (!ipv6 || next.from >= from + ipv6[0].length) ? match[0].slice(0, next.from - from) : match[0];
    let end = from + urlEnd(candidate);
    // 下划线等也是合法的路径字符。只有网址外侧成对的 Markdown 标记才移出链接。
    for (let mark = closingMarks.get(end); mark && mark.open < from; mark = closingMarks.get(end)) end = mark.from;
    const url = text.slice(from, end);
    if (!URL.canParse(url) || !urlStart.test(url)) continue;
    yield { text: text.slice(cursor, from) };
    yield { text: url, link: true };
    cursor = end;
  }
  yield { text: text.slice(cursor) };
}

/** 显式 CommonMark 链接保留网址原样，括号和查询参数也无需重写。 */
export function formatAunReplyMarkdown(text: string): string {
  return Array.from(replyParts(text), part => part.link ? `<${part.text}>` : part.text).join("");
}

function inlineLink(url: string): string {
  const literal = url.replace(/\\|&(?=[\w#]{1,32};)/g, "\\$&");
  const label = literal.replace(/[\[\]*_~]/g, "\\$&");
  const destination = literal.replace(/[()]/g, "\\$&");
  return `[${label}](${destination})`;
}

export function formatAunGroupReply(text: string, allowLinkCard = true):
  { type: "link"; url: string; title: string; text: string } | { type: "text"; text: string; format: "markdown" } {
  const parts = Array.from(replyParts(text));
  if (allowLinkCard && parts.length === 3 && parts[1].link) {
    const [before, link, after] = parts;
    const prefix = before.text.trim();
    const label = /^([\p{L}\p{N}][\p{L}\p{N} \t_-]{0,79})[：:]$/u.exec(prefix)?.[1]?.trimEnd();
    // 卡片只呈现一个网址。保留正文、多个链接和 Markdown 的排版时，使用行内链接。
    if ((!prefix || label) && /^[\s.,!?;:，。！？；：、…]*$/.test(after.text)) {
      const url = new URL(link.text);
      const authority = /^https:\/\/([^/?#]+)/i.exec(link.text)?.[1];
      if (authority && !authority.includes("@") && !/[\\\p{Cc}]/u.test(link.text)) {
        const title = label && !/^(?:链接|网址|url|link)$/i.test(label) ? label : url.hostname;
        return { type: "link", url: link.text, title, text };
      }
    }
  }
  return { type: "text", text: parts.map(part => part.link ? inlineLink(part.text) : part.text).join(""), format: "markdown" };
}

/** 先识别整段 Markdown，再按字节分片，尽可能让整个链接落在同一条消息。 */
export function* aunReplyMarkdownUnits(text: string, maxBytes: number): Iterable<string> {
  for (const part of replyParts(text)) {
    if (part.link && Buffer.byteLength(part.text) + 2 <= maxBytes) yield `<${part.text}>`;
    else yield* part.text;
  }
}

/** 等后续增量补齐开放的代码块和可能被拆开的网址，完整正文可直接发送。 */
export function readyAunReplyLength(text: string): number {
  const lineStart = text.lastIndexOf("\n") + 1;
  const tail = text.slice(lineStart);
  let cut = unfinishedUrl.test(tail) || /\]\(<?$/.test(tail) ? lineStart : text.length;
  if (!text.includes("```") && !text.includes("~~~")) return cut;
  markdownParser.parse(text).iterate({ enter(node) {
    if (node.name === "FencedCode" && !(node.node.lastChild?.name === "CodeMark" && node.node.lastChild.from > node.from)) {
      cut = Math.min(cut, text.lastIndexOf("\n", node.from - 1) + 1);
      return false;
    }
  } });
  return cut;
}

import assert from "node:assert/strict";
import test from "node:test";
import { formatAunReplyMarkdown, readyAunReplyLength } from "../src-ts/plugins/aun/reply-markdown";

test("AUN 的 HTTP 链接保留中文标点、配对括号、查询参数和片段", () => {
  const raw = "入口：https://example.com/a(b)?x=1&y=2#week，备份 (http://example.org/help).\n**https://example.net/路径**";
  const expected = "入口：<https://example.com/a(b)?x=1&y=2#week>，备份 (<http://example.org/help>).\n**<https://example.net/路径>**";
  assert.equal(formatAunReplyMarkdown(raw), expected);
  assert.equal(formatAunReplyMarkdown(expected), expected);
});

test("AUN 不把相邻网址路径中的下划线当成 Markdown 样式", () => {
  const urls = ["https://example.com/files/__.mp4", "https://example.com/files/__.txt", "http://[::1]:8080/path"];
  assert.equal(formatAunReplyMarkdown(urls.join("\n")), urls.map(url => `<${url}>`).join("\n"));
});

test("AUN 保留现有 Markdown 链接、引用定义、图片、代码和 JSON", () => {
  const existing = [
    '[链接](https://example.com/a(b) "https://example.com/说明")',
    '![图](https://example.com/image.png) [见资料][资料] <https://example.com/old>',
    '`https://example.com/code` 和 `` https://example.com/quoted ` ``',
    '',
    '[资料]: https://example.com/reference',
    '',
    '> ```sh',
    '> curl https://example.com/shell',
    '> ```',
    '',
    '    https://example.com/indented',
    '',
  ].join("\n");
  assert.equal(formatAunReplyMarkdown(`${existing}\n正文：https://example.org/docs。`), `${existing}\n正文：<https://example.org/docs>。`);
  const json = JSON.stringify({ url: "https://example.com/api" }, null, 2);
  assert.equal(formatAunReplyMarkdown(json), json);
  assert.equal(formatAunReplyMarkdown("无网址，保留 ftp://example.com/file 和 AID example.agentid.cn。"), "无网址，保留 ftp://example.com/file 和 AID example.agentid.cn。");
});

test("AUN 暂缓未闭合代码块，正文里的完整网址仍可在下一批发送", () => {
  const prefix = "示例在这里。\n";
  const open = prefix + "```sh\ncurl https://example.com/code\n";
  assert.equal(readyAunReplyLength(open), prefix.length);
  const complete = open + "```\n链接：https://example.com/help。";
  assert.equal(readyAunReplyLength(complete), complete.length);
  assert.equal(formatAunReplyMarkdown(complete), open + "```\n链接：<https://example.com/help>。");
});

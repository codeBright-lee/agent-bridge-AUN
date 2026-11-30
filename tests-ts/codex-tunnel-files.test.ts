import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import type { AgentAttachment } from "../src-ts/agent";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "codex-file-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace"); await mkdir(cwd);
  const plugin = new CodexTunnelPlugin();
  let identity = "same-process", returnedId = "exact", currentCwd = cwd;
  const reads: unknown[] = [], uploaded: AgentAttachment[] = [];
  const client = { connected: () => true, getIdentity: () => identity, request: async (method: string, params: unknown) => {
    assert.equal(method, "thread/read"); reads.push(params);
    return { thread: { id: returnedId, cwd: currentCwd, status: { type: "active" } } };
  } };
  (plugin as any).client = client; (plugin as any).context = { config: {}, dataDir: root };
  const ability = plugin.abilities.find(a => a.definition.path === "agent/session/files");
  assert.ok(ability, "缺少将本地文件链接交付 FS 的能力");
  const controller = new AbortController();
  const invocation = { providerAid: "codex.agentid.cn", callerAid: "devproj.agentid.cn", path: ability.definition.path, signal: controller.signal,
    uploadAttachments: async (items: readonly AgentAttachment[]) => {
      uploaded.push(...items);
      return items.map((item, index) => ({ owner_aid: "codex.agentid.cn", object_key: `shared/object-${uploaded.length + index}/${item.filename.replace(/[^a-z0-9.]/gi, "_")}`,
        filename: item.filename, content_type: item.contentType, size_bytes: item.data.byteLength, sha256: createHash("sha256").update(item.data).digest("hex") }));
    } };
  return { root, cwd, uploaded, reads, invocation, controller, ability,
    identity: (value: string) => { identity = value; }, returnedId: (value: string) => { returnedId = value; }, cwdTo: (value: string) => { currentCwd = value; },
    run: (text: string) => ability.handler({ sessionId: "exact", text }, invocation) as Promise<any> };
}

test("本地报告上传一次并替换重复链接，网页与文件行号保留", async t => {
  const f = await fixture(t), filename = "安装及实测 (中文).md", file = join(f.cwd, filename);
  await writeFile(file, "# 实测记录\n中文报告\n");
  const result = await f.run(`网页：[语音聊天](https://192.168.31.239:8045/audio_duplex?lang=zh)\n[实测](<${file}:12>)\n[再次查看](${pathToFileURL(file).href}#L12)`);
  assert.equal(result.sessionId, "exact");
  assert.equal(f.uploaded.length, 1);
  assert.equal(f.uploaded[0].contentType, "text/markdown");
  assert.equal(Buffer.from(f.uploaded[0].data).toString(), "# 实测记录\n中文报告\n");
  assert.equal(result.attachments.length, 1);
  assert.equal((result.text.match(/https:\/\/codex.agentid.cn\/shared\//g) ?? []).length, 2);
  assert.match(result.text, /\[实测\]\(https:/);
  assert.match(result.text, /#L12\)/);
  assert.match(result.text, /https:\/\/192.168.31.239:8045\/audio_duplex\?lang=zh/);
  assert.doesNotMatch(result.text, /file:\/\/|workspace/);
});

test("图片与相对路径支持括号和空格，代码示例不上传", async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, "图片.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await writeFile(join(f.cwd, "报告 (终稿).txt"), "done");
  const code = "`[代码](./不存在.txt)`\n```md\n[示例](/not-a-real-file.md)\n```";
  const result = await f.run(`![图片](./图片.png)\n[报告](./报告 (终稿).txt)\n${code}`);
  assert.equal(f.uploaded.length, 2);
  assert.equal(f.uploaded[0].kind, "image");
  assert.equal(f.uploaded[1].filename, "报告 (终稿).txt");
  assert.ok(result.text.includes(code));
  assert.match(result.text, /!\[图片\]\(https:/);
  assert.doesNotMatch(result.text, /交付失败/);
});

test("缺失文件不再保留坏链接，正常正文与其它文件仍交付", async t => {
  const f = await fixture(t); await writeFile(join(f.cwd, "ok.txt"), "ok");
  const result = await f.run("正文必须保留。[缺失](./missing.txt)\n[正常](./ok.txt)");
  assert.match(result.text, /正文必须保留/);
  assert.match(result.text, /CODEX_FILE_NOT_FOUND/);
  assert.doesNotMatch(result.text, /\[缺失\]\(/);
  assert.equal(f.uploaded.length, 1);
  assert.equal(result.attachments.length, 1);
});

test("单文件超限和目录仅返回交付原因，不读取或上传", async t => {
  const f = await fixture(t), big = join(f.cwd, "大报告.txt");
  await writeFile(big, "x"); await truncate(big, 32 * 1024 * 1024 + 1);
  const result = await f.run(`[过大](${big})\n[目录](./)`);
  assert.match(result.text, /CODEX_FILE_TOO_LARGE/);
  assert.match(result.text, /CODEX_FILE_NOT_REGULAR/);
  assert.equal(f.uploaded.length, 0);
});

test("普通无害文件也不能越出工作目录，隐藏目录不自动交付", async t => {
  const f = await fixture(t); await writeFile(join(f.root, "普通文档.txt"), "普通文件");
  await mkdir(join(f.cwd, ".git")); await writeFile(join(f.cwd, ".git", "普通文档.txt"), "普通文件");
  const result = await f.run("[上级文档](../普通文档.txt)\n[内部数据](./.git/普通文档.txt)");
  assert.match(result.text, /CODEX_FILE_OUTSIDE_WORKSPACE/);
  assert.match(result.text, /CODEX_FILE_PROTECTED/);
  assert.equal(f.uploaded.length, 0);
});

test("上传失败保留回答，错误包含阶段，后续文件仍可交付", async t => {
  const f = await fixture(t); await writeFile(join(f.cwd, "report.txt"), "完成");
  f.invocation.uploadAttachments = async () => { throw new Error("AUN_FS_UPLOAD_FAILED：连接暂不可用"); };
  const result = await f.run("任务已完成。[报告](./report.txt)");
  assert.match(result.text, /任务已完成/);
  assert.match(result.text, /CODEX_FILE_UPLOAD_FAILED.*AUN_FS_UPLOAD_FAILED/);
  assert.equal(result.attachments, undefined);
  assert.doesNotMatch(result.text, /\[报告\]\(/);
});

test("精确线程和认证调用者必须匹配，取消或连接变化停止交付", async t => {
  const f = await fixture(t); await writeFile(join(f.cwd, "ok.txt"), "ok");
  await assert.rejects(f.ability.handler({ sessionId: "exact", text: "[报告](./ok.txt)" }, { ...f.invocation, callerAid: undefined }), /认证/);
  f.returnedId("another"); await assert.rejects(f.run("[报告](./ok.txt)"), /线程/);
  f.returnedId("exact");
  f.invocation.uploadAttachments = async () => { f.identity("changed"); return []; };
  await assert.rejects(f.run("[报告](./ok.txt)"), /连接|进程/);
  f.controller.abort(new Error("取消文件交付"));
  await assert.rejects(f.run("[报告](./ok.txt)"), /取消文件交付/);
});

test("普通网页与代码示例不触发上传，百分号文件名正常交付", async t => {
  const f = await fixture(t);
  const unchanged = "[网页](https://example.com/a) [邮件](mailto:user@example.com)\n`[代码](./sample.txt)`\n~~~md\n[示例](./sample.txt)\n~~~";
  assert.equal((await f.run(unchanged)).text, unchanged);
  assert.equal(f.uploaded.length, 0);
  await writeFile(join(f.cwd, "完成100%.txt"), "complete");
  assert.ok((await f.run("[报告](./完成100%.txt)")).attachments?.length);
});

test("Windows 原生路径和 file URL 引用同一文件", { skip: process.platform !== "win32" ? "Windows 路径只在 Windows 文件系统验证" : false }, async t => {
  const f = await fixture(t), file = join(f.cwd, "Windows 报告.txt");
  await writeFile(file, "Windows");
  const result = await f.run(`[本机](<${file}>) [URL](${pathToFileURL(file).href})`);
  assert.equal(result.attachments.length, 1);
  assert.equal((result.text.match(/https:\/\//g) ?? []).length, 2);
});

test("单段超过八个文件时只上传前八个并保留具体提示", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 9; i++) await writeFile(join(f.cwd, `${i}.txt`), "普通报告");
  const result = await f.run(Array.from({ length: 9 }, (_, i) => `[报告${i}](./${i}.txt)`).join("\n"));
  assert.equal(result.attachments.length, 8);
  assert.match(result.text, /CODEX_FILE_COUNT_LIMIT/);
});

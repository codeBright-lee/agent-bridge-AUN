import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { runInNewContext } from "node:vm";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync, type PathLike } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fsPromises = require("node:fs/promises");
import * as doubao from "../src-ts/plugins/doubao/cdp-client";
import { DesktopProcessManager } from "../src-ts/desktop-process-manager";
import { DoubaoPlugin, clearDoubaoSandboxRuntime } from "../src-ts/plugins/doubao";
import { DoubaoCdpClient, doubaoStreamErrorMessage, requestBody, responseTextScript } from "../src-ts/plugins/doubao/cdp-client";
import { layoutMaintenanceUnresolved, parseLayoutMaintenanceReply } from "../src-ts/plugins/doubao/layout-maintenance";

const maintenanceEvidence = { page: "/chat/:conversation", inputs: [{ tag: "div", attributes: { "data-testid": "chat_input_input" }, editable: true, inert: false, ancestors: [] }],
  actions: [{ tag: "button", attributes: { role: "button", "data-testid": "create_conversation_button" }, inert: false,
    ancestors: [{ tag: "div", attributes: { "data-testid": "chat-route-layout" } }] }] };

test("豆包插件运行时版本与发布清单一致", async () => {
  const packageManifest = JSON.parse(await readFile(join(process.cwd(), "packages/doubao/package.json"), "utf8"));
  const pluginManifest = JSON.parse(await readFile(join(process.cwd(), "packages/doubao/plugin.json"), "utf8"));
  const runtimeVersion = new DoubaoPlugin().manifest.version;
  assert.equal(runtimeVersion, packageManifest.version);
  assert.equal(runtimeVersion, pluginManifest.version);
});

import { buildUploadInjection, cleanupUploadScript } from "../src-ts/plugins/doubao/attachments";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";
import { recoverDesktop, retainDesktop } from "../src-ts/plugins/desktop-runtime";

test.beforeEach(t => { (t as import("node:test").TestContext).mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => false); });

const imageUrl = "https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/test.png?signature=test";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

test("豆包损坏运行时清理不保留大副本，保留登录目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-sandbox-runtime-"));
  await mkdir(join(root, "sandbox_runtime"));
  await writeFile(join(root, "sandbox_runtime", "marker"), "stale");
  await writeFile(join(root, "Local State"), "login");
  try {
    await clearDoubaoSandboxRuntime(root);
    await assert.rejects(readFile(join(root, "sandbox_runtime", "marker")));
    assert.deepEqual(await fsPromises.readdir(root), ["Local State"]);
    assert.equal(await readFile(join(root, "Local State"), "utf8"), "login");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("豆包沙盒异常恢复后以原会话重试请求", async () => {
  const plugin = new DoubaoPlugin();
  (plugin as any).sandboxRecoveryConfig = {};
  let recoveries = 0;
  (plugin as any).recoverSandboxRuntime = async () => { recoveries++; };
  let attempts = 0;
  const client = {
    complete: async (_text: string, _signal?: AbortSignal, _attachments?: unknown[], conversationId?: string) => {
      attempts++;
      assert.equal(conversationId, "conversation-123");
      if (attempts === 1) throw new Error("450172 NativeSandboxError: sandbox is unavailable");
      return { text: "恢复后成功", sessionId: conversationId };
    },
  };

  assert.deepEqual(await (plugin as any).completeWithSandboxRecovery(client, "继续任务", undefined, undefined, "conversation-123"), {
    text: "恢复后成功",
    sessionId: "conversation-123",
  });
  assert.equal(recoveries, 1);
  assert.equal(attempts, 2);
});

test("豆包升级清理保留桌面，普通停止仍关闭桥接持有的进程", async t => {
  const terminated: unknown[] = [];
  t.mock.method(desktopLaunch, "terminateOwnedProcess", async (child: unknown) => { if (child) terminated.push(child); });
  let closed = 0;
  const plugin = new DoubaoPlugin({ connect: async () => undefined, close: async () => { closed++; }, connected: () => true, direct: async () => "回复" });
  const owned = { pid: 12345 };
  await plugin.activate({ config: {} });
  (plugin as any).ownedProcess = owned;
  await plugin.deactivate("reload", { preserveDesktop: true });
  assert.equal(closed, 1);
  assert.deepEqual(terminated, []);
  await plugin.activate({ config: {} });
  (plugin as any).ownedProcess = owned;
  await plugin.deactivate();
  assert.deepEqual(terminated, [owned]);
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("豆包原生上传保护已有草稿，并只清理本次唯一文件名", () => {
  const items = [{ name: "marker.txt", uploadName: "unique-marker.txt", type: "text/plain", size: 6, base64: "bWFya2Vy" }];
  const input: any = { dispatchEvent() { assert.equal(this.files[0].name, "unique-marker.txt"); } };
  let draft = "未发送正文";
  let area: any;
  const page = { document: { querySelector(selector: string) { return selector.includes("contenteditable") ? { textContent: draft } : selector.includes("attachment_area") ? area : input; } },
    atob, Uint8Array, Event, File: class { constructor(_parts: unknown, readonly name: string) {} },
    DataTransfer: class { files: any[] = []; items = { add: (file: any) => this.files.push(file) }; },
    MouseEvent: class {},
  };
  assert.match(runInNewContext(buildUploadInjection(items), page), /未发送草稿/);
  draft = "";
  assert.equal(runInNewContext(buildUploadInjection(items), page), "started");
  assert.equal(Object.hasOwn(input, "files"), false);
  const deleted: number[] = [];
  area = { __reactFiberTest: { memoizedProps: { attachmentStates: [{ fileName: "unique-marker.txt" }, { fileName: "用户新上传.txt" }] } }, querySelectorAll: () => [0, 1].map(index => ({ dispatchEvent() { deleted.push(index); } })) };
  assert.match(runInNewContext(buildUploadInjection(items), page), /未发送草稿/);
  runInNewContext(`(${cleanupUploadScript})(["unique-marker.txt"])`, page);
  assert.deepEqual(deleted, [0]);
});

test("豆包附件按原生附件块传递文件和图片，保留独立文本消息", () => {
  const uploaded = [
    { type: "file", fileName: "marker.txt", fileKey: "tos/file.txt", localKey: "file-key", size: 27, parseState: 1 },
    { type: "image", fileName: "colors.png", fileKey: "tos/image.png", localKey: "image-key", size: 100, imageWidth: 64, imageHeight: 64 },
  ];
  const body = JSON.parse((requestBody as any)("读取附件", "conversation", "bot", [], uploaded));
  assert.equal(body.messages.length, 2);
  const block = body.messages[0].content_block[0];
  assert.equal(block.block_type, 10052);
  const [file, image] = block.content.attachment_block.attachments;
  assert.deepEqual(file.file, { uri: "tos/file.txt", url: "", file_type: 0, name: "marker.txt", size: 27 });
  assert.equal(file.type, 3);
  assert.equal(file.parse_state, 1);
  assert.equal(image.type, 1);
  assert.equal(image.image.uri, "tos/image.png");
  assert.equal(image.image.image_ori.width, 64);
  assert.equal(body.messages[1].content_block[0].content.text_block.text, "读取附件");
});

test("豆包插件声明附件输入并向完整客户端传递附件，旧客户端明确拒绝", async () => {
  const attachment = { kind: "file" as const, data: Buffer.from("marker"), filename: "marker.txt", contentType: "text/plain" };
  let received: unknown;
  const client = { async connect() {}, async close() {}, connected: () => true, direct: async () => "文本", complete: async (_text: string, _signal?: unknown, items?: unknown) => { received = items; return { text: "已读取" }; } };
  const plugin = new DoubaoPlugin(client);
  try {
    await plugin.activate({ config: {} });
    assert.equal((plugin as any).attachmentInput, true);
    await plugin.handle({ task: "读取附件", attachments: [attachment] });
    assert.deepEqual(received, [attachment]);
  } finally { await plugin.deactivate(); }
  const legacy = new DoubaoPlugin({ ...client, complete: undefined });
  try {
    await legacy.activate({ config: {} });
    await assert.rejects(legacy.handle({ task: "读取附件", attachments: [attachment] }), /不支持附件/);
  } finally { await legacy.deactivate(); }
});

test("豆包模型来源由服务端创建独立会话，不切换用户桌面", async () => {
  const controller = new AbortController();
  const calls: unknown[] = [];
  const client = {
    async connect() {}, async close() {}, connected: () => true, direct: async () => "不应使用普通入口",
    createSession: async () => { calls.push("create"); },
    complete: async (text: string, signal?: AbortSignal, _items?: unknown, conversationId?: string) => {
      calls.push([text, signal, conversationId]);
      return { text: "模型 JSON", sessionId: "314159" };
    },
  };
  const plugin = new DoubaoPlugin(client as any);
  try {
    await plugin.activate({ config: {} });
    assert.deepEqual(await (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-thread", timeoutMs: 5000, signal: controller.signal }), { text: "模型 JSON" });
    assert.deepEqual(calls, [["模型提示", controller.signal, ""]]);
  } finally { await plugin.deactivate(); }
});

test("豆包共享技能目录只接受有限数量的规范绝对路径", async () => {
  const plugin = new DoubaoPlugin({ connect: async () => undefined, close: async () => undefined, connected: () => true, direct: async () => "回复" });
  await assert.rejects(plugin.activate({ config: { skillDirs: ["relative"] } }), /规范绝对路径/);
  await assert.rejects(plugin.activate({ config: { skillDirs: Array.from({ length: 9 }, (_, index) => `/skills/${index}`) } }), /最多 8 个/);
});

test("豆包普通任务显式加载共享技能与引用，普通消息和模型来源不注入技能", async () => {
  const dir = await mkdtemp(join(tmpdir(), "doubao-skills-"));
  const skills = join(dir, "skills");
  await mkdir(join(skills, "daily-summary", "references"), { recursive: true });
  await writeFile(join(skills, "daily-summary", "SKILL.md"), "---\nname: daily-summary\ndescription: 整理日报\n---\n先收集真实结果。\n");
  await writeFile(join(skills, "daily-summary", "references/check.md"), "验证退出码。\n");
  const tasks: string[] = [];
  const client = { async connect() {}, async close() {}, connected: () => true, direct: async (text: string) => (tasks.push(text), "直连回复"), complete: async (text: string) => (tasks.push(text), { text: "完成", sessionId: "123" }), createSession: async () => undefined };
  const plugin = new DoubaoPlugin(client as any);
  try {
    await plugin.activate({ config: { skillDirs: [skills] } });
    assert.match((await plugin.handle({ task: "/skill run daily-summary 整理今天的工作" })).text, /完成/);
    assert.match(tasks[0], /先收集真实结果/);
    assert.match(tasks[0], /验证退出码/);
    assert.match(tasks[0], /整理今天的工作/);
    await plugin.handle({ task: "普通任务" });
    assert.equal(tasks[1], "普通任务");
    await (plugin as any).modelProvider.complete({ prompt: "模型 JSON", sessionId: "pa", timeoutMs: 5000, signal: new AbortController().signal });
    assert.equal(tasks[2], "模型 JSON");
  } finally { await plugin.deactivate(); await rm(dir, { recursive: true, force: true }); }
});

test("豆包共享技能缺失或重名时不发送任务", async () => {
  const dir = await mkdtemp(join(tmpdir(), "doubao-skills-invalid-"));
  const one = join(dir, "one"), two = join(dir, "two");
  await mkdir(join(one, "daily-summary"), { recursive: true });
  await mkdir(join(two, "daily-summary"), { recursive: true });
  const skill = "---\nname: daily-summary\ndescription: 整理日报\n---\n流程。\n";
  await writeFile(join(one, "daily-summary/SKILL.md"), skill);
  await writeFile(join(two, "daily-summary/SKILL.md"), skill);
  let calls = 0;
  const client = { async connect() {}, async close() {}, connected: () => true, direct: async () => "不应发送", complete: async () => { calls++; return { text: "不应发送", sessionId: "123" }; } };
  const plugin = new DoubaoPlugin(client as any);
  try {
    await plugin.activate({ config: { skillDirs: [one, two] } });
    await assert.rejects(plugin.handle({ task: "/skill run daily-summary 整理今天的工作" }), /重名|歧义/);
    await assert.rejects(plugin.handle({ task: "/skill run missing 整理今天的工作" }), /不存在|无效/);
    await assert.rejects(plugin.handle({ task: "/skill run daily-summary" }), /命令格式|用法/);
    await writeFile(join(two, "daily-summary/SKILL.md"), "未完成的技能文档");
    await assert.rejects(plugin.handle({ task: "/skill run daily-summary 整理今天的工作" }), /无效|损坏/);
    await rm(two, { recursive: true });
    await writeFile(join(one, "daily-summary/references"), "这里不是目录");
    await assert.rejects(plugin.handle({ task: "/skill run daily-summary 整理今天的工作" }), /引用目录/);
    assert.equal(calls, 0);
  } finally { await plugin.deactivate(); await rm(dir, { recursive: true, force: true }); }
});

test("豆包在访问页面前明确拒绝视频与不支持的文件类型", async () => {
  const client = new DoubaoCdpClient({ mode: "chat" });
  for (const [filename, contentType, error] of [["clip.mp4", "video/mp4", /不支持视频/], ["archive.zip", "application/zip", /不支持.*文件类型/]] as const) {
    await assert.rejects((client.complete as any)("读取附件", undefined, [{ kind: "file", data: Buffer.from("data"), filename, contentType }]), error);
  }
});

test("豆包上传和清理同时失败时保留两个错误", async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 3000 }) as any;
  let uploadName = "";
  client.evaluate = async (expression: string) => {
    if (expression.includes("const transfer = new DataTransfer")) { uploadName = expression.match(/"uploadName":"([^"]+)"/)![1]; return "started"; }
    if (expression.includes("names.includes")) throw new Error("清理测试失败");
    return [{ fileName: uploadName, size: 6, status: "Error" }];
  };
  await assert.rejects(client.uploadAttachments([{ kind: "file", data: Buffer.from("marker"), filename: "marker.txt", contentType: "text/plain" }], new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(String(error.errors[0]), /上传或解析失败/);
    assert.match(String(error.errors[1]), /清理测试失败/);
    return true;
  });
});

test("豆包上传启动阶段异常也清理本次附件", async () => {
  const client = new DoubaoCdpClient({ mode: "chat" }) as any;
  let cleaned = false;
  client.evaluate = async (expression: string) => {
    if (expression.includes("names.includes")) { cleaned = true; return "cleaned"; }
    throw new Error("上传启动失败");
  };
  await assert.rejects(client.uploadAttachments([{ kind: "file", data: Buffer.from("marker"), filename: "marker.txt", contentType: "text/plain" }], new AbortController().signal), /上传启动失败/);
  assert.equal(cleaned, true);
});

test("豆包只提取生成完成的图片并去重，排除会话头像", () => {
  const extract = new Function(`return (${(doubao as any).responseImagesScript})`)();
  const image = { status: 2, image_ori: { url: imageUrl, width: 2048, height: 2048 } };
  const block = { block_type: 2074, content: { creation_block: { creations: [{ image }, { image }, { image: { ...image, status: 1 } }] } } };
  assert.deepEqual(extract({ avatar: { image_ori: { url: "avatar" } }, patch_op: [{ patch_value: { content_block: [block] } }] }), [imageUrl]);
  assert.deepEqual(extract(null), []);
});

test("豆包只收集本轮原生块中完成的图片、文件和视频，不读取正文地址或本地路径", () => {
  const extract = new Function(`return (${(doubao as any).responseArtifactsScript})`)();
  const image = { type: 1, id: "image-1", image: { status: 2, image_ori: { url: imageUrl } } };
  const video = { type: 2, id: "video-1", video: { status: 3, vid: "video-id", download_url: "" } };
  const imageBlock = { block_type: 2074, is_finish: true, content: { creation_block: { creations: [image, video, video, { ...video, id: "pending", video: { status: 2, vid: "pending-id" } }] } } };
  const fileBlock = { block_type: 10020, block_id: "file-1", is_finish: true, content: { file_block: { name: "output.txt", uri: "tos/output.txt", url: "", path: "C:/private/output.txt", type: "txt" } } };
  const result = extract({ patch_op: [{ patch_value: { content_block: [imageBlock, fileBlock, fileBlock, { ...fileBlock, is_finish: false }, { ...fileBlock, content: { file_block: { name: "private.txt", path: "C:/private/private.txt" } } }, { block_type: 10000, content: { text_block: { text: "https://example.com/fake.mp4" } } }] } }] });
  assert.deepEqual(result, {
    artifacts: [{ kind: "image", url: imageUrl }, { kind: "video", vid: "video-id" }, { kind: "file", filename: "output.txt", uri: "tos/output.txt" }],
    pending: true,
  });
  assert.deepEqual(extract({ block_type: 10020, is_finish: true, content_obj: { name: "second.csv", url: "https://example.com/second.csv", type: "csv" } }).artifacts, [{ kind: "file", filename: "second.csv", url: "https://example.com/second.csv" }]);
  assert.deepEqual(extract({ ...imageBlock, is_finish: false }).artifacts, []);
  assert.deepEqual(extract({ ...fileBlock, is_finish: false }), { artifacts: [], pending: true });
  assert.deepEqual(extract({ block_type: 2074, is_finish: true, content_obj: { creations: [{ type: 2, video: { status: 4, vid: "failed" } }] } }), { artifacts: [], pending: false, failed: true });
  assert.deepEqual(extract(null), { artifacts: [], pending: false });
});

test("豆包本地电脑只读回传本轮原生产物块提供的准确路径", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "mab-doubao-files-"));
  const filename = "倍距点数轴题.docx";
  const filePath = join(workspace, filename);
  const data = Buffer.from("word-file-content");
  await writeFile(filePath, data);
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const extract = new Function(`return (${doubao.responseArtifactsScript})`)();
  const result = extract([
    { block_type: 10019, is_finish: true, content: { file_operation_block: { file_type: "file", path: filePath } } },
    { block_type: 10019, is_finish: true, content: { file_operation_block: { file_type: "shell", path: filePath } } },
  ], workspace);
  assert.deepEqual(result, { artifacts: [{ kind: "file", filename, path: filePath, workspace }], pending: false });
  assert.deepEqual(extract({ block_type: 10019, is_finish: true, content: { file_operation_block: { file_type: "file", path: "C:\\Users\\molian\\Documents\\result.docx" } } }), {
    artifacts: [{ kind: "file", filename: "result.docx", path: "C:\\Users\\molian\\Documents\\result.docx", workspace: undefined }], pending: false,
  });

  const attachment = await doubao.downloadDoubaoArtifact(result.artifacts[0] as any);
  assert.equal(attachment.kind, "file");
  assert.equal(attachment.filename, filename);
  assert.deepEqual(attachment.data, data);
  const outside = await mkdtemp(join(tmpdir(), "mab-doubao-outside-"));
  const outsidePath = join(outside, "outside.docx");
  await writeFile(outsidePath, data);
  t.after(() => rm(outside, { recursive: true, force: true }));
  const externalArtifact = { ...result.artifacts[0], filename: "outside.docx", path: outsidePath } as any;
  const fromOutsideWorkspace = await doubao.downloadDoubaoArtifact(externalArtifact);
  assert.deepEqual(fromOutsideWorkspace.data, data);
  assert.equal(fromOutsideWorkspace.filename, "outside.docx");
});

test("豆包不把文件差异补丁当成最终附件", () => {
  const extract = new Function(`return (${doubao.responseArtifactsScript})`)();
  const result = extract({
    block_type: 10019,
    is_finish: true,
    content: { file_operation_block: { file_type: "diff", path: "C:\\Users\\molian\\workspace\\build_composition.py" } },
  }, "C:\\Users\\molian\\workspace");
  assert.deepEqual(result, { artifacts: [], pending: false });
});

test("豆包回传本地文件块中的 Word 文档", () => {
  const extract = new Function(`return (${doubao.responseArtifactsScript})`)();
  const result = extract({
    block_type: 10063,
    is_finish: true,
    content: { local_file_block: { type: "docx", name: "从有意思出发.docx", path: "C:\\Users\\molian\\Doubao\\chats\\2026-11-05\\new-chat-4\\从有意思出发.docx", uri: "" } },
  }, "C:\\Users\\molian\\Doubao\\chats\\2026-11-05\\new-chat-4");
  assert.deepEqual(result, {
    artifacts: [{ kind: "file", filename: "从有意思出发.docx", path: "C:\\Users\\molian\\Doubao\\chats\\2026-11-05\\new-chat-4\\从有意思出发.docx", workspace: "C:\\Users\\molian\\Doubao\\chats\\2026-11-05\\new-chat-4" }],
    pending: false,
  });
});

test("豆包不回传内部会话工作区文件", () => {
  const extract = new Function(`return (${doubao.responseArtifactsScript})`)();
  const result = extract([
    { block_type: 10019, is_finish: true, content: { file_operation_block: { file_type: "file", path: "C:\\Users\\molian\\AppData\\Roaming\\agent-bridge\\state\\doubao\\desktop-profile\\Default\\.doubao\\agent_mode\\workspace\\.sessions\\conversation\\agents\\task\\draft.xml" } } },
  ], "C:\\Users\\molian\\Doubao\\chats\\2026-11-05\\new-chat-4");
  assert.deepEqual(result, { artifacts: [], pending: false });
});

test("豆包相对产物路径基于符号链接工作区的真实路径解析", async t => {
  const root = await mkdtemp(join(tmpdir(), "mab-doubao-symlink-workspace-"));
  const workspace = join(root, "real", "workspace");
  const sibling = join(root, "real", "sibling");
  const alias = join(root, "workspace-link");
  await mkdir(workspace, { recursive: true });
  await mkdir(sibling, { recursive: true });
  await symlink(workspace, alias, "junction");
  const data = Buffer.from("resolved through the real workspace");
  await writeFile(join(sibling, "result.txt"), data);
  t.after(() => rm(root, { recursive: true, force: true }));

  const attachment = await doubao.downloadDoubaoArtifact({ kind: "file", filename: "result.txt", path: "../sibling/result.txt", workspace: alias });
  assert.deepEqual(attachment.data, data);
});

for (const taskBound of [false, true]) test(`豆包本轮产物被系统拒绝读取时在原会话请求只读权限${taskBound ? "并回传原生授权" : ""}`, { timeout: 8_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "mab-doubao-permission-workspace-"));
  const outside = await mkdtemp(join(tmpdir(), "mab-doubao-permission-output-"));
  const filePath = join(outside, "result.docx");
  await writeFile(filePath, "generated document");
  t.after(async () => { await rm(workspace, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });

  const interaction = { interactionId: "download.sandbox_auth", revision: "permission-one", sessionId: "conversation-123",
    prompt: "豆包申请只读访问该文件所在目录，请授权后继续。", options: [{ optionId: "allow", label: "允许一次" }, { optionId: "reject", label: "拒绝" }] };
  const submissions: string[] = [];
  const readablePath = join(workspace, "readable.txt");
  const secondDeniedPath = join(outside, "second.docx");
  await writeFile(readablePath, "readable attachment");
  const results = [
    { ok: true, reply: "文件已生成", conversationId: "conversation-123", artifacts: [{ kind: "image", url: imageUrl }, { kind: "file", filename: "result.docx", path: filePath, workspace }, { kind: "file", filename: "readable.txt", path: readablePath, workspace }, { kind: "file", filename: "second.docx", path: secondDeniedPath, workspace }] },
    { ok: true, reply: interaction.prompt, conversationId: "conversation-123", ...(taskBound ? { waitingForInput: true, interactionId: interaction.interactionId, interaction } : {}), artifacts: [{ kind: "file", filename: "result.docx", path: filePath, workspace }] },
  ];
  const client = new DoubaoCdpClient({ timeoutMs: 5_000, fetchImpl: async () => new Response(png, { headers: { "content-type": "image/png" } }) }) as any;
  const realpath = fsPromises.realpath;
  const deniedRead = mock.method(fsPromises, "realpath", async (path: PathLike) => {
    if (String(path) !== filePath && String(path) !== secondDeniedPath) return realpath(path);
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  });
  client.connect = async () => {};
  client.connected = () => true;
  client.evaluate = async (expression: string) => {
    if (expression.includes("sandboxEnvironmentController")) { submissions.push(expression); return "started"; }
    if (expression === "window.__mab_doubao_result") return JSON.stringify(results[submissions.length - 1]);
    assert.fail(`意外的 CDP 求值：${expression}`);
  };

  try {
    const response = await client.complete("生成 Word 文件", undefined, undefined, undefined, undefined, undefined, taskBound ? { mode: "task-bound" } : undefined);
    if (taskBound) {
      assert.deepEqual(response.interaction, interaction, "权限申请不能丢失原任务的授权卡片");
      assert.equal(client.pendingInteractionSessionId(), "conversation-123");
      assert.ok(submissions[1].includes("task-bound"));
    }
    assert.equal(response.text, "文件已生成\n\n豆包申请只读访问该文件所在目录，请授权后继续。");
    assert.equal(response.sessionId, "conversation-123");
    assert.equal(response.attachments?.length, 2, "权限申请不能丢掉同轮已读取或拒读后仍可读取的附件");
    assert.equal(response.images?.length, 1);
    assert.equal(response.attachments?.[1].filename, "readable.txt");
    assert.deepEqual(response.attachments?.[1].data, Buffer.from("readable attachment"));
    assert.equal(submissions.length, 2);
    assert.ok(submissions[1].includes(filePath));
    assert.ok(submissions[1].includes(secondDeniedPath));
    assert.ok(submissions[1].includes("权限申请"));
    assert.ok(submissions[1].includes("不要重新生成"));
    assert.ok(submissions[1].includes("不要声称权限已授予"));
  } finally { deniedRead.mock.restore(); }
});

test("豆包本地电脑富媒体卡片采集完成原图，忽略工具预览和未完成卡片", () => {
  const extract = new Function(`return (${doubao.responseArtifactsScript})`)();
  const image = { status: 2, image_ori: { url: imageUrl }, image_thumb: { url: "https://example.com/thumb.png" } };
  const card = { block_type: 10084, is_finish: true, content: { rich_media_layout_block: { media: [{ type: 6, creation: { type: 1, image } }, { type: 0 }] } } };
  assert.deepEqual(extract([
    { block_type: 10010, is_finish: true, content: { gen_image_block: { images: [{ uri: "https://example.com/preview", full_size_url: ["https://example.com/preview"] }] } } },
    card, card,
  ]), { artifacts: [{ kind: "image", url: imageUrl }], pending: false });
  assert.deepEqual(extract({ ...card, is_finish: false }), { artifacts: [], pending: true });
});

test("豆包异步产物只匹配同会话、本轮回复或原始问题引用", () => {
  const file = { block_type: 10020, is_finish: true, content_obj: { name: "result.txt", uri: "own-file" } };
  const question = "59158521582734851";
  const messages = [
    { message_id: "old", conversation_id: "own", ext: { reference_info: '{"referenced_message_id":1}' }, content_block: [file] },
    { message_id: "other", conversation_id: "other", ext: { reference_info: `{"referenced_message_id":${question}}` }, content_block: [file] },
    { message_id: "later", conversation_id: "own", ext: { reference_info: `{"referenced_message_id":${question}}` }, content_block: [file] },
  ];
  const page = { location: { pathname: "/chat/own" }, document: { querySelectorAll: () => messages.map(message => ({ __reactFiberTest: { memoizedProps: { message } } })) } };
  const result = runInNewContext(`(${(doubao as any).currentResponseArtifactsScript})("own", ["${question}"], [])`, page);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { artifacts: [{ kind: "file", filename: "result.txt", uri: "own-file" }], pending: false });
  const unmatched = runInNewContext(`(${(doubao as any).currentResponseArtifactsScript})("own", ["different"], [])`, page);
  assert.deepEqual(JSON.parse(JSON.stringify(unmatched)), { artifacts: [], pending: false });
});

test("豆包文件与视频下载限制可信域名、类型、字节和总预算", async () => {
  const download = (doubao as any).downloadDoubaoArtifact;
  assert.equal(typeof download, "function");
  const videoUrl = "https://v11-vdl.doubao.com/test.mp4";
  const fileUrl = "https://p3-flow-sign.byteimg.com/test.txt";
  const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
  const fetchVideo = async (_url: unknown, init: RequestInit) => { assert.equal(init.redirect, "error"); return new Response(mp4, { headers: { "content-type": "video/mp4" } }); };
  const video = await download({ kind: "video", url: videoUrl }, fetchVideo);
  assert.equal(video.kind, "file"); assert.equal(video.contentType, "video/mp4"); assert.deepEqual(video.data, mp4);
  assert.match(video.filename, /\.mp4$/);
  const currentVideo = await download({ kind: "video", url: "https://v3-default.douyin.com/test.mp4" }, fetchVideo);
  assert.equal(currentVideo.contentType, "video/mp4"); assert.deepEqual(currentVideo.data, mp4);
  await assert.rejects(download({ kind: "video", url: "https://v4-default.douyin.com/test.mp4" }, () => { assert.fail("未验证的视频域名不得请求"); }), /地址/);
  const file = await download({ kind: "file", url: fileUrl, filename: "../result.txt" }, async () => new Response("marker", { headers: { "content-type": "text/plain;charset=utf-8" } }));
  assert.equal(file.filename, "result.txt"); assert.equal(file.contentType, "text/plain");
  for (const url of ["http://127.0.0.1/test", "https://example.com/test", "https://v11-vdl.doubao.com.evil.com/test", "https://user:pass@p3-flow-sign.byteimg.com/test", "https://p3-flow-sign.byteimg.com:444/test"]) {
    await assert.rejects(download({ kind: "file", url, filename: "result.txt" }, () => { assert.fail("非法地址不得请求"); }), /地址/);
  }
  await assert.rejects(download({ kind: "video", url: videoUrl }, async () => new Response("html", { headers: { "content-type": "video/mp4" } })), /内容与类型/);
  await assert.rejects(download({ kind: "video", url: videoUrl }, async () => new Response(mp4, { headers: { "content-type": "text/html" } })), /类型/);
  await assert.rejects(download({ kind: "file", url: fileUrl, filename: "result.txt" }, async () => new Response("marker", { headers: { "content-type": "text/plain", "content-length": "40000000" } })), /过大/);
  await assert.rejects(download({ kind: "file", url: fileUrl, filename: "result.txt" }, async () => new Response("marker", { headers: { "content-type": "text/plain" } }), undefined, 3), /过大/);
});

test("豆包完整回复等待本轮异步视频，并将图片、文件、视频统一回传", async () => {
  const videoUrl = "https://v26-show.douyinvod.com/video.mp4", fileUrl = "https://p3-flow-sign.byteimg.com/output.txt";
  const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
  const image = { block_type: 2074, is_finish: true, content: { creation_block: { creations: [{ type: 1, image: { status: 2, image_ori: { url: imageUrl } } }] } } };
  const file = { block_type: 10020, is_finish: true, content: { file_block: { uri: "own-file", name: "output.txt" } } };
  const video = { block_type: 2074, is_finish: true, content_obj: { creations: [{ type: 2, video: { status: 3, vid: "own-video" } }] } };
  const stream = [
    ["STREAM_MSG_NOTIFY", { meta: { conversation_id: "other" }, content: { content_block: [{ ...file, content: { file_block: { uri: "other-file", name: "other.txt" } } }] } }],
    ["SSE_ACK", { ack_client_meta: { conversation_id: "own" }, query_list: [{ question_id: "59158521582734851" }] }],
    ["STREAM_MSG_NOTIFY", { meta: { message_id: "reply", conversation_id: "own", user_type: 2 }, content: { content_block: [image, file], ext: { has_video_gen: "1" }, tts_content: "已提交生成" } }],
    ["SSE_REPLY_END", {}],
  ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data).replace(/"question_id":"(\d+)"/g, '"question_id":$1')}\n\n`).join("");
  const calls: string[] = [];
  const message = { message_id: "later", conversation_id: "own", ext: { reference_info: '{"referenced_message_id":59158521582734851}' }, content_block: [video] };
  const page: any = { window: {}, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, location: { pathname: "/chat/own" }, performance: { getEntriesByType: () => [] }, URL, AbortController, TextDecoder,
    document: { querySelectorAll: () => [{ __reactFiberTest: { memoizedProps: { message } } }] },
    fetch: async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === "/chat/completion") return new Response(stream);
      calls.push(path);
      if (path === "/alice/message/get_file_url") { assert.deepEqual(JSON.parse(String(init.body)), { uris: ["own-file"], type: "file" }); return new Response(JSON.stringify({ code: 0, data: { file_urls: [{ uri: "own-file", main_url: fileUrl }] } })); }
      assert.equal(path, "/samantha/video/get_play_info"); assert.deepEqual(JSON.parse(String(init.body)), { vid: "own-video" });
      return new Response(JSON.stringify({ code: 0, data: { play_infos: [{ main: videoUrl }] } }));
    },
  };
  const client = new DoubaoCdpClient({ mode: "chat", conversationId: "own", timeoutMs: 5000, fetchImpl: async (input) => new Response(String(input) === imageUrl ? png : String(input) === videoUrl ? mp4 : "marker", { headers: { "content-type": String(input) === imageUrl ? "image/png" : String(input) === videoUrl ? "video/mp4" : "text/plain" } }) }) as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  const result = await client.complete("生成产物");
  assert.equal(result.images.length, 1);
  assert.deepEqual(result.attachments.map((item: any) => item.contentType).sort(), ["image/png", "text/plain", "video/mp4"]);
  assert.deepEqual(calls.sort(), ["/alice/message/get_file_url", "/samantha/video/get_play_info"]);
});

test("豆包并发请求串行完成上传、回复和下载后再开始下一轮", { timeout: 10_000 }, async () => {
  const uploadStarted = deferred<void>(), uploadGate = deferred<void>();
  const requestStarted = deferred<void>(), requestGate = deferred<void>();
  const downloadStarted = deferred<void>(), downloadGate = deferred<void>();
  const uploads: string[] = [], requests: string[] = [];
  const block = { block_type: 2074, is_finish: true, content: { creation_block: { creations: [{ image: { status: 2, image_ori: { url: imageUrl } } }] } } };
  const page = {
    window: {}, URL, AbortController, TextDecoder,
    navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] },
    fetch: async (_url: string, init: RequestInit) => {
      const text = JSON.parse(String(init.body)).messages.at(-1).content_block[0].content.text_block.text;
      requests.push(text);
      if (text === "请求甲") { requestStarted.resolve(); await requestGate.promise; }
      return new Response(`event: STREAM_MSG_NOTIFY\ndata: ${JSON.stringify({ content: { content_block: text === "请求甲" ? [block] : [{ content: { text_block: { text: "第二轮回复" } } }] } })}\n\nevent: CHUNK_DELTA\ndata: ${JSON.stringify({ text: text === "请求甲" ? "第一轮回复" : "" })}\n\n`);
    },
  };
  const client = new DoubaoCdpClient({ mode: "chat", conversationId: "test", timeoutMs: 5000, fetchImpl: async () => {
    downloadStarted.resolve(); await downloadGate.promise;
    return new Response(png, { headers: { "content-type": "image/png" } });
  } }) as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  client.uploadAttachments = async (items: { filename: string }[]) => {
    uploads.push(items[0].filename);
    if (items[0].filename === "甲.txt") { uploadStarted.resolve(); await uploadGate.promise; }
    return [];
  };
  const attachment = (filename: string) => [{ kind: "file", data: Buffer.from("marker"), contentType: "text/plain", filename }];
  const first = client.complete("请求甲", undefined, attachment("甲.txt"));
  await uploadStarted.promise;
  const second = client.complete("请求乙", undefined, attachment("乙.txt"));
  await new Promise(setImmediate);
  const duringUpload = { uploads: [...uploads], requests: [...requests] };
  uploadGate.resolve(); await requestStarted.promise;
  requestGate.resolve(); await downloadStarted.promise;
  const duringDownload = { uploads: [...uploads], requests: [...requests] };
  downloadGate.resolve();
  const results = await Promise.all([first, second]);
  assert.deepEqual(duringUpload, { uploads: ["甲.txt"], requests: [] });
  assert.deepEqual(duringDownload, { uploads: ["甲.txt"], requests: ["请求甲"] });
  assert.deepEqual(results.map(item => item.text), ["第一轮回复", "第二轮回复"]);
  assert.equal(results[0].attachments.length, 1);
  assert.equal(results[1].attachments, undefined);
});

test("豆包本地电脑任务持续产生流式进度时超过静默超时仍等待最终回复", { timeout: 10_000 }, async () => {
  const client = new DoubaoCdpClient({ timeoutMs: 1_100 }) as any;
  let requestId = "", polls = 0, progressSequence = 0, completed = false;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => {
    if (expression.includes("buildGeneralAgentCompletionTaskParam")) {
      requestId = expression.match(/"unique_key":"([^"]+)"/)?.[1] ?? "";
      assert.ok(requestId);
      setTimeout(() => { progressSequence = 1; }, 600);
      setTimeout(() => { progressSequence = 2; }, 1_300);
      setTimeout(() => { completed = true; }, 2_300);
      return "started";
    }
    if (expression === "window.__mab_doubao_result") {
      polls++;
      return completed ? JSON.stringify({ requestId, ok: true, reply: "图片已生成", conversationId: "123" }) : null;
    }
    if (expression === "window.__mab_doubao_progress") return { requestId, sequence: progressSequence };
  };

  const result = await client.complete("生成图片");
  assert.equal(result.text, "图片已生成");
  assert.equal(polls, 3);
});

for (const state of ["无输出", "进度不再变化", "其他请求的进度"] as const) {
  test(`豆包本地电脑${state}不能持续延长等待`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const client = new DoubaoCdpClient({ timeoutMs: 2_000 }) as any;
    let requestId = "", polls = 0;
    client.connect = async () => {};
    client.evaluate = async (expression: string) => {
      if (expression.includes("buildGeneralAgentCompletionTaskParam")) {
        requestId = expression.match(/"unique_key":"([^"]+)"/)?.[1] ?? "";
        assert.ok(requestId);
        return "started";
      }
      if (expression === "window.__mab_doubao_result") { polls++; return null; }
      if (expression === "window.__mab_doubao_progress") return { requestId: state === "其他请求的进度" ? "other-request" : requestId, sequence: state === "无输出" ? 0 : state === "进度不再变化" ? 1 : polls };
    };
    const result = assert.rejects(client.complete("等待本轮回复"), (error: any) => error.code === "DOUBAO_REPLY_TIMEOUT");
    for (let i = 0; i < 5; i++) { await new Promise(setImmediate); t.mock.timers.tick(1_000); }
    await result;
    assert.equal(polls, state === "进度不再变化" ? 3 : 2);
  });
}

for (const late of ["成功", "失败"]) {
  test(`豆包前轮超时后的晚${late}回调不覆盖下一轮结果`, { timeout: 10_000 }, async () => {
    const firstResponse = deferred<Response>(), nextResponse = deferred<Response>(), nextStarted = deferred<void>();
    let requests = 0;
    const page: any = {
      window: {}, URL, AbortController, TextDecoder,
      navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] },
      fetch: () => { if (++requests === 1) return firstResponse.promise; nextStarted.resolve(); return nextResponse.promise; },
    };
    const client = new DoubaoCdpClient({ mode: "chat", conversationId: "test", timeoutMs: 20 }) as any;
    client.connect = async () => {};
    client.evaluate = async (expression: string) => runInNewContext(expression, page);
    await assert.rejects(client.complete("请求甲"), /等待豆包回复超时/);
    const next = client.complete("请求乙"); await nextStarted.promise;
    if (late === "成功") firstResponse.resolve(new Response('event: CHUNK_DELTA\ndata: {"text":"过期回复"}\n\n'));
    else firstResponse.reject(new Error("过期错误"));
    await new Promise(setImmediate);
    const resultAfterLateCallback = page.window.__mab_doubao_result;
    nextResponse.resolve(new Response('event: CHUNK_DELTA\ndata: {"text":"本轮回复"}\n\n'));
    const result = await next;
    assert.equal(resultAfterLateCallback, null);
    assert.equal(result.text, "本轮回复");
  });
}

test("豆包图片结果仍清理回复中重复的用户问题", () => {
  assert.equal((doubao as any).cleanDoubaoReply("生成宇航员橘猫图片已为你生成。", "生成宇航员橘猫图片"), "已为你生成。");
  assert.equal((doubao as any).cleanDoubaoReply("已生成图片。", "生成宇航员橘猫图片"), "已生成图片。");
});

test("豆包流式合并不吞掉正文中重复出现的词", () => {
  assert.equal(
    (doubao as any).mergeDoubaoReply("天空是蓝色。海水也是", "蓝色"),
    "天空是蓝色。海水也是蓝色",
  );
});

test("豆包预分配失败且未确认时复用原请求有限重试", { timeout: 10_000 }, async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
  const bodies: string[] = [];
  let requests = 0;
  const page = { window: {}, URL, AbortController, TextDecoder, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] }, fetch: async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    if (++requests === 1) return new Response('event: STREAM_ERROR\ndata: {"error_code":718013001,"error_msg":"预分配会话位置信息失败"}\n\n');
    return new Response('event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"123"}}\n\nevent: CHUNK_DELTA\ndata: {"text":"重试后回复"}\n\n');
  } };
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  const result = await client.complete("重试请求");
  assert.equal(result.text, "重试后回复");
  assert.equal(requests, 2);
  assert.equal(bodies[0], bodies[1]);
});

test("豆包预分配失败重试耗尽时保留平台错误码", { timeout: 10_000 }, async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
  let requests = 0;
  const page = { window: {}, URL, AbortController, TextDecoder, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] }, fetch: async () => {
    requests++;
    return new Response('event: STREAM_ERROR\ndata: {"error_code":718013001,"error_msg":"预分配会话位置信息失败"}\n\n');
  } };
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  await assert.rejects(client.complete("重试请求"), /718013001.*尝试 3 次/);
  assert.equal(requests, 3);
});

test("豆包已确认或已有进展的流错误不自动重发", { timeout: 10_000 }, async () => {
  for (const stream of [
    'event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"123"}}\n\nevent: STREAM_ERROR\ndata: {"error_code":718013001,"error_msg":"预分配会话位置信息失败"}\n\n',
    'event: CHUNK_DELTA\ndata: {"text":"已开始"}\n\nevent: STREAM_ERROR\ndata: {"error_code":718013001,"error_msg":"预分配会话位置信息失败"}\n\n',
    'event: STREAM_CHUNK\ndata: {"patch_op":[{"patch_value":{"content_block":[{"block_type":10020,"is_finish":false,"content":{"file_block":{"name":"生成中.pdf","uri":"pending"}}}]}}]}\n\nevent: STREAM_ERROR\ndata: {"error_code":718013001,"error_msg":"预分配会话位置信息失败"}\n\n',
  ]) {
    const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 2_000 }) as any;
    let requests = 0;
    const page = { window: {}, URL, AbortController, TextDecoder, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] }, fetch: async () => { requests++; return new Response(stream); } };
    client.connect = async () => {};
    client.evaluate = async (expression: string) => runInNewContext(expression, page);
    await assert.rejects(client.complete("不要重复发送"), /718013001/);
    assert.equal(requests, 1);
  }
});

test("豆包轮询期间 CDP 断开时重连后继续读取原结果且不重发", async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
  let connected = 0;
  let disconnected = false;
  let submissions = 0;
  const page = { window: {}, URL, AbortController, TextDecoder, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] }, fetch: async () => {
    submissions++;
    return new Response('event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"456"}}\n\nevent: CHUNK_DELTA\ndata: {"text":"断线后继续回复"}\n\n');
  } };
  client.connect = async () => { connected++; };
  client.evaluate = async (expression: string) => {
    if (expression.includes("new AbortController()")) disconnected = true;
    if (expression === "window.__mab_doubao_result" && disconnected) { disconnected = false; throw new Error("豆包 CDP 已断开"); }
    return runInNewContext(expression, page);
  };
  const result = await client.complete("断线恢复");
  assert.equal(result.text, "断线后继续回复");
  assert.equal(connected, 2);
  assert.equal(submissions, 1);
});

for (const recoveredState of ["已完成", "有新进度", "无新进度", "仍然断开"] as const) {
  test(`豆包本地电脑流恢复跨过截止时间后核对原任务：${recoveredState}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const client = new DoubaoCdpClient({ timeoutMs: 2_000 }) as any;
    let requestId = "", sequence = 0, submissions = 0, disconnected = false, reads = 0, connections = 0;
    client.connect = async () => {
      if (++connections > 1) t.mock.timers.tick(2_500);
    };
    client.evaluate = async (expression: string) => {
      if (expression.includes("buildGeneralAgentCompletionTaskParam")) {
        submissions++;
        requestId = expression.match(/"unique_key":"([^"]+)"/)?.[1] ?? "";
        return "started";
      }
      if (expression === "window.__mab_doubao_request_id") return requestId;
      if (expression === "window.__mab_doubao_result") {
        reads++;
        if (!disconnected && reads === 2) {
          disconnected = true;
          throw new Error("豆包 CDP 已断开");
        }
        assert.ok(reads <= 4, "没有新进度时不得无限重连");
        if (reads > 2 && recoveredState === "仍然断开") throw new Error("豆包 CDP 已断开");
        if (reads > 2 && recoveredState === "有新进度") sequence = 1;
        return reads > (recoveredState === "有新进度" ? 3 : 2) && (recoveredState === "已完成" || recoveredState === "有新进度")
          ? JSON.stringify({ requestId, ok: true, reply: "断线期间完成的回复", conversationId: "123" }) : null;
      }
      if (expression === "window.__mab_doubao_progress") return { requestId, sequence };
    };

    const running = client.complete("断线期间持续生成", undefined, undefined, "");
    void running.catch(() => undefined);
    for (let i = 0; i < 5; i++) { await new Promise(setImmediate); t.mock.timers.tick(1_000); }
    if (recoveredState === "已完成" || recoveredState === "有新进度") assert.equal((await running).text, "断线期间完成的回复");
    else await assert.rejects(running, (error: any) => error.code === "DOUBAO_REPLY_TIMEOUT");
    assert.equal(reads, recoveredState === "有新进度" ? 4 : 3, "恢复后应重新读取原请求结果");
    assert.equal(connections, 2);
    assert.equal(submissions, 1, "恢复不应重复提交任务");
  });
}

test("豆包任务执行中 CDP 连接超时且原端点不可达时不重启或重复提交", async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000, recoverCdp: async () => { recoveries++; connected = true; } } as any) as any;
  let connected = false, connections = 0, recoveries = 0, disconnected = false, submissions = 0;
  let requestId = "";
  client.connected = () => connected;
  client.connect = async () => {
    connections++;
    if (connections === 2) throw Object.assign(new Error("The operation was aborted due to timeout (23)"), { code: "ETIMEDOUT" });
    connected = true;
  };
  client.evaluate = async (expression: string) => {
    if (expression.includes("new AbortController()")) { submissions++; requestId = JSON.parse(expression.match(/window\.__mab_doubao_request_id = (.*?);/)?.[1] ?? '""'); disconnected = true; return "started"; }
    if (expression === "window.__mab_doubao_result" && disconnected) { disconnected = false; connected = false; throw new Error("豆包 CDP 已断开"); }
    if (expression === "window.__mab_doubao_request_id") return requestId;
    if (expression === "window.__mab_doubao_result") return JSON.stringify({ ok: true, reply: "恢复后的原任务回复", conversationId: "123" });
  };
  await assert.rejects(client.complete("执行中的任务"), (error: any) => error.code === "DOUBAO_RESULT_UNKNOWN");
  assert.equal(recoveries, 0);
  assert.equal(submissions, 1);
});

test("豆包 CDP 命令超时但旧 socket 仍打开时重建连接并继续读取原任务", { timeout: 10_000 }, async () => {
  const original = globalThis.WebSocket;
  const sockets: TestWebSocket[] = [];
  let discoveries = 0;
  let submissions = 0;
  let requestId = "";
  class TestWebSocket {
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(raw: string) {
      const request = JSON.parse(raw) as { id: number; params?: { expression?: string } };
      const expression = request.params?.expression ?? "";
      if (expression.includes("new AbortController()")) { submissions++; requestId = JSON.parse(expression.match(/window\.__mab_doubao_request_id = (.*?);/)?.[1] ?? '""'); }
      if (sockets[0] === this && expression === "window.__mab_doubao_result") return;
      const value = expression === "window.__mab_doubao_request_id"
        ? requestId
        : expression === "window.__mab_doubao_result"
          ? JSON.stringify({ ok: true, reply: "超时后恢复的回复", conversationId: "456" })
          : "started";
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value } } }) }));
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  const desktop = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 2_500, createCdp: desktop.createCdp, fetchImpl: async () => {
    discoveries++;
    return new Response(JSON.stringify([
      { type: "page", url: "doubao://doubao-chat/chat/test", webSocketDebuggerUrl: "ws://127.0.0.1:9227/devtools/page/same" },
    ]));
  } });
  const cdp = (client as any).cdp.bind(client);
  (client as any).cdp = (method: string, params: Record<string, unknown>, timeoutMs = 50) => cdp(method, params, timeoutMs);
  try {
    assert.equal((await client.complete("超时后继续")).text, "超时后恢复的回复");
    assert.equal(discoveries, 2);
    assert.equal(sockets.length, 2);
    assert.equal(submissions, 1);
  } finally { await client.close(); globalThis.WebSocket = original; }
});

test("豆包等待流结束时不重复注入请求", async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
  let submissions = 0, polls = 0;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => {
    if (expression.includes("new AbortController()")) { submissions++; return "started"; }
    if (expression === "window.__mab_doubao_result" && ++polls >= 2) return JSON.stringify({ ok: true, reply: "原任务回复", conversationId: "456" });
  };
  assert.equal((await client.complete("只提交一次")).text, "原任务回复");
  assert.equal(submissions, 1);
});

test("豆包重连后原页面任务丢失时明确报告结果未知，不重发", async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
  let submissions = 0;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => {
    if (expression.includes("new AbortController()")) { submissions++; return "started"; }
    if (expression === "window.__mab_doubao_result") throw new Error("豆包 CDP 已断开");
  };
  await assert.rejects(client.complete("不能重复执行"), (error: any) => error.code === "DOUBAO_RESULT_UNKNOWN" && /原任务|页面/.test(error.message));
  assert.equal(submissions, 1);
});

test("豆包 CDP 连接暂时失败会重试并记录恢复，耗尽时保留端口和原因", async () => {
  const logs: string[] = [];
  const client = new DoubaoCdpClient({ mode: "chat", port: 19227, timeoutMs: 4_000, logger: { warn: (message: string) => logs.push(message) } } as any) as any;
  let attempts = 0;
  client.openConnection = async () => { if (++attempts < 3) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
  await client.connect();
  assert.equal(attempts, 3);
  assert.ok(logs.some(message => /19227.*重试/.test(message)));
  attempts = 0;
  client.openConnection = async () => { attempts++; throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
  await assert.rejects(client.complete("未提交的任务"), (error: any) => error.code === "DOUBAO_CDP_UNAVAILABLE" && /19227.*ECONNREFUSED/.test(error.message));
  assert.equal(attempts, 3);
});

test("豆包预分配失败遇到取消不再重试", async () => {
  const controller = new AbortController();
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
  let submissions = 0;
  const page = { window: {}, URL, AbortController, TextDecoder, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] }, fetch: async () => {
    submissions++; controller.abort();
    return new Response('event: STREAM_ERROR\ndata: {"error_code":718013001,"error_msg":"预分配会话位置信息失败"}\n\n');
  } };
  client.connect = async () => {};
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  await assert.rejects(client.complete("取消测试", controller.signal), /取消/);
  assert.equal(submissions, 1);
});

test("豆包提交后 CDP 回执丢失时恢复原任务，不重复执行", async () => {
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
  let submissions = 0, connections = 0;
  const page = { window: {}, URL, AbortController, TextDecoder, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] }, fetch: async () => {
    submissions++;
    return new Response('event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"456"}}\n\nevent: CHUNK_DELTA\ndata: {"text":"提交回执丢失后仍收到回复"}\n\n');
  } };
  client.connect = async () => { connections++; };
  client.evaluate = async (expression: string) => {
    const result = runInNewContext(expression, page);
    if (expression.includes("new AbortController()")) throw new Error("豆包 CDP 已断开");
    return result;
  };
  assert.equal((await client.complete("提交一次")).text, "提交回执丢失后仍收到回复");
  assert.equal(submissions, 1);
  assert.equal(connections, 2);
});

test("豆包风控和未知网络错误不重发任务，保留具体平台原因", async () => {
  for (const failure of [
    { error_code: 718013001, error_msg: "需要验证", extra: { decision: { type: "verify", subtype: "slide" } } },
    { error_code: 12345, error_msg: "平台临时拒绝" },
    undefined,
  ]) {
    const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 4_000 }) as any;
    let submissions = 0;
    const page = { window: {}, URL, AbortController, TextDecoder, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" }, performance: { getEntriesByType: () => [] }, fetch: async () => {
      submissions++;
      if (!failure) throw new Error("fetch failed");
      return new Response(`event: STREAM_ERROR\ndata: ${JSON.stringify(failure)}\n\n`);
    } };
    client.connect = async () => {};
    client.evaluate = async (expression: string) => runInNewContext(expression, page);
    await assert.rejects(client.complete("不要重复执行"), (error: any) => /DOUBAO_(PLATFORM_ERROR|STREAM_FAILED)/.test(error.code) && /豆包平台流式响应/.test(error.stage));
    assert.equal(submissions, 1);
  }
});

test("豆包完整回复解析 SSE 图片并保留增量正文中的重复词", async () => {
  const original = globalThis.WebSocket;
  const block = { block_type: 2074, is_finish: true, content: { creation_block: { creations: [{ image: { status: 2, image_ori: { url: imageUrl } } }] } } };
  let stream = `event: STREAM_CHUNK\ndata: ${JSON.stringify({ patch_op: [{ patch_value: { content_block: [block], tts_content: "生成宇航员橘猫图片已为你生成。" } }] })}\n\nevent: SSE_REPLY_END\ndata: {}\n\n`;
  const requests: URL[] = [];
  const bodies: any[] = [];
  let draft = "", messages = 2;
  const page: any = {
    location: { pathname: "/chat/123", href: "chrome://doubao-chat/chat/123" },
    document: {
      querySelector: (selector: string) => selector.includes("create_office_task_button") ? null : selector.includes("create_conversation_button")
        ? { getAttribute() { return null; }, click() { page.location.pathname = "/chat"; messages = 0; } }
        : { get innerText() { return draft; } },
      querySelectorAll: () => Array.from({ length: messages }),
    },
    window: {}, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" },
    performance: { getEntriesByType: () => [
      { name: "https://www.doubao.com/settings?pc_version=2.32.6&device_id=current-device&tea_uuid=current-device&web_id=current-web&web_tab_id=current-tab" },
      { name: "https://www.doubao.com/chat/completion?pc_version=2.30.4&device_id=old-device" },
      { name: "https://evil.example/chat/completion?device_id=untrusted" },
    ] },
    URL, AbortController, TextDecoder,
    fetch: async (address: string, options: { body: string }) => { requests.push(new URL(address)); bodies.push(JSON.parse(options.body)); return new Response(stream); },
  };
  class TestWebSocket {
    readyState = 1;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(raw: string) {
      const request = JSON.parse(raw);
      let result: any;
      try { result = { result: { value: runInNewContext(request.params.expression, page) } }; }
      catch (error) { result = { exceptionDetails: { text: String(error) } }; }
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) }));
    }
    close() {}
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  let downloads = 0;
  const client = new DoubaoCdpClient({ mode: "chat", fetchImpl: async (input) => {
    if (String(input).endsWith("/json")) return new Response(JSON.stringify([{ type: "page", url: "doubao://doubao-chat/chat/test", webSocketDebuggerUrl: "ws://test" }]));
    assert.equal(String(input), imageUrl); downloads++;
    return new Response(png, { headers: { "content-type": "image/png" } });
  } });
  try {
    await client.connect();
    assert.equal(typeof (client as any).complete, "function");
    const result = await (client as any).complete("生成宇航员橘猫图片");
    assert.equal(result.text, "已为你生成。");
    assert.equal(result.images.length, 1);
    assert.deepEqual(Buffer.from(result.images[0].data), png);
    assert.equal(result.images[0].contentType, "image/png");
    assert.equal(downloads, 1);
    assert.equal(requests[0].origin, "https://www.doubao.com");
    assert.equal(requests[0].searchParams.get("pc_version"), "2.32.6");
    assert.equal(requests[0].searchParams.get("doubao_pc_version"), "2.32.6");
    assert.equal(requests[0].searchParams.get("device_id"), "current-device");
    assert.equal(requests[0].searchParams.get("web_id"), "current-web");
    page.navigator.userAgent = "Chrome/148.0.1.2 SamanthaDoubao/2.33.0";
    const chunks = ["天空是蓝色。海水也是", "蓝色", "，这是光散射的结果。"];
    for (const event of ["CHUNK_DELTA", "STREAM_CHUNK"]) {
      stream = chunks.map(text => `event: ${event}\ndata: ${JSON.stringify(event === "CHUNK_DELTA" ? { text } : { patch_op: [{ patch_value: { tts_content: text } }] })}\n\n`).join("");
      stream += `event: FULL_MSG_NOTIFY\ndata: ${JSON.stringify({ content_block: [block, { content: { text_block: { text: chunks.join("") } } }] })}\n\n`;
      const reply = await client.complete("请继续");
      assert.equal(reply.text, chunks.join(""), event);
      assert.equal(reply.images?.length, 1);
      assert.equal(requests.at(-1)?.searchParams.get("pc_version"), "2.33.0");
      assert.equal(requests.at(-1)?.searchParams.get("chromium_version"), "148.0.1.2");
    }
    assert.equal(typeof (client as any).createSession, "function");
    draft = "用户尚未发送的内容";
    const draftUrl = page.location.pathname, draftRequests = bodies.length;
    await assert.rejects((client as any).createSession(), (error: any) => error.code === "DOUBAO_DRAFT_PENDING" && /草稿.*尚未新建或发送/.test(error.message));
    assert.equal(draft, "用户尚未发送的内容");
    assert.equal(page.location.pathname, draftUrl);
    assert.equal(bodies.length, draftRequests);
    draft = "";
    const count = bodies.length;
    await (client as any).createSession();
    assert.equal(page.location.pathname, "/chat");
    assert.equal(bodies.length, count, "新建入口不发送占位消息");
    stream = 'event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"456"}}\n\nevent: CHUNK_DELTA\ndata: {"text":"新会话已回复"}\n\n';
    const fresh = await client.complete("新会话首条消息", undefined, undefined, "");
    assert.equal(fresh.sessionId, "456");
    assert.equal(bodies.at(-1).client_meta.conversation_id, "");
    assert.match(bodies.at(-1).client_meta.local_conversation_id, /^local_/);
    assert.equal(bodies.at(-1).option.need_create_conversation, true);
    assert.equal(bodies.at(-1).option.conversation_init_option.need_ack_conversation, true);
    await client.complete("继续回复", undefined, undefined, fresh.sessionId);
    assert.equal(bodies.at(-1).client_meta.conversation_id, "456");
    assert.equal(bodies.at(-1).option.need_create_conversation, false);
  } finally { await client.close(); globalThis.WebSocket = original; }
});

test("豆包新建和续聊先只读预检再处理草稿与复检，空白任务句柄不重复清理", async () => {
  const calls: string[] = [];
  const client: any = { recoverDraft: async () => { calls.push("清理"); }, createSession: async () => { calls.push("新建"); },
    complete: async () => { calls.push("发送"); return { text: "回复", sessionId: "123" }; } };
  const plugin = new DoubaoPlugin(client) as any;
  plugin.client = client;
  plugin.prepareLayout = async (_operation: unknown, _signal: unknown, allowDraft: boolean) => { calls.push(allowDraft ? "预检" : "布局"); };
  await plugin.createLayoutSession();
  assert.deepEqual(calls.splice(0), ["预检", "清理", "布局", "新建"]);
  await plugin.completeWithSandboxRecovery(client, "续聊");
  assert.deepEqual(calls.splice(0), ["预检", "清理", "布局", "发送"]);
  await plugin.completeWithSandboxRecovery(client, "已绑定空白任务", undefined, undefined, "", "blank-token");
  assert.deepEqual(calls, ["布局", "发送"]);
});

test("豆包只读预检拒绝布局时不备份清空草稿", async () => {
  let clears = 0;
  const client: any = { recoverDraft: async () => { clears++; }, createSession: async () => {}, complete: async () => {} };
  const plugin = new DoubaoPlugin(client) as any; plugin.client = client;
  plugin.prepareLayout = async () => { throw new Error("布局未通过"); };
  await assert.rejects(plugin.createLayoutSession(), /布局未通过/);
  await assert.rejects(plugin.completeWithSandboxRecovery(client, "新问题"), /布局未通过/);
  assert.equal(clears, 0);
});

test("豆包聊天布局失配时先恢复预览再语义采集并校验当前控件", async () => {
  const identity = { pluginId: "doubao", desktopVersion: "2.40.20", platform: "win32", channel: "stable", language: "zh-CN" } as const;
  const stale = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity, revision: 1, min_plugin_version: "1.0.0", controls: { input: { attributes: { "data-testid": "old-input" } } } } as const;
  const calls: string[] = [];
  let applied: any;
  const client: any = {
    desktopIdentity: async () => identity,
    probeLayout: async (profile: any, operation: string) => {
      calls.push(profile.controls.input.attributes["data-testid"]);
      return { ok: profile.controls.input.attributes["data-testid"] === "current-input" && operation === "chat", reason: "test", controls: {} };
    },
    restoreArtifactPreview: async () => { calls.push("恢复预览"); return true; },
    captureLayout: async (_signal: unknown, operation: string) => { calls.push(`语义采集:${operation}`); return { input: { attributes: { "data-testid": "current-input" } } }; },
    setLayoutProfile: (profile: unknown) => { applied = profile; },
  };
  const plugin: any = new DoubaoPlugin(client);
  plugin.client = client;
  plugin.layouts = { enabled: async () => true, resolve: async () => ({ status: "ready", candidates: [{ profile: stale, sha256: "old-hash" }], newVersion: false }), report: async () => { throw new Error("不应报告布局失败"); } };
  const selected = await plugin.prepareLayout("chat");
  assert.deepEqual(calls, ["old-input", "恢复预览", "old-input", "语义采集:chat", "current-input"]);
  assert.equal(applied.controls.input.attributes["data-testid"], "current-input");
  assert.equal(selected.identity, identity);
  assert.equal(selected.recorded, false, "临时语义布局不得登记成持久化候选");
  assert.match(selected.hash, /^[a-f0-9]{64}$/);
});

test("豆包内置候选和语义采集都失败时由豆包自身布局 Skill 生成、探测并保存候选", async () => {
  const identity = { pluginId: "doubao", desktopVersion: "2.40.20", platform: "win32", channel: "stable", language: "zh-CN" } as const;
  const controls = {
    input: { attributes: { "data-testid": "chat_input_input" } },
    "new-session": { attributes: { "data-testid": "create_conversation_button" }, ancestor: { attributes: { "data-testid": "chat-route-layout" } } },
  };
  const calls: string[] = [];
  let saved: any, applied: any, userTasks = 0;
  const client: any = {
    desktopIdentity: async () => identity,
    probeLayout: async (profile: any, operation: string) => {
      calls.push(`probe:${operation}`);
      return { ok: profile.controls.input?.attributes["data-testid"] === controls.input.attributes["data-testid"] && (operation !== "new-session" || profile.controls["new-session"]?.attributes["data-testid"] === controls["new-session"].attributes["data-testid"]), reason: "只读布局探测", controls: {} };
    },
    restoreArtifactPreview: async () => false,
    captureLayout: async () => undefined,
    captureLayoutEvidence: async () => maintenanceEvidence,
    completeChat: async (prompt: string, _signal: unknown, conversationId?: string) => {
      calls.push(`agent:${conversationId ?? "new"}`);
      assert.match(prompt, /豆包桌面布局维护/);
      assert.match(prompt, /脱敏窗口结构/);
      const candidate = JSON.stringify({ decision: "ready", controls });
      return { text: `回显提示词：${prompt}\n${candidate}${candidate}`, sessionId: "maintenance-1" };
    },
    complete: async (task: string) => { calls.push("业务任务"); userTasks++; assert.equal(task, "生成图片"); assert.equal(applied, saved); return { text: "图片已生成", sessionId: "user-1" }; },
    setLayoutProfile: (profile: unknown) => { applied = profile; },
  };
  const plugin: any = new DoubaoPlugin(client);
  plugin.client = client;
  plugin.layouts = {
    enabled: async () => true,
    resolve: async () => ({ status: "disabled", candidates: [], errorCode: "LAYOUT_SYNC_DISABLED" }),
    saveLocal: async (profile: any) => { saved = profile; return { profile, sha256: "a".repeat(64) }; },
    report: async () => { throw new Error("成功自恢复不得报告为布局失效"); },
  };

  const response = await plugin.completeWithSandboxRecovery(client, "生成图片");

  assert.deepEqual(calls, ["agent:", "probe:chat", "probe:new-session", "probe:attachment", "业务任务"]);
  assert.equal(saved, applied);
  assert.equal(userTasks, 1, "布局通过并保存后，业务任务只提交一次");
  assert.equal(response.text, "图片已生成");
});

test("豆包布局 Skill 的截断输出只修复一次，仍无效时不保存候选", async () => {
  const identity = { pluginId: "doubao", desktopVersion: "2.40.20", platform: "win32", channel: "stable", language: "zh-CN" } as const;
  let agentCalls = 0, saves = 0;
  const client: any = {
    desktopIdentity: async () => identity,
    probeLayout: async () => ({ ok: false, reason: "未通过", controls: {} }),
    restoreArtifactPreview: async () => false,
    captureLayout: async () => undefined,
    captureLayoutEvidence: async () => ({ path: "/chat/123", inputs: [], actions: [] }),
    completeChat: async (_prompt: string, _signal: unknown, conversationId?: string) => {
      agentCalls++;
      assert.equal(conversationId, agentCalls === 1 ? "" : "maintenance-1");
      return { text: '{"decision":"ready","controls":{"input":', sessionId: "maintenance-1" };
    },
    setLayoutProfile: () => {},
  };
  const plugin: any = new DoubaoPlugin(client);
  plugin.client = client;
  plugin.layouts = {
    enabled: async () => true,
    resolve: async () => ({ status: "disabled", candidates: [], errorCode: "LAYOUT_SYNC_DISABLED" }),
    saveLocal: async () => { saves++; throw new Error("截断候选不能保存"); },
    report: async () => {},
  };

  await assert.rejects(plugin.prepareLayout("chat"), /布局暂不可用/);
  assert.equal(agentCalls, 2);
  assert.equal(saves, 0);
});

test("豆包独立布局维护聊天不改动普通桌面任务模式或默认会话", async () => {
  const client: any = new DoubaoCdpClient({ mode: "local-computer", conversationId: "user-conversation" });
  let seen: any;
  client.runComplete = async (_text: string, _signal: unknown, _attachments: unknown, conversationId: string) => {
    seen = { mode: client.options.mode, conversationId };
    client.conversationId = "maintenance-1";
    return { text: "候选", sessionId: "maintenance-1" };
  };

  const result = await client.completeChat("只推导布局", undefined, "maintenance-1");

  assert.deepEqual(seen, { mode: "chat", conversationId: "maintenance-1" });
  assert.equal(result.sessionId, "maintenance-1");
  assert.equal(client.options.mode, "local-computer");
  assert.equal(client.conversationId, "user-conversation");
});

test("豆包维护候选必须匹配证据中的编辑器与新建入口", () => {
  const identity = { pluginId: "doubao", desktopVersion: "2.40.20", platform: "win32", channel: "stable", language: "zh-CN" } as const;
  const input = { attributes: { "data-testid": "chat_input_input" } };
  const newSession = { attributes: { "data-testid": "create_office_task_button" } };
  const evidence = { page: "/chat/:conversation", inputs: [{ tag: "div", ...input, editable: true, inert: false, ancestors: [] }],
    actions: [{ tag: "button", ...newSession, inert: false, ancestors: [] }, { tag: "button", attributes: { "aria-label": "打开设置" }, inert: false, ancestors: [] }] };
  const parse = (controls: unknown, source = evidence) => parseLayoutMaintenanceReply(JSON.stringify({ decision: "ready", controls }), identity, 1, "1.0.62", source);
  assert.ok(parse({ input, "new-session": newSession }));
  assert.equal(parse({ input: { attributes: { "data-testid": "empty-state" } }, "new-session": newSession }), undefined, "证据外空状态不能当编辑器");
  assert.equal(parse({ input, "new-session": { attributes: { "aria-label": "打开设置" } } }), undefined, "设置入口不能当新建入口");
  assert.equal(parse({ input, "new-session": { ...newSession, ancestor: { attributes: { "data-testid": "guessed-parent" } } } }), undefined, "不得猜测祖先");
  assert.equal(parse({ input, "new-session": newSession }, { ...evidence, inputs: [{ ...evidence.inputs[0], editable: false }] }), undefined, "非编辑节点不可用");
});

test("豆包布局候选解析容忍回显和完全重复，但拒绝截断、冲突及越权属性", () => {
  const identity = { pluginId: "doubao", desktopVersion: "2.40.20", platform: "win32", channel: "stable", language: "zh-CN" } as const;
  const controls = { input: { attributes: { "data-testid": "chat_input_input" } }, "new-session": { attributes: { role: "button" } } };
  const candidate = JSON.stringify({ decision: "ready", controls });
  const profile = parseLayoutMaintenanceReply(`回显 Skill 文本\n${candidate}${candidate}`, identity, 2, "1.0.62-test.20261222.2", maintenanceEvidence);
  assert.deepEqual(profile?.controls, controls);
  assert.equal(profile?.revision, 2);
  assert.equal(parseLayoutMaintenanceReply(`${candidate.slice(0, -1)}${candidate.slice(0, -1)}`, identity, 2, "1.0.62-test.20261222.2", maintenanceEvidence), undefined);
  assert.equal(parseLayoutMaintenanceReply(`${candidate}${JSON.stringify({ decision: "ready", controls: { ...controls, input: { attributes: { "data-testid": "other" } } } })}`, identity, 2, "1.0.62-test.20261222.2", maintenanceEvidence), undefined);
  assert.equal(parseLayoutMaintenanceReply(JSON.stringify({ decision: "ready", controls: { ...controls, input: { attributes: { onclick: "submit" } } } }), identity, 2, "1.0.62-test.20261222.2", maintenanceEvidence), undefined);
  assert.equal(layoutMaintenanceUnresolved(JSON.stringify({ decision: "unresolved", reason: "结构有歧义" })), true);
});

for (const issue of ["歧义", "探测失败", "版本变化", "取消", "网络结果未知", "保存失败"] as const) {
  test(`豆包自主布局维护失败保留原布局且不发送业务任务：${issue}`, async () => {
    const identity = { pluginId: "doubao", desktopVersion: "2.40.20", platform: "win32", channel: "stable", language: "zh-CN" } as const;
    const controls = { input: { attributes: { "data-testid": "chat_input_input" } }, "new-session": { attributes: { "data-testid": "create_conversation_button" } } };
    let saves = 0, chatCalls = 0, userCalls = 0, identityReads = 0;
    const controller = new AbortController();
    const client: any = {
      desktopIdentity: async () => ++identityReads > 1 && issue === "版本变化" ? { ...identity, desktopVersion: "2.41.0" } : identity,
      probeLayout: async () => ({ ok: issue !== "探测失败", reason: "test", controls: {} }),
      restoreArtifactPreview: async () => false,
      captureLayout: async () => undefined,
      captureLayoutEvidence: async () => maintenanceEvidence,
      completeChat: async () => {
        chatCalls++;
        if (issue === "取消") controller.abort(new Error("测试取消"));
        if (issue === "网络结果未知") throw new Error("原维护请求结果未知，未重发");
        return { text: JSON.stringify(issue === "歧义" ? { decision: "unresolved", reason: "控件不唯一" } : { decision: "ready", controls }), sessionId: "123" };
      },
      complete: async () => { userCalls++; return { text: "不应发送", sessionId: "456" }; },
      setLayoutProfile: () => {},
    };
    const plugin: any = new DoubaoPlugin(client);
    plugin.client = client;
    plugin.layouts = { enabled: async () => true, resolve: async () => ({ status: "ready", candidates: [] }), saveLocal: async () => { saves++; throw Error("不能保存"); }, report: async () => {} };

    await assert.rejects(plugin.completeWithSandboxRecovery(client, "业务任务不应发送", controller.signal), /布局暂不可用|测试取消|结果未知|不能保存/);
    assert.equal(chatCalls, 1);
    assert.equal(saves, issue === "保存失败" ? 1 : 0);
    assert.equal(userCalls, 0);
  });
}

function draftPage(dataDir: string, issue = "") {
  let text = "残留引用和未发送内容", clicks = 0, clears = 0, submissions = 0;
  const original = { type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: "引用-id", label: "引用" } }, { type: "text", text }] }] };
  let doc: any = original;
  const bodies: any[] = [];
  const editor = { getJSON: () => doc, getHTML: () => "<p>完整引用</p>", get isEmpty() { return !text; },
    commands: { clearContent: () => {
      const saved = JSON.parse(readFileSync(join(dataDir, "draft-recovery.jsonl"), "utf8").trim().split("\n").at(-1)!);
      assert.deepEqual(saved.doc, original, "清理前必须完整备份引用节点");
      assert.equal(saved.html, "<p>完整引用</p>");
      clears++;
      if (issue === "清理失败") return false;
      text = ""; doc = { type: "doc", content: [{ type: "paragraph" }] }; return true;
    } },
  };
  const editable = { editor };
  const input = { get innerText() { return text; }, querySelector: () => editable, querySelectorAll: () => [editable] };
  const page: any = { location: { pathname: "/chat/123", href: "chrome://doubao-chat/chat/123" }, window: {},
    URL, AbortController, TextDecoder, navigator: { userAgent: "SamanthaDoubao/2.39.20" }, performance: { getEntriesByType: () => [] },
    document: { querySelector: (selector: string) => selector.includes("create_office_task_button") ? null : selector.includes("create_conversation_button")
      ? { getAttribute: () => null, click: () => { clicks++; page.location.pathname = "/chat"; page.location.href = "chrome://doubao-chat/chat"; } }
      : selector.includes("停止生成") || selector.includes("stop_button") ? issue === "生成中" ? {} : null : input,
      querySelectorAll: (selector: string) => selector.includes("chat_input_input") ? issue === "重复控件" ? [input, input] : [input] : [] },
    fetch: async (_url: string, options: { body: string }) => { bodies.push(JSON.parse(options.body)); submissions++; return new Response('event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"456"}}\n\nevent: CHUNK_DELTA\ndata: {"text":"本轮回复"}\n\n'); },
  };
  page.window['@flow-web/desktop:stable'] = issue === "缺少原生模块" ? undefined : [];
  if (issue === "错误页面") page.location.pathname = "/settings";
  const client = new DoubaoCdpClient({ mode: "chat", dataDir, timeoutMs: 5000 } as any) as any;
  client.connect = async () => {};
  client.evaluate = async (expression: string) => {
    const result = runInNewContext(expression, page);
    if (issue === "并发输入" && result && typeof result === "object" && "doc" in result) text = "稍后新输入";
    return result;
  };
  return { client, original, bodies, state: () => ({ text, clicks, clears, submissions }) };
}

test("豆包完整备份富文本草稿后清空并继续新建发送，草稿不混入新消息", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-draft-"));
  const f = draftPage(root);
  try {
    await f.client.createSession();
    assert.deepEqual(f.state(), { text: "", clicks: 1, clears: 1, submissions: 0 });
    const result = await f.client.complete("本轮新问题", undefined, undefined, "");
    assert.equal(result.text, "本轮回复"); assert.equal(f.state().submissions, 1);
    assert.equal(f.bodies[0].messages[0].content_block[0].content.text_block.text, "本轮新问题");
    const saved = JSON.parse((await readFile(join(root, "draft-recovery.jsonl"), "utf8")).trim());
    assert.equal(saved.url, "chrome://doubao-chat/chat/123"); assert.deepEqual(saved.doc, f.original);
  } finally { await f.client.close(); await rm(root, { recursive: true, force: true }); }
});

test("豆包续聊也先备份并清除残留输入，只发送本轮正文", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-draft-continue-"));
  const f = draftPage(root);
  try {
    const plugin = new DoubaoPlugin(f.client);
    const result = await (plugin as any).completeWithSandboxRecovery(f.client, "本轮续聊", undefined, undefined, "123");
    assert.equal(result.text, "本轮回复"); assert.deepEqual(f.state(), { text: "", clicks: 0, clears: 1, submissions: 1 });
    assert.equal(f.bodies[0].client_meta.conversation_id, "123");
  } finally { await f.client.close(); await rm(root, { recursive: true, force: true }); }
});

for (const issue of ["备份失败", "并发输入", "生成中", "清理失败"]) test(`豆包草稿${issue}时保留输入，不新建或发送且返回明确未开始码`, async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-draft-fail-"));
  const dir = issue === "备份失败" ? join(root, "blocked") : root;
  if (issue === "备份失败") await writeFile(dir, "不可作为目录");
  const f = draftPage(dir, issue);
  try {
    await assert.rejects(f.client.createSession(), (error: any) => error.code === "DOUBAO_DRAFT_PENDING");
    assert.equal(f.state().clicks, 0); assert.equal(f.state().submissions, 0);
    assert.ok(f.state().text); assert.equal(f.state().clears, issue === "清理失败" ? 1 : 0);
  } finally { await f.client.close(); await rm(root, { recursive: true, force: true }); }
});

for (const issue of ["重复控件", "错误页面", "缺少原生模块"]) test(`豆包草稿清理遇到${issue}时保持原输入`, async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-draft-layout-")), f = draftPage(root, issue);
  try {
    await assert.rejects(f.client.recoverDraft(), (error: any) => error.code === "DOUBAO_DRAFT_PENDING");
    assert.equal(f.state().clears, 0); assert.ok(f.state().text);
    assert.equal(f.state().clicks, 0); assert.equal(f.state().submissions, 0);
  } finally { await f.client.close(); await rm(root, { recursive: true, force: true }); }
});

test("豆包草稿备份完成时取消请求，不继续清空或发送", async t => {
  const root = await mkdtemp(join(tmpdir(), "doubao-draft-abort-")), f = draftPage(root), controller = new AbortController();
  const append = fsPromises.appendFile;
  t.mock.method(fsPromises, "appendFile", async (...args: Parameters<typeof append>) => {
    await append(...args); controller.abort(new Error("请求已撤销"));
  });
  try {
    const plugin = new DoubaoPlugin(f.client);
    await assert.rejects((plugin as any).completeWithSandboxRecovery(f.client, "新问题", controller.signal), /请求已(?:撤销|取消)/);
    assert.equal(f.state().clears, 0); assert.ok(f.state().text);
    assert.equal(f.state().clicks, 0); assert.equal(f.state().submissions, 0);
    assert.deepEqual(JSON.parse((await readFile(join(root, "draft-recovery.jsonl"), "utf8")).trim()).doc, f.original);
  } finally { await f.client.close(); await rm(root, { recursive: true, force: true }); }
});

test("豆包新会话等待最多 30 秒且仍受 timeoutMs 限制", async () => {
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const clients: DoubaoCdpClient[] = [];
  let now = 0;
  Date.now = () => now;
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => originalSetTimeout(() => {
    if (delay === 100) now += 11_000;
    callback(...args);
  }, 0)) as typeof globalThis.setTimeout;
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 120_000 });
  clients.push(client);
  let snapshots = 0;
  (client as any).connect = async () => {};
  (client as any).recoverDraft = async () => {};
  (client as any).evaluate = async (expression: string) => expression.includes("create_conversation_button")
    ? true
    : (++snapshots < 3 ? { blank: false, input: "", messages: 1 } : { blank: true, input: "", messages: 0 });

  const shortClient = new DoubaoCdpClient({ mode: "chat", timeoutMs: 5_000 });
  clients.push(shortClient);
  let shortSnapshots = 0;
  (shortClient as any).connect = async () => {};
  (shortClient as any).recoverDraft = async () => {};
  (shortClient as any).evaluate = async (expression: string) => expression.includes("create_conversation_button")
    ? true
    : (++shortSnapshots, { blank: false, input: "", messages: 1 });

  try {
    await client.createSession();
    assert.equal(snapshots, 3);
    await assert.rejects(shortClient.createSession(), /豆包新会话状态校验失败/);
    assert.equal(shortSnapshots, 2);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
    await Promise.all(clients.map(value => value.close()));
  }
});

test("豆包图片下载兼容 byteimg 主域和任意子域，不限定分片或业务前缀", async () => {
  for (const url of ["https://p26-flow-sign.byteimg.com/image.png", "https://p3-flow-imagex-sign.byteimg.com/image.png", "https://p1-flow-image-cdn.byteimg.com/image.png", "https://imgx.cdn.byteimg.com/image.png", "https://byteimg.com/image.png"]) {
    const image = await doubao.downloadDoubaoImage(url, async (input, init) => {
      assert.equal(String(input), url);
      assert.equal(init?.redirect, "error");
      return new Response(png, { headers: { "content-type": "image/png" } });
    });
    assert.equal(image.contentType, "image/png");
    assert.deepEqual(image.data, png);
  }
});

test("豆包图片下载拒绝内部地址、伪图片和超大流", async () => {
  assert.equal(typeof (doubao as any).downloadDoubaoImage, "function");
  const download = (doubao as any).downloadDoubaoImage;
  for (const url of ["http://127.0.0.1/private", "https://example.com/image.png", "https://p26-flow-sign.byteimg.com.evil.test/image.png", "https://user:pass@p3-flow-imagex-sign.byteimg.com/image.png"]) {
    await assert.rejects(download(url, async () => { assert.fail("非法地址不得发起请求"); }), /图片地址/);
  }
  await assert.rejects(download(imageUrl, async () => new Response("<html>", { headers: { "content-type": "image/png" } })), /图片内容/);
  await assert.rejects(download(imageUrl, async () => new Response(png, { headers: { "content-type": "text/html" } })), /图片类型/);
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(33 * 1024 * 1024)); controller.close(); } });
  await assert.rejects(download(imageUrl, async () => new Response(stream, { headers: { "content-type": "image/png" } })), /图片过大/);
});

test("豆包插件保留完整图片结果并兼容旧的纯文本客户端", async () => {
  const image = { data: png, contentType: "image/png", filename: "test.png" };
  const client = { async connect() {}, async close() {}, connected: () => true, direct: async () => "旧文本", complete: async () => ({ text: "图片已生成", images: [image] }) } as any;
  const plugin = new DoubaoPlugin(client);
  try { await plugin.activate({ config: {} }); assert.deepEqual(await plugin.handle({ task: "画猫" }), { text: "图片已生成", images: [image] }); }
  finally { await plugin.deactivate(); }
  const legacy = new DoubaoPlugin({ ...client, complete: undefined });
  try { await legacy.activate({ config: {} }); assert.deepEqual(await legacy.handle({ task: "你好" }), { text: "旧文本" }); }
  finally { await legacy.deactivate(); }
});

test("未配置豆包参数时保留默认 CDP 端口", async () => {
  let url = "";
  const client = new DoubaoCdpClient({ mode: "chat", port: undefined, conversationId: undefined, botId: undefined, timeoutMs: undefined, fetchImpl: async (input) => { url = String(input); return new Response("[]"); } });
  await assert.rejects(client.connect(), /未找到豆包/);
  assert.match(url, /:\d+\/json$/);
});

test("请求可显式携带飞书伙伴标识", () => {
  const body = JSON.parse(requestBody("查询我的飞书文档", "conversation", "bot", ["feishu"]));
  assert.equal(body.option.aggregate_params.mention_plugin_list, '["feishu"]');
});

test("豆包新版 FULL_MSG_NOTIFY 事件可提取回复文本", () => {
  const message = { data: { message: { content: { content_block: [{ content: { text_block: { text: "测试回复" } } }] } } } };
  const extract = new Function(`return (${responseTextScript})`)() as (value: unknown) => string[];
  assert.deepEqual(extract(message), ["测试回复"]);
  assert.deepEqual(extract(null), []);
});

test("豆包合并流式回复时不重复包含用户问题或完整回复", () => {
  assert.equal((doubao as any).mergeDoubaoReply("只回答：你很好", "你很好"), "只回答：你很好");
  assert.equal((doubao as any).mergeDoubaoReply("你很好", "你很好"), "你很好");
  assert.equal((doubao as any).mergeDoubaoReply("你好", "你好，世界"), "你好，世界");
});

test("豆包回复清理掉流式结果前置的用户问题", () => {
  assert.equal((doubao as any).cleanDoubaoReply("只回答：你很好你很好", "只回答：你很好"), "你很好");
  assert.equal((doubao as any).cleanDoubaoReply("ONLY_REPLY:DEDUP_TOKEN_20261016DEDUP_TOKEN_20261016", "ONLY_REPLY:DEDUP_TOKEN_20261016"), "DEDUP_TOKEN_20261016");
  assert.equal((doubao as any).cleanDoubaoReply("你很好", "只回答：你很好"), "你很好");
});

test("豆包流式错误返回平台错误码和公开错误消息", () => {
  const message = doubaoStreamErrorMessage(JSON.stringify({ error_code: 710022004, error_msg: "rate limited", detail: "private-token" }));
  assert.equal(message, "豆包平台返回错误（错误码 710022004）：rate limited");
  assert.doesNotMatch(message, /private-token/);
});

test("豆包错误兼容旧版 code 字段", () => {
  assert.equal(doubaoStreamErrorMessage(JSON.stringify({ code: "E_LIMIT" })), "豆包平台返回流式错误（错误码 E_LIMIT）");
});

test("豆包风控滑块验证优先于 rate limited 文案，且不泄露验证令牌", () => {
  const decision = { type: "verify", subtype: "slide", detail: "private-challenge", log_id: "private-log" };
  for (const value of [decision, JSON.stringify(decision)]) {
    const message = doubaoStreamErrorMessage(JSON.stringify({ error_code: 710022004, error_msg: "rate limited", extra: { decision: value } }));
    assert.match(message, /710022004.*滑块验证.*豆包桌面端/);
    assert.doesNotMatch(message, /限流|rate limited|private-/);
  }
  assert.doesNotThrow(() => doubaoStreamErrorMessage('{"extra":{"decision":"无效 JSON"}}'));
});

test("豆包新建会话协议区分空会话和已有会话", () => {
  const fresh = JSON.parse(requestBody("你好", "", "bot"));
  assert.equal(fresh.option.need_create_conversation, true);
  assert.equal(fresh.option.conversation_init_option.need_ack_conversation, true);
  assert.match(fresh.client_meta.local_conversation_id, /^local_/);
  assert.notEqual(fresh.client_meta.local_conversation_id, JSON.parse(requestBody("你好", "", "bot")).client_meta.local_conversation_id);
  const existing = JSON.parse(requestBody("继续", "123", "bot"));
  assert.equal(existing.option.need_create_conversation, false);
  assert.equal(existing.client_meta.local_conversation_id, undefined);
  const localComputer = JSON.parse(requestBody("执行", "123", "bot", [], [], "local-computer"));
  assert.equal(localComputer.option.agent_mode, 1);
  assert.equal(localComputer.option.aggregate_params.agent_mode, "1");
  assert.equal(localComputer.ext.agent_mode, "1");
});

test("停止豆包客户端时向页面发送请求取消指令", async () => {
  const original = globalThis.WebSocket;
  const messages: string[] = [];
  class TestWebSocket {
    readyState = 1;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(_url: string) { queueMicrotask(() => this.onopen?.()); }
    send(raw: string) {
      messages.push(raw);
      const request = JSON.parse(raw) as { id: number; method: string };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value: "ok" } } }) }));
    }
    close() {}
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  try {
    const client = new DoubaoCdpClient({ mode: "chat", fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "https://www.doubao.com/chat/test", webSocketDebuggerUrl: "ws://test" }])) });
    await client.connect();
    const pending = client.direct("停止测试").catch((error: unknown) => String(error));
    await new Promise((resolve) => setImmediate(resolve));
    await client.cancel();
    assert.match(messages.map((message) => JSON.parse(message).params?.expression ?? "").join("\n"), /new AbortController\(\).*signal: controller\.signal/s);
    assert.match(messages.at(-1) ?? "", /__mab_doubao_controller\?\.abort\(\)/);
    assert.match(await pending, /请求已取消/);
    client.close();
  } finally { globalThis.WebSocket = original; }
});

test("豆包并发连接复用同一次页面发现和 WebSocket，活动命令保持可用", async () => {
  const original = globalThis.WebSocket;
  const sockets: TestWebSocket[] = [], secondDiscovery = deferred<void>();
  let discoveries = 0, finishActive!: () => void;
  class TestWebSocket {
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(_url: string) { sockets.push(this); if (sockets.length === 1) queueMicrotask(() => this.open()); }
    open() { this.readyState = 1; this.onopen?.(); }
    send(raw: string) {
      const request = JSON.parse(raw);
      const reply = () => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value: "活动页面回复" } } }) });
      if (request.params.expression === "活动命令") finishActive = reply;
      else queueMicrotask(reply);
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  const client = new DoubaoCdpClient({ mode: "chat", fetchImpl: async () => {
    if (++discoveries === 2) await secondDiscovery.promise;
    return new Response(JSON.stringify([{ type: "page", url: "doubao://doubao-chat/chat/test", webSocketDebuggerUrl: "ws://test" }]));
  } });
  try {
    const first = client.connect(), second = client.connect();
    await first;
    const active = (client as any).evaluate("活动命令");
    secondDiscovery.resolve(); await new Promise(setImmediate);
    const readyDuringReconnect = client.connected();
    const followup = (client as any).evaluate("后续命令").catch((error: Error) => error.message);
    sockets[1]?.open(); await second; finishActive();
    assert.equal(await active, "活动页面回复");
    assert.equal(await followup, "活动页面回复");
    assert.equal(readyDuringReconnect, true);
    assert.equal(discoveries, 1);
    assert.equal(sockets.length, 1);
  } finally { await client.close(); globalThis.WebSocket = original; }
});

test("豆包更新断开 CDP 后清理待响应命令，下次请求连接新页面", async () => {
  const original = globalThis.WebSocket;
  const sockets: TestWebSocket[] = [];
  const prompts: string[] = [];
  class TestWebSocket {
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(raw: string) {
      const request = JSON.parse(raw);
      const expression = request.params.expression;
      if (expression === "等待旧页面") return;
      if (expression.includes("new AbortController()")) prompts.push(expression);
      const value = expression === "window.__mab_doubao_result" ? JSON.stringify({ ok: true, reply: "连接已恢复" }) : "started";
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { result: { value } } }) }));
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  let discoveries = 0;
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 2000, fetchImpl: async () => new Response(JSON.stringify([
    { type: "page", url: "doubao://doubao-chat/chat/test", webSocketDebuggerUrl: `ws://page-${++discoveries}` },
  ])) });
  try {
    await client.connect();
    const pending = (client as any).evaluate("等待旧页面");
    const rejected = assert.rejects(pending, /豆包 CDP 已断开/);
    sockets[0].close();
    assert.equal(client.connected(), false);
    await rejected;
    assert.equal(await client.direct("更新后验证"), "连接已恢复");
    assert.equal(sockets[1].url, "ws://page-2");
    assert.equal(client.connected(), true);
    assert.equal(prompts.length, 1);
  } finally { await client.close(); globalThis.WebSocket = original; }
});

test("豆包插件在下一次任务前重新执行连接和启动流程", async () => {
  let connected = false, connections = 0;
  const client = {
    async connect() { connections++; connected = true; },
    async close() { connected = false; }, connected: () => connected,
    async direct() { assert.ok(connected, "发送前应恢复连接"); return "新版已连接"; },
  };
  const plugin = new DoubaoPlugin(client);
  try {
    await plugin.activate({ config: {} });
    connected = false;
    assert.equal((await plugin.health()).status, "degraded");
    assert.deepEqual(await plugin.handle({ task: "升级后测试" }), { text: "新版已连接" });
    assert.equal(connections, 2);
    assert.equal((await plugin.health()).status, "ready");
  } finally { await plugin.deactivate(); }
});

test("豆包只读健康检查失败后不终止页面任务，下一次真实请求重新连接", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const sockets: TestWebSocket[] = [];
  const commands: string[] = [];
  class TestWebSocket {
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(raw: string) {
      const { id, params } = JSON.parse(raw);
      commands.push(params.expression);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, result: { result: { value: false } } }) }));
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify([
    { type: "page", url: "doubao://doubao-chat/chat/123", webSocketDebuggerUrl: "ws://127.0.0.1/page" },
  ])));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DoubaoPlugin();
  try {
    await plugin.activate({ config: { autoStart: false }, desktopStartup: "connect-only" });
    const running = plugin as any;
    running.client.recoverDraft = undefined;
    let submissions = 0;
    running.client.complete = async () => {
      assert.equal(running.client.connected(), true);
      submissions++;
      return { text: "原请求回复", sessionId: "123" };
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      await running.recoveryWatch.check();
      assert.equal((await plugin.health()).status, "degraded");
      assert.equal(sockets.length, attempt);
      assert.equal(submissions, attempt - 1);
      assert.deepEqual(await plugin.handle({ task: "验证原请求" }), { text: "原请求回复", sessionId: "123" });
      assert.equal(sockets.length, attempt + 1);
      assert.equal(submissions, attempt);
    }
    assert.deepEqual(commands, Array(2).fill("document.readyState !== 'loading'"));
  } finally {
    await plugin.deactivate();
    Object.defineProperty(process, "platform", platform);
    globalThis.WebSocket = originalSocket;
  }
});

test("豆包启动沿用客户端默认目录且不创建副本", async (t) => {
  t.mock.method(desktopLaunch, "terminateWindowsDesktop", async () => []);
  const root = await mkdtemp(join(tmpdir(), "doubao-default-profile-"));
  const executable = join(root, "Doubao.exe");
  const dataDir = join(root, "plugin-data");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  let connections = 0;
  const launchArgs: string[][] = [];
  const connect = mock.method(DoubaoCdpClient.prototype, "connect", async () => {
    connections++;
    if (connections === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const restart = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => { launchArgs.push(args[1]); });
  const preparePort = mock.method(desktopLaunch, "prepareDesktopPort", async (path: string, port: number) => {
    assert.equal(path, executable);
    assert.equal(port, 9227);
    return 9230;
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DoubaoPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable }, dataDir });
    assert.equal(launchArgs.length, 1);
    assert.ok(!launchArgs[0].some(argument => argument.startsWith("--user-data-dir=")));
    assert.equal(preparePort.mock.callCount(), 1);
    assert.equal(restart.mock.calls[0].arguments[1][0], "--remote-debugging-port=9230");
  } finally {
    await plugin.deactivate();
    restart.mock.restore();
    preparePort.mock.restore();
    connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});

test("豆包 CDP 超时后由 daemon 分配并持久化新端口", async t => {
  t.mock.method(desktopLaunch, "terminateWindowsDesktop", async () => []);
  const root = await mkdtemp(join(tmpdir(), "doubao-managed-cdp-port-"));
  const executable = join(root, "Doubao.exe");
  const dataDir = join(root, "plugin-data");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  const ports: number[] = [];
  let recoveries = 0;
  const connect = mock.method(DoubaoCdpClient.prototype, "connect", async function (this: any) {
    ports.push(this.options.port);
    if (ports.length === 1) throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }) });
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  const context = { config: { executablePath: executable }, dataDir, runtime: { ports: { doubao: 9227 } }, desktop: {
    supportsAsyncLaunch: true,
    retain: async () => {},
    recover: async (request: any) => {
      recoveries++;
      assert.equal(request.preferredPort, 9227);
      assert.equal(request.forceNewPort, true);
      assert.equal(request.args(9234)[0], "--remote-debugging-port=9234");
      await request.beforeLaunch(9234);
      await request.connect();
    },
  } } as any;
  const first = new DoubaoPlugin();
  const second = new DoubaoPlugin();
  try {
    await first.activate(context);
    assert.equal(recoveries, 1);
    assert.deepEqual(ports, [9227, 9234]);
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, "desktop-cdp.json"), "utf8")), { preferredPort: 9227, port: 9234 });
    assert.equal(first.sessionHistory?.scope, "doubao:9227");
    await first.deactivate();
    await second.activate(context);
    assert.equal(ports.at(-1), 9234);
    assert.equal(recoveries, 1);
    assert.equal(second.sessionHistory?.scope, "doubao:9227");
  } finally {
    await first.deactivate();
    await second.deactivate();
    connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});

test("豆包非端口连接错误不结束人工进程", async () => {
  const root = await mkdtemp(join(tmpdir(), "doubao-connect-error-"));
  const executable = join(root, "Doubao.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  let terminated = false;
  let restarted = false;
  const connect = mock.method(DoubaoCdpClient.prototype, "connect", async () => { throw new Error("豆包页面协议错误"); });
  const terminate = mock.method(desktopLaunch, "terminateWindowsDesktop", async () => { terminated = true; return []; });
  const restart = mock.method(desktopLaunch, "launchManagedAndWait", async () => { restarted = true; });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DoubaoPlugin();
  try {
    await assert.rejects(plugin.activate({ config: { executablePath: executable } }), /豆包页面协议错误/);
    assert.equal(terminated, false);
    assert.equal(restarted, false);
  } finally {
    await plugin.deactivate();
    restart.mock.restore();
    terminate.mock.restore();
    connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});

test("豆包普通任务 CDP 端口拒绝连接时恢复桥接实例并继续原会话", async t => {
  const root = await mkdtemp(join(tmpdir(), "doubao-cleanup-error-"));
  const executable = join(root, "Doubao.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  let connected = true, connections = 0, restarted = false;
  t.mock.method(DoubaoCdpClient.prototype, "recoverDraft", async () => {});
  const connect = mock.method(DoubaoCdpClient.prototype, "connect", async () => { connections++; if (!connected) throw Object.assign(new Error("CDP 未连接"), { code: "ECONNREFUSED" }); });
  const connectionState = mock.method(DoubaoCdpClient.prototype, "connected", () => connected);
  const terminate = mock.method(desktopLaunch, "terminateWindowsDesktop", async (path: string, keepPort?: number) => {
    assert.equal(path, executable);
    assert.equal(keepPort, 9227, "清理重复实例时必须保留有效 CDP 进程树");
    return [];
  });
  const prepare = mock.method(desktopLaunch, "prepareDesktopPort", async (_path: string, port: number) => port);
  const terminateOwned = mock.method(desktopLaunch, "terminateOwnedProcess", async () => undefined);
  const restart = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    assert.equal(args[0], executable);
    restarted = true; connected = true;
    args[4]?.({ pid: 12345, exitCode: null, signalCode: null, unref() {} });
    await args[2]();
  });
  const complete = mock.method(DoubaoCdpClient.prototype, "complete", async (_text: string, _signal?: AbortSignal, _attachments?: any, conversationId?: string) => {
    assert.ok(connected);
    assert.equal(conversationId, "123");
    return { text: "原会话已恢复", sessionId: "123" };
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DoubaoPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable } });
    (plugin as any).bindings.set("peer-a", "123");
    connected = false;
    assert.deepEqual(await plugin.handle({ task: "恢复原任务", sessionId: "peer-a" }), { text: "原会话已恢复", sessionId: "peer-a" });
    assert.equal(restarted, true);
    assert.equal(connections, 3);
    assert.equal(terminate.mock.callCount(), 2);
  } finally {
    await plugin.deactivate();
    restart.mock.restore();
    terminate.mock.restore();
    terminateOwned.mock.restore();
    prepare.mock.restore();
    connect.mock.restore();
    connectionState.mock.restore();
    complete.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});

for (const existingCopy of [false, true]) test(`豆包复用原登录目录，不复制或修改${existingCopy ? "已有" : "新的"}副本`, async t => {
  t.mock.method(desktopLaunch, "terminateWindowsDesktop", async () => []);
  const root = await mkdtemp(join(tmpdir(), "doubao-original-profile-"));
  const executable = join(root, "Doubao.exe");
  const localAppData = join(root, "local-app-data");
  const source = join(localAppData, "Doubao", "User Data");
  const dataDir = join(root, "state");
  const target = join(dataDir, "desktop-profile");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  await mkdir(join(source, "Default", "Network"), { recursive: true });
  await writeFile(executable, "");
  await writeFile(join(source, "Local State"), "原登录状态");
  await writeFile(join(source, "Default", "Network", "Cookies"), "原 Cookie");
  if (existingCopy) {
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "Local State"), "旧登录副本");
    await writeFile(join(target, "用户文件"), "保留");
  }
  const copy = t.mock.method(fsPromises, "cp", async () => { assert.fail("不得复制客户端数据"); });
  let connects = 0;
  t.mock.method(DoubaoCdpClient.prototype, "connect", async () => {
    if (++connects === 1) throw Object.assign(new Error("CDP 未连接"), { code: "ECONNREFUSED" });
  });
  t.mock.method(desktopLaunch, "prepareDesktopPort", async (_path: string, port: number) => port);
  const launch = t.mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    assert.ok(!(args[1] as string[]).some(argument => argument.startsWith("--user-data-dir=")));
  });
  process.env.LOCALAPPDATA = localAppData;
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DoubaoPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable }, dataDir });
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(copy.mock.callCount(), 0);
    assert.equal(await readFile(join(source, "Local State"), "utf8"), "原登录状态");
    assert.equal(await readFile(join(source, "Default", "Network", "Cookies"), "utf8"), "原 Cookie");
    if (existingCopy) {
      assert.equal(await readFile(join(target, "Local State"), "utf8"), "旧登录副本");
      assert.equal(await readFile(join(target, "用户文件"), "utf8"), "保留");
    } else await assert.rejects(readFile(join(target, "Local State")), { code: "ENOENT" });
  } finally {
    await plugin.deactivate();
    Object.defineProperty(process, "platform", platform);
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    await rm(root, { recursive: true, force: true });
  }
});

test("豆包 /new 切换独立会话，重载后仍使用服务端会话标识", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "doubao-sessions-"));
  const targets: Array<string | undefined> = [];
  let created = 0, failCreate = false;
  const client = {
    async connect() {}, async close() {}, connected: () => true, async direct() { return "旧接口"; },
    async createSession() { if (failCreate) throw new Error("未发送内容"); created++; },
    async complete(_text: string, _signal?: AbortSignal, _attachments?: unknown[], conversationId?: string) {
      targets.push(conversationId);
      return { text: "回复", sessionId: conversationId || String(100 + targets.length) };
    },
  };
  let plugin = new DoubaoPlugin(client);
  try {
    await plugin.activate({ config: {}, dataDir });
    assert.deepEqual(plugin.sessionOperations, ["new"]);
    const first = await plugin.handle({ task: "首条消息", sessionId: "peer-a" });
    assert.equal(first.sessionId, "peer-a");
    assert.equal(targets.at(-1), "");
    await plugin.handle({ task: "继续", sessionId: "peer-a" });
    assert.equal(targets.at(-1), "101");
    assert.deepEqual(await plugin.controlSession({ operation: "new", sessionId: "peer-b", name: "新会话" }), { text: "豆包已创建新会话", sessionId: "peer-b" });
    assert.equal(created, 1);
    await plugin.deactivate();
    plugin = new DoubaoPlugin(client);
    await plugin.activate({ config: {}, dataDir });
    await plugin.handle({ task: "新会话消息", sessionId: "peer-b", newSession: true });
    assert.equal(targets.at(-1), "");
    await plugin.handle({ task: "继续新会话", sessionId: "peer-b" });
    assert.equal(targets.at(-1), "103");
    await plugin.handle({ task: "回到旧会话", sessionId: "peer-a" });
    assert.equal(targets.at(-1), "101");
    failCreate = true;
    await assert.rejects(plugin.controlSession({ operation: "new", sessionId: "peer-c" }), /未发送内容/);
    await plugin.handle({ task: "失败后继续原会话", sessionId: "peer-b" });
    assert.equal(targets.at(-1), "103");
    const saved = await readFile(join(dataDir, "sessions.json"), "utf8");
    assert.doesNotMatch(saved, /首条消息|新会话消息|回到旧会话/);
  } finally { await plugin.deactivate(); await rm(dataDir, { recursive: true, force: true }); }
});

test("豆包跨来源请求串行执行，忙时不允许新建会话", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  let calls = 0, active = 0, peak = 0;
  const plugin = new DoubaoPlugin({
    async connect() {}, async close() {}, connected: () => true, async direct() { return ""; }, async createSession() {},
    async complete() { calls++; active++; peak = Math.max(peak, active); started(); if (calls === 1) await blocked; active--; return { text: "回复", sessionId: String(calls) }; },
  });
  try {
    await plugin.activate({ config: {} });
    const first = plugin.handle({ task: "一", sessionId: "a" });
    const second = plugin.handle({ task: "二", sessionId: "b" });
    await running;
    await assert.rejects(plugin.controlSession({ operation: "new", sessionId: "c" }), /当前忙/);
    release(); await Promise.all([first, second]);
    assert.equal(peak, 1);
    assert.equal(calls, 2);
  } finally { release(); await plugin.deactivate(); }
});


test("豆包模型排队取消不新建会话，生成取消后仍等待底层结束", async () => {
  let release!: () => void;
  const calls: string[] = [];
  const plugin = new DoubaoPlugin({
    connect: async () => undefined, close: async () => undefined, connected: () => true,
    direct: async () => "回复", createSession: async () => { calls.push("create"); },
    complete: async text => { calls.push(text); if (text === "模型提示") await new Promise<void>(resolve => { release = resolve; }); return { text: "回复", sessionId: "123" }; },
  });
  await plugin.activate({ config: {} });
  const activeController = new AbortController();
  let error: any;
  const generating = (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-active", timeoutMs: 5000, signal: activeController.signal }).catch((value: unknown) => { error = value; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const queuedController = new AbortController();
  let queuedError: any;
  const queued = (plugin as any).modelProvider.complete({ prompt: "不应发送", sessionId: "pa-queued", timeoutMs: 5000, signal: queuedController.signal }).catch((value: unknown) => { queuedError = value; });
  activeController.abort(new Error("取消生成等待"));
  queuedController.abort(new Error("取消排队等待"));
  await new Promise<void>(resolve => setImmediate(resolve));
  const rejectedImmediately = Boolean(error && queuedError);
  const before = [...calls];
  release();
  await Promise.all([generating, queued]);
  await plugin.handle({ task: "普通任务" });
  await plugin.deactivate();
  assert.equal(rejectedImmediately, true);
  assert.match(error.stage, /generate/);
  assert.match(queuedError.stage, /queue/);
  assert.deepEqual(before, ["模型提示"]);
  assert.deepEqual(calls, ["模型提示", "普通任务"]);
});

test("豆包模型断线时优先恢复连接且不新建会话", async () => {
  let connected = true;
  let reconnects = 0;
  let creates = 0;
  let connections = 0;
  const plugin = new DoubaoPlugin({
    connect: async () => { connections++; connected = true; }, close: async () => undefined, connected: () => connected,
    direct: async () => "回复", createSession: async () => { creates++; }, complete: async () => ({ text: "回复", sessionId: "123" }),
  });
  await plugin.activate({ config: {} });
  const reconnect = (plugin as any).reconnect;
  (plugin as any).reconnect = async () => { reconnects++; await reconnect(); };
  connected = false;
  const result = await (plugin as any).modelProvider.complete({ prompt: "模型提示", sessionId: "pa-offline", timeoutMs: 5000, signal: new AbortController().signal });
  await plugin.deactivate();
  assert.equal(result.text, "回复");
  assert.equal(connections, 2);
  assert.equal(reconnects, 1);
  assert.equal(creates, 0);
});


test("豆包取消后仍读取真实页面请求的迟到结果，不提前释放内部队列", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const client = new DoubaoCdpClient({ mode: "chat", timeoutMs: 10 }) as any;
  const controller = new AbortController();
  let polled = false;
  let settled = false;
  client.connect = async () => undefined;
  client.evaluate = async (expression: string) => {
    if (expression === "window.__mab_doubao_result") { polled = true; return JSON.stringify({ ok: true, reply: "迟到回复", conversationId: "123" }); }
  };
  const running = client.complete("模型提示", controller.signal, undefined, "").then((value: unknown) => { settled = true; return value; });
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort(new Error("停止等待"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1000);
  assert.deepEqual(await running, { text: "迟到回复", sessionId: "123" });
  assert.equal(polled, true);
});

for (const cleanupFails of [false, true]) test(`豆包已有实例未开放 CDP 时${cleanupFails ? "清理失败不另起实例" : "先强制退出再带调试参数启动"}`, async t => {
  const root = await mkdtemp(join(tmpdir(), "doubao-running-without-cdp-"));
  const executable = join(root, "Doubao.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  const calls: string[] = [];
  let connected = false;
  t.mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => true);
  t.mock.method(DoubaoCdpClient.prototype, "connect", async () => {
    if (!connected) throw Object.assign(new Error("豆包 CDP 未开放"), { code: "ECONNREFUSED" });
  });
  t.mock.method(DoubaoCdpClient.prototype, "connected", () => connected);
  t.mock.method(desktopLaunch, "prepareDesktopPort", async (path: string, _port: number, _platform: NodeJS.Platform, _terminate: unknown, forceNew?: boolean) => {
    assert.equal(path, executable);
    assert.equal(forceNew, true);
    calls.push("后台准备端口");
    return 19337;
  });
  t.mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    calls.push("启动 CDP");
    assert.equal(args[0], executable);
    assert.deepEqual(args[1], ["--remote-debugging-port=19337"]);
    connected = true;
    return args[2]();
  });
  t.mock.method(desktopLaunch, "terminateWindowsDesktop", async (_path: string, keepPort?: number) => {
    if (keepPort === undefined) {
      calls.push("清理旧实例");
      if (cleanupFails) throw new Error("旧豆包无法退出");
    } else { assert.equal(keepPort, 19337); calls.push("保留有效连接"); }
    return [];
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DoubaoPlugin();
  try {
    const activation = plugin.activate({ config: { executablePath: executable }, dataDir: join(root, "state"), desktop: {
      recover: async request => { assert.equal(request.forceRestart, true); return recoverDesktop(request); },
      retain: retainDesktop,
    } });
    if (cleanupFails) await assert.rejects(activation, /旧豆包无法退出/);
    else { await activation; assert.equal((await plugin.health()).status, "ready"); }
    assert.deepEqual(calls, cleanupFails ? ["后台准备端口", "清理旧实例"] : ["后台准备端口", "清理旧实例", "启动 CDP", "保留有效连接"]);
  } finally {
    await plugin.deactivate();
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});


test("豆包健康接口向调用方提供后台实际使用的 CDP 端口", async () => {
  const plugin = new DoubaoPlugin({ connect: async () => undefined, close: async () => undefined, connected: () => true, direct: async () => "回复" });
  try {
    await plugin.activate({ config: {}, runtime: { ports: { doubao: 52722 } } });
    assert.equal((await plugin.health()).details.port, 52722);
  } finally { await plugin.deactivate(); }
});

test("豆包原生图片工具块返回真实图片，不把完成正文当成交付", () => {
  const extract = eval(doubao.responseArtifactsScript);
  const block = { block_type: 10010, is_finish: true, content: { gen_image_block: { summary: "已完成图片生成", images: [{ uri: "https://example.com/generated.png", thumb_url: "https://example.com/thumb.png", full_size_url: ["https://example.com/full.png"] }] } } };
  assert.deepEqual(extract([block]), { artifacts: [{ kind: "image", url: "https://example.com/full.png" }], pending: false });
  assert.deepEqual(extract([{ ...block, is_finish: false }]), { artifacts: [], pending: true });
  assert.deepEqual(extract([{ ...block, content: { gen_image_block: { images: [{ uri: "https://example.com/generated.png" }] } } }]), { artifacts: [{ kind: "image", url: "https://example.com/generated.png" }], pending: false });
  assert.deepEqual(extract([{ block_type: 10000, is_finish: true, content: { text_block: { text: "已保存 https://example.com/generated.png" } } }]), { artifacts: [], pending: false });
});

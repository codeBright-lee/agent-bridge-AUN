import { qwenTestPage } from "./qwenwork-test-page";
import assert from "node:assert/strict";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { decodeQwenDataImage, normalizeQwenImageUrl, parseQwenFinalFileDetails } from "../src-ts/plugins/qwenwork/cdp-client";
import { detectImageContentType } from "../src-ts/attachments";

test("千问图片链接兼容编码的 Windows 路径并拒绝远端文件地址", () => {
  assert.equal(normalizeQwenImageUrl("file://D:%5Cwork%5C%E7%8C%AB.jpg"), "file:///D:/work/%E7%8C%AB.jpg");
  for (const value of ["file://server/share/a.jpg", "file:////server/share/a.jpg", "https://example.com/a.jpg", "file:///tmp/a.jpg?x=1", "file:///%2fserver/a.jpg"]) assert.equal(normalizeQwenImageUrl(value), undefined, value);
});

test("图片附件按实际字节识别类型，文本或伪装扩展名不会发送", () => {
  assert.equal(detectImageContentType(new Uint8Array([255, 216, 255, 1])), "image/jpeg");
  assert.equal(detectImageContentType(new TextEncoder().encode("不是图片")), undefined);
});

test("解析千问展开后的 data 图片并校验真实字节", () => {
  const image = decodeQwenDataImage(`data:image/jpeg;base64,${Buffer.from([255, 216, 255, 1]).toString("base64")}`);
  assert.equal(image?.contentType, "image/jpeg");
  assert.deepEqual([...image!.data], [255, 216, 255, 1]);
  assert.equal(decodeQwenDataImage("data:image/jpeg;base64,bm90LWltYWdl"), undefined);
});

test("只从最终文件工具参数提取 Windows 文件路径", () => {
  const details = parseQwenFinalFileDetails(JSON.stringify({ files: [
    { file_path: "D:\\\\work\\\\result.txt" },
    { file_path: "D:\\\\work\\\\result.mp4" },
    { file_path: "https://example.com/not-local" },
    { file_path: "\\\\server\\\\share\\\\escape.txt" },
  ] }));
  assert.deepEqual(details.map((item) => [item.address, item.filename]), [
    ["file:///D:/work/result.txt", "result.txt"],
    ["file:///D:/work/result.mp4", "result.mp4"],
  ]);
});

test("千问实际文件产物保留普通文件和视频 MIME，不局限于图片", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient() as any;
  const encoded = [Buffer.from("校验内容").toString("base64"), Buffer.from([0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109]).toString("base64")];
  client.evaluate = async (expression: string) => {
    if (expression.includes("const urls =")) return [
      { url: "file:///D:/result.txt", data: encoded[0], contentType: "text/plain" },
      { url: "file:///D:/result.mp4", data: encoded[1], contentType: "video/mp4" },
    ];
    if (expression.includes("const files =")) {
      assert.ok(!expression.includes('a[href^="file://"]'), "不能读取消息正文的本地文件链接");
      assert.ok(expression.includes('location.href'), "产物采集必须绑定当前会话");
      return JSON.stringify([{ details: JSON.stringify({ files: [{ file_path: "D:/result.txt" }, { file_path: "D:/result.mp4" }] }) }]);
    }
    return true;
  };
  client.evaluateArtifactResult = client.evaluate;
  const result = await client.readArtifacts(new Set(), "file:///D:/qwen/index.html?chat=验收");
  assert.deepEqual(result.map((item: any) => [item.kind, item.filename, item.contentType]), [["file", "result.txt", "text/plain"], ["file", "result.mp4", "video/mp4"]]);
});

test("千问上传部分成功后失败只清理本轮唯一名附件", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient() as any;
  const removed: string[] = [];
  const props = {
    files: [] as { id: string; filename: string }[],
    async onAddAttachments(files: File[]) {
      assert.match(files[0].name, /^校验-mab-[a-f0-9-]+\.txt$/);
      props.files.push({ id: "bridge", filename: files[0].name }, { id: "user", filename: "校验.txt" });
      throw new Error("原生上传失败");
    },
    onRemoveFile(id: string) { removed.push(id); },
  };
  const editor = { __reactFiberTest: { memoizedProps: props } };
  client.evaluate = qwenTestPage(client, { document: { querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null }, File, atob });
  await assert.rejects(client.injectAttachments([{ kind: "file", filename: "校验.txt", contentType: "text/plain", data: Buffer.from("随机内容") }]), /原生上传失败/);
  assert.deepEqual(removed, ["bridge"]);
});

test("千问发送确认失败会清理本轮附件，清理失败保留原错", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  for (const cleanupFails of [false, true]) {
    const client = new QwenCdpClient() as any;
    client.ensureVisible = client.recoverDraft = async () => undefined;
    client.evaluate = async (expression: string) => expression.includes("JSON.stringify([...document.querySelectorAll") ? "[]" : true;
    client.readTaskState = async () => ({ url: "file:///index.html?chat=test", editor: 1, chatId: "test", subChatId: "test-sub" });
    client.cdp = async () => undefined;
    client.injectAttachments = async () => ["bridge-only"];
    client.waitFor = async () => { throw new Error("提交确认失败"); };
    let cleaned: string[] = [];
    client.cleanupAttachments = async (ids: string[]) => { cleaned = ids; if (cleanupFails) throw new Error("CDP 已断开"); };
    await assert.rejects(client.complete("任务", 1, undefined, undefined, [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: Buffer.from("内容") }]), /提交确认失败/);
    assert.deepEqual(cleaned, ["bridge-only"]);
  }
});

test("千问大视频和内联图片分块读取，正常与失败均清理页面缓存", async () => {
  for (const media of ["video", "image"]) {
    for (const mode of ["normal", "truncated", "switched"]) {
      const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
      const client = new QwenCdpClient() as any;
      const video = Buffer.alloc(5_287_422, 37);
      if (media === "image") Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(video);
      const inline = { getAttribute: (name: string) => name === "src" ? `data:image/png;base64,${video.toString("base64")}` : "result.png" };
      const button = { innerText: "已展示最终文件", getAttribute: () => "true", parentElement: { parentElement: { querySelectorAll: () => [{ textContent: JSON.stringify({ files: [{ file_path: "D:/result.mp4" }] }) }] } } };
      const part = { getAttribute: () => "new", closest() { return this; }, querySelectorAll: (selector: string) => media === "image" ? selector.startsWith("img") ? [inline] : [] : selector === "button" ? [button] : [] };
      const window: Record<string, unknown> = {};
      const context = createContext({ window, location: { href: "file:///index.html?chat=验收" }, document: { querySelectorAll: () => [part] }, fetch: async () => new Response(video, { headers: { "content-type": "video/mp4" } }), Uint8Array, btoa });
      let chunks = 0;
      client.evaluate = async (expression: string) => {
        const readingChunk = expression.includes("?.slice(");
        if (readingChunk) {
          chunks++;
          if (mode === "switched" && chunks > 1) context.location.href = "file:///index.html?chat=其他任务";
        }
        const value = await runInContext(expression, context);
        if (readingChunk && chunks > 1 && mode === "truncated") return value.slice(1);
        if (Buffer.byteLength(JSON.stringify(value) ?? "") > 1_000_000) throw new Error("模拟CDP响应超过上限");
        return value;
      };
      if (mode === "normal") {
        const result = await client.readArtifacts(new Set(), "file:///index.html?chat=验收");
        assert.equal(result.length, 1);
        assert.deepEqual(Buffer.from(result[0].data), video);
        assert.ok(chunks > 1);
      } else {
        await assert.rejects(client.readArtifacts(new Set(), "file:///index.html?chat=验收"), mode === "truncated" ? /不完整/ : /会话已切换/);
      }
      assert.deepEqual(Object.keys(window), []);
    }
  }
});

test("千问绘图预览按助手消息身份采集独立容器，忽略旧消息及其它消息图片", async () => {
  const { QwenCdpClient } = await import("../src-ts/plugins/qwenwork/cdp-client");
  const client = new QwenCdpClient() as any;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const container = (id: string, images = false) => ({ getAttribute: () => id, querySelectorAll: (selector: string) => images && selector.startsWith("img") ? [{ getAttribute: (name: string) => name === "src" ? `data:image/png;base64,${Buffer.concat([png.subarray(0, 8), Buffer.from([id === "new" ? 1 : 2])]).toString("base64")}` : `${id}.png` }] : [] });
  const parts = ["old", "new"].map(id => ({ ...container(id), closest: () => container(id) }));
  const context = createContext({ window: {}, location: { href: "file:///qwen/index.html" }, document: { querySelectorAll: (selector: string) => selector === "[data-assistant-message-id]" ? [container("old", true), container("new", true), container("other", true)] : parts } });
  client.evaluate = async (expression: string) => runInContext(expression, context);
  const result = await client.readArtifacts(new Set(["old"]), context.location.href);
  assert.equal(result.length, 1);
  assert.equal(result[0].filename, "new.png");
  assert.deepEqual(Buffer.from(result[0].data), png);
});

import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as doubao from "../src-ts/plugins/doubao/cdp-client";
import { DoubaoPlugin } from "../src-ts/plugins/doubao";
import { DoubaoCdpClient, doubaoStreamErrorMessage, requestBody, responseTextScript } from "../src-ts/plugins/doubao/cdp-client";

const imageUrl = "https://p3-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/test.png?signature=test";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

test("豆包只提取生成完成的图片并去重，排除会话头像", () => {
  const extract = new Function(`return (${(doubao as any).responseImagesScript})`)();
  const image = { status: 2, image_ori: { url: imageUrl, width: 2048, height: 2048 } };
  const block = { block_type: 2074, content: { creation_block: { creations: [{ image }, { image }, { image: { ...image, status: 1 } }] } } };
  assert.deepEqual(extract({ avatar: { image_ori: { url: "avatar" } }, patch_op: [{ patch_value: { content_block: [block] } }] }), [imageUrl]);
  assert.deepEqual(extract(null), []);
});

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

test("豆包完整回复解析 SSE 图片并保留增量正文中的重复词", async () => {
  const original = globalThis.WebSocket;
  const block = { block_type: 2074, is_finish: true, content: { creation_block: { creations: [{ image: { status: 2, image_ori: { url: imageUrl } } }] } } };
  let stream = `event: STREAM_CHUNK\ndata: ${JSON.stringify({ patch_op: [{ patch_value: { content_block: [block], tts_content: "生成宇航员橘猫图片已为你生成。" } }] })}\n\nevent: SSE_REPLY_END\ndata: {}\n\n`;
  const requests: URL[] = [];
  const page: any = {
    window: {}, navigator: { userAgent: "Chrome/147.0.0.0 SamanthaDoubao/2.32.6" },
    performance: { getEntriesByType: () => [
      { name: "https://www.doubao.com/settings?pc_version=2.32.6&device_id=current-device&tea_uuid=current-device&web_id=current-web&web_tab_id=current-tab" },
      { name: "https://www.doubao.com/chat/completion?pc_version=2.30.4&device_id=old-device" },
      { name: "https://evil.example/chat/completion?device_id=untrusted" },
    ] },
    URL, AbortController, TextDecoder,
    fetch: async (address: string) => { requests.push(new URL(address)); return new Response(stream); },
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
  const client = new DoubaoCdpClient({ fetchImpl: async (input) => {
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
  } finally { await client.close(); globalThis.WebSocket = original; }
});

test("豆包图片下载拒绝内部地址、伪图片和超大流", async () => {
  assert.equal(typeof (doubao as any).downloadDoubaoImage, "function");
  const download = (doubao as any).downloadDoubaoImage;
  for (const url of ["http://127.0.0.1/private", "https://example.com/image.png", "https://user:pass@p3-flow-imagex-sign.byteimg.com/image.png"]) {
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
  const client = new DoubaoCdpClient({ port: undefined, conversationId: undefined, botId: undefined, timeoutMs: undefined, fetchImpl: async (input) => { url = String(input); return new Response("[]"); } });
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
    const client = new DoubaoCdpClient({ fetchImpl: async () => new Response(JSON.stringify([{ type: "page", url: "https://www.doubao.com/chat/test", webSocketDebuggerUrl: "ws://test" }])) });
    await client.connect();
    const pending = client.direct("停止测试").catch((error: unknown) => String(error));
    await new Promise((resolve) => setImmediate(resolve));
    await client.cancel();
    assert.match(messages.map((message) => JSON.parse(message).params?.expression ?? "").join("\n"), /new AbortController\(\).*signal: window\.__mab_doubao_controller\.signal/s);
    assert.match(messages.at(-1) ?? "", /__mab_doubao_controller\?\.abort\(\)/);
    assert.match(await pending, /请求已取消/);
    client.close();
  } finally { globalThis.WebSocket = original; }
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
  const client = new DoubaoCdpClient({ timeoutMs: 2000, fetchImpl: async () => new Response(JSON.stringify([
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

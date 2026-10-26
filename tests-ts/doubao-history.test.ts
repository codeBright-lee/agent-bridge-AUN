import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { DoubaoSessionHistoryProvider } from "../src-ts/plugins/doubao/session-history";
import { doubaoHistoryPageScript, doubaoHistoryReadPageScript, type DoubaoClient } from "../src-ts/plugins/doubao/cdp-client";

const rawConversation = {
  conversation_id: "conv-1", name: "今天的问题", create_time: "1792555702", update_time: "1792555770",
  latest_index: "2", messages: [
    { message_id: "user-1", user_type: 2, index_in_conv: "1", create_time: "1792555702", tts_content: "修复图片回传" },
    { message_id: "assistant-1", user_type: 1, index_in_conv: "2", create_time: "1792555770", tts_content: "已修复并验证" },
  ],
};

test("豆包只读历史脚本解析原生会话目录、Unix 时间与角色文本", async () => {
  const require = (id: number) => {
    assert.equal(id, 55807);
    return { V: async (query: Record<string, unknown>) => {
      assert.equal(query.conv_version, "cursor-1");
      assert.equal(query.message_count_per_conv, 100);
      return { code: 0, data: { cells: [{ conversation: rawConversation }], has_more: false, next_cursor: "" } };
    } };
  };
  type windowRequire = (id: number) => { V: (query: Record<string, unknown>) => Promise<unknown> };
  const chunks: unknown[] = [];
  chunks.push = (...items: unknown[]) => {
    for (const item of items) {
      const install = (item as unknown[])[2] as (require: windowRequire) => void;
      install(require);
    }
    return items.length;
  };
  const window = { "@flow-web/desktop:stable": chunks };
  const execute = runInNewContext(`(${doubaoHistoryPageScript})`, { window }) as (cursor: string, limit: number) => Promise<unknown>;
  const page = await execute("cursor-1", 20) as { conversations: Array<{ messages: Array<{ id: string; role: string; time: string; text: string }> }>; complete: boolean; missingReasons: string[] };
  assert.equal(page.complete, true);
  assert.equal(JSON.stringify(page.conversations[0].messages.map(({ id, role, text }) => ({ id, role, text }))), JSON.stringify([
    { id: "user-1", role: "user", text: "修复图片回传" },
    { id: "assistant-1", role: "assistant", text: "已修复并验证" },
  ]));
  assert.equal(page.conversations[0].messages[0].time, new Date(1_792_555_702_000).toISOString());
  assert.equal(JSON.stringify(page.missingReasons), "[]");
});

test("豆包历史 provider 使用原生正文游标分页并校验会话 ID", async () => {
  let next: string | undefined;
  const client = {
    connected: () => true,
    listHistory: async (cursor: string | undefined) => {
      next = cursor;
      return { conversations: [{ id: "conv-1", title: "会话", messages: [], truncated: true }], nextCursor: "next", complete: false, missingReasons: [] };
    },
    readHistory: async (id: string, cursor?: string) => {
      assert.equal(id, "conv-1");
      assert.equal(cursor, undefined);
      return { conversationId: id, messages: [{ id: "m-1", role: "user" as const, text: "正文", time: new Date().toISOString() }], nextCursor: "42", hasMore: true, complete: true, missingReasons: [] };
    },
  } as unknown as DoubaoClient;
  const provider = new DoubaoSessionHistoryProvider({ scope: "doubao:9227", client: () => client });
  assert.equal(provider.mode, "all");
  const listed = await provider.listSessions({ limit: 20, cursor: "before" });
  assert.equal(next, "before");
  assert.equal(listed.supported && listed.nextCursor, "next");
  assert.equal(listed.supported && listed.complete, false);
  const result = await provider.readSession({ sessionId: "conv-1", limit: 100 });
  assert.equal(result.supported && result.complete, true);
  assert.equal(result.supported && result.nextCursor, "42");
  assert.equal(result.supported && result.turns.length, 1);
});

test("豆包正文分页脚本使用原生单会话链游标并排除思考字段", async () => {
  let nativeQuery: Record<string, unknown> | undefined;
  const require = (id: number) => {
    assert.equal(id, 77049);
    return { J: async (query: Record<string, unknown>) => {
      nativeQuery = query;
      return { code: 0, data: { messages: [
        { conversation_id: "conv-1", message_id: "m-1", user_type: 1, create_time: "1792555770", thinking_content: "不可见思考", content_block: [{ thinking_content: { text_block: { text: "不可见嵌套思考" } }, reasoning_block: { text_block: { text: "不可见推理" } }, text_block: { text: "可见正文" } }] },
      ], has_more: true, next_index: "41" } };
    } };
  };
  const chunks: unknown[] = [];
  chunks.push = (...items: unknown[]) => { for (const item of items) ((item as unknown[])[2] as (require: unknown) => void)(require); return items.length; };
  const execute = runInNewContext(`(${doubaoHistoryReadPageScript})`, { window: { "@flow-web/desktop:stable": chunks } }) as (id: string, cursor: string, limit: number) => Promise<{ error?: string; messages: Array<{ id: string; role: string; text: string; time: string }>; nextCursor?: string; complete: boolean }>;
  const page = await execute("conv-1", "50", 50);
  assert.equal(page.error, undefined);
  assert.equal(nativeQuery?.conversation_id, "conv-1");
  assert.equal(nativeQuery?.anchor_index, 50);
  assert.equal(nativeQuery?.direction, 1);
  assert.equal(JSON.stringify(page.messages.map(({ id, role, text }) => ({ id, role, text }))), JSON.stringify([{ id: "m-1", role: "assistant", text: "可见正文" }]));
  assert.equal(page.nextCursor, "41");
  assert.equal(page.complete, true);
});

test("豆包今日正文先按时间排除旧附件消息，未知时间仍报告不完整", async () => {
  const messages: Record<string, unknown>[] = [
    { conversation_id: "conv-1", message_id: "m-today", user_type: 1, create_time: "1792555770", tts_content: "今天的答复" },
    { conversation_id: "conv-1", message_id: "m-old", user_type: 2, create_time: "1792497638", content_block: [{ content: { thinking_block: {}, creation_block: { creations: [{ image: {} }] } } }] },
  ];
  const require = (_id: number) => ({ J: async () => ({ code: 0, data: { messages, has_more: true, next_index: "41" } }) });
  const chunks: unknown[] = [];
  chunks.push = (...items: unknown[]) => { for (const item of items) ((item as unknown[])[2] as (require: unknown) => void)(require); return items.length; };
  const execute = runInNewContext(`(${doubaoHistoryReadPageScript})`, { window: { "@flow-web/desktop:stable": chunks } }) as (id: string, cursor: string, limit: number, since: string) => Promise<{ messages: Array<{ text: string }>; reachedSince: boolean; complete: boolean; missingReasons: string[] }>;
  const page = await execute("conv-1", "", 100, "2026-10-21T00:00:00+08:00");
  assert.equal(page.complete, true);
  assert.equal(page.reachedSince, true);
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].text, "今天的答复");
  messages.push({ conversation_id: "conv-1", message_id: "m-unknown", user_type: 1, thinking_content: "仅思考" });
  const incomplete = await execute("conv-1", "", 100, "2026-10-21T00:00:00+08:00");
  assert.equal(incomplete.complete, false);
  assert.ok(incomplete.missingReasons.some(reason => reason.includes("时间")));
});

test("豆包今日 provider 转交起点并在原生已越过起点时结束正文分页", async () => {
  const since = "2026-10-21T00:00:00+08:00";
  const client = {
    connected: () => true,
    listHistory: async () => ({ conversations: [{ id: "conv-1", title: "会话", messages: [], truncated: true }], complete: true, missingReasons: [] }),
    readHistory: async (id: string, _cursor: string | undefined, _limit: number, nativeSince?: string) => {
      assert.equal(nativeSince, since);
      return { conversationId: id, messages: [{ id: "m-1", role: "assistant" as const, text: "今日答复", time: "2026-10-21T01:00:00Z" }], hasMore: true, nextCursor: "42", reachedSince: true, complete: true, missingReasons: [] };
    },
  } as unknown as DoubaoClient;
  const provider = new DoubaoSessionHistoryProvider({ scope: "doubao:9227", client: () => client });
  await provider.listSessions({ limit: 20 });
  const result = await provider.readSession({ sessionId: "conv-1", limit: 100, since });
  assert.equal(result.supported && result.complete, true);
  assert.equal(result.supported && result.nextCursor, undefined);
  assert.equal(result.supported && result.turns.length, 1);
});

test("豆包历史脚本重复调用兼容 webpack 已安装 chunk 缓存", async () => {
  const installed = new Set<string>();
  let calls = 0;
  const require = (_id: number) => ({ V: async () => {
    calls++;
    return { code: 0, data: { cells: [{ conversation: rawConversation }], has_more: false } };
  } });
  const chunks: unknown[] = [];
  chunks.push = (...items: unknown[]) => {
    for (const item of items) {
      const [ids, , install] = item as [string[], unknown, (require: unknown) => void];
      // webpack 仅在存在未安装的 chunk 时执行 runtime callback。
      if (ids.some(id => !installed.has(id))) install(require);
      for (const id of ids) installed.add(id);
    }
    return items.length;
  };
  const execute = runInNewContext(`(${doubaoHistoryPageScript})`, { window: { "@flow-web/desktop:stable": chunks } }) as (cursor: string, limit: number) => Promise<{ error?: string; conversations?: unknown[] }>;
  const first = await execute("", 20);
  const second = await execute("", 20);
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.equal(second.conversations?.length, 1);
  assert.equal(calls, 2);
});

test("豆包历史目录 has_more 但游标缺失时报告不完整", async () => {
  const require = (_id: number) => ({ V: async () => ({ code: 0, data: { cells: [], has_more: true, next_cursor: "" } }) });
  const chunks: unknown[] = [];
  chunks.push = (...items: unknown[]) => {
    for (const item of items) ((item as unknown[])[2] as (require: unknown) => void)(require);
    return items.length;
  };
  const execute = runInNewContext(`(${doubaoHistoryPageScript})`, { window: { "@flow-web/desktop:stable": chunks } }) as (cursor: string, limit: number) => Promise<{ complete: boolean; nextCursor?: string; missingReasons: string[] }>;
  const page = await execute("", 20);
  assert.equal(page.complete, false);
  assert.equal(page.nextCursor, undefined);
  assert.ok(page.missingReasons.some(reason => reason.includes("游标")));
});

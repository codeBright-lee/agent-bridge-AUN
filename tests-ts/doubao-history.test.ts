import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { DoubaoSessionHistoryProvider } from "../src-ts/plugins/doubao/session-history";
import { doubaoHistoryPageScript, doubaoHistoryReadPageScript, type DoubaoClient } from "../src-ts/plugins/doubao/cdp-client";

const rawConversation = {
  conversation_id: "conv-1", name: "今天的问题", create_time: "1792555702", update_time: "1792555770",
  latest_index: "2", messages: [
    { message_id: "user-1", user_type: 1, index_in_conv: "1", create_time: "1792555702", tts_content: "修复图片回传" },
    { message_id: "assistant-1", user_type: 2, index_in_conv: "2", create_time: "1792555770", tts_content: "已修复并验证" },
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
        { conversation_id: "conv-1", message_id: "m-1", user_type: 2, create_time: "1792555770", thinking_content: "不可见思考", content_block: [{ thinking_content: { text_block: { text: "不可见嵌套思考" } }, reasoning_block: { text_block: { text: "不可见推理" } }, text_block: { text: "可见正文" } }] },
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
    { conversation_id: "conv-1", message_id: "m-today", user_type: 2, create_time: "1792555770", tts_content: "今天的答复" },
    { conversation_id: "conv-1", message_id: "m-old", user_type: 1, create_time: "1792497638", content_block: [{ content: { thinking_block: {}, creation_block: { creations: [{ image: {} }] } } }] },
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
  messages.push({ conversation_id: "conv-1", message_id: "m-unknown", user_type: 2, thinking_content: "仅思考" });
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

function currentHistoryRuntime(apis: Record<string, { marker: string; invoke?: (query: Record<string, unknown>) => Promise<unknown>; exports?: Record<string, unknown> }>) {
  const factories = Object.fromEntries(Object.entries(apis).map(([id, api]) => {
    const factory = () => {};
    factory.toString = () => api.marker;
    return [id, factory];
  }));
  const require = Object.assign((id: string) => apis[id].exports ?? { native: apis[id].invoke }, { m: factories });
  const chunks: unknown[] = [[[], factories]];
  chunks.push = (...items: unknown[]) => {
    for (const item of items) ((item as unknown[])[2] as (require: unknown) => void)(require);
    return items.length;
  };
  return { "chunk_@flow-web/desktop": chunks };
}

test("豆包真机角色枚举在新版目录与单会话历史中保持用户和助手身份", async () => {
  const messages = [...rawConversation.messages].reverse().map(item => ({ ...item, conversation_id: "conv-1" }));
  const window = currentHistoryRuntime({
    recent: {
      marker: 'url:"/im/chain/recent_conv",uplinkKey:"pull_recent_conv_chain_uplink_body",downlinkKey:"pull_recent_conv_chain_downlink_body"',
      invoke: async () => ({ code: 0, data: { cells: [{ conversation: { ...rawConversation, messages } }], has_more: false } }),
    },
    single: {
      marker: 'url:"/im/chain/single",uplinkKey:"pull_singe_chain_uplink_body",downlinkKey:"pull_singe_chain_downlink_body"',
      invoke: async () => ({ code: 0, data: { messages, has_more: false } }),
    },
  });
  const directory = await runInNewContext(`(${doubaoHistoryPageScript})`, { window })("", 20);
  const history = await runInNewContext(`(${doubaoHistoryReadPageScript})`, { window })("conv-1", "", 100);
  for (const page of [directory.conversations[0], history]) {
    assert.deepEqual(JSON.parse(JSON.stringify(page.messages.map(({ id, role }: { id: string; role: string }) => ({ id, role })))), [
      { id: "assistant-1", role: "assistant" }, { id: "user-1", role: "user" },
    ]);
  }
});

test("豆包 2.32 历史目录按原生请求模块特征读取并保留新版分页游标", async () => {
  let nativeQuery: Record<string, unknown> | undefined;
  const window = currentHistoryRuntime({ recent: {
    marker: 'url:"/im/chain/recent_conv",uplinkKey:"pull_recent_conv_chain_uplink_body",downlinkKey:"pull_recent_conv_chain_downlink_body"',
    invoke: async query => {
      nativeQuery = query;
      return { code: 0, data: { cells: [{ conversation: rawConversation }], has_more: true, next_conv_version: "1792555702000000" } };
    },
  } });
  const execute = runInNewContext(`(${doubaoHistoryPageScript})`, { window }) as (cursor: string, limit: number) => Promise<{ error?: string; conversations: Array<{ id: string }>; nextCursor?: string; complete: boolean }>;
  const page = await execute("1792555770000000", 5);
  assert.equal(page.error, undefined);
  assert.equal(page.conversations[0].id, "conv-1");
  assert.equal(page.nextCursor, "1792555702000000");
  assert.equal(page.complete, true);
  assert.equal(nativeQuery?.conv_version, 1792555770000000);
  assert.equal(nativeQuery?.api_version, 1);
  assert.equal(nativeQuery?.direction, 1);
  assert.equal(nativeQuery?.limit, 5);
  assert.equal(nativeQuery?.message_count_per_conv, 100);
});

test("豆包 2.32 正文按原生请求模块特征读取且拒绝不匹配会话", async () => {
  let requestedId: unknown;
  let returnedId = "conv-1";
  const window = currentHistoryRuntime({ single: {
    marker: 'url:"/im/chain/single",uplinkKey:"pull_singe_chain_uplink_body",downlinkKey:"pull_singe_chain_downlink_body"',
    invoke: async query => {
      requestedId = query.conversation_id;
      assert.equal(query.anchor_index, 50);
      assert.equal(query.direction, 1);
      return { code: 0, data: { messages: [{ ...rawConversation.messages[0], conversation_id: returnedId }], has_more: false } };
    },
  } });
  const execute = runInNewContext(`(${doubaoHistoryReadPageScript})`, { window }) as (id: string, cursor: string, limit: number) => Promise<{ error?: string; messages: Array<{ id: string }> }>;
  const page = await execute("conv-1", "50", 20);
  assert.equal(page.error, undefined);
  assert.equal(requestedId, "conv-1");
  assert.equal(page.messages[0].id, "user-1");
  returnedId = "conv-other";
  assert.match((await execute("conv-1", "50", 20)).error ?? "", /不匹配的会话/);
});

test("豆包 2.32 历史接口特征不唯一时拒绝选择模块", async () => {
  let calls = 0;
  const api = { marker: 'url:"/im/chain/recent_conv",uplinkKey:"pull_recent_conv_chain_uplink_body",downlinkKey:"pull_recent_conv_chain_downlink_body"', invoke: async () => { calls++; return {}; } };
  const window = currentHistoryRuntime({ first: api, second: api });
  const execute = runInNewContext(`(${doubaoHistoryPageScript})`, { window }) as (cursor: string, limit: number) => Promise<{ error?: string }>;
  assert.ok((await execute("", 5)).error);
  assert.equal(calls, 0);
});

for (const ambiguous of [undefined, "request", "command"] as const) test(`豆包 2.39 历史目录复用原生请求工厂${ambiguous ? `并拒绝不唯一的${ambiguous === "request" ? "工厂" : "协议枚举"}` : "及协议枚举，保留分页参数"}`, async () => {
  let calls = 0;
  const command = { PULL_RECENT_CONV_CHAIN: 3200, 3200: "PULL_RECENT_CONV_CHAIN" };
  const factory = {
    marker: 'let{url:i,cmd:s,uplinkKey:o,downlinkKey:l}=e;uplink_body:{[o]:n};method:"POST";status_code:u',
    exports: { U: (spec: Record<string, unknown>) => {
      assert.deepEqual(JSON.parse(JSON.stringify(spec)), { url: "/im/chain/recent_conv", cmd: 3200, uplinkKey: "pull_recent_conv_chain_uplink_body", downlinkKey: "pull_recent_conv_chain_downlink_body" });
      return async (query: Record<string, any>) => {
        calls++;
        assert.equal(query.conv_version, 1792555770000000);
        assert.equal(query.direction, 1);
        assert.equal(query.limit, 5);
        assert.equal(query.message_count_per_conv, 100);
        assert.equal(query.option.not_need_message, false);
        return { code: 0, data: { cells: [{ conversation: rawConversation }], has_more: true, next_conv_version: "1792555702000000" } };
      };
    } },
  };
  const enumeration = { marker: 'i[i.PULL_RECENT_CONV_CHAIN=3200]="PULL_RECENT_CONV_CHAIN"', exports: { FE: command } };
  const window = currentHistoryRuntime({ factory, enumeration, ...(ambiguous === "request" ? { other: { ...factory, exports: { U: (spec: Record<string, unknown>) => factory.exports.U(spec) } } } : ambiguous === "command" ? { other: { ...enumeration, exports: { FE: { ...command } } } } : {}) });
  const page = await runInNewContext(`(${doubaoHistoryPageScript})`, { window })("1792555770000000", 5);
  if (ambiguous) {
    assert.ok(page.error);
    assert.equal(calls, 0);
  } else {
    assert.equal(page.error, undefined);
    assert.equal(page.conversations[0].id, "conv-1");
    assert.equal(page.nextCursor, "1792555702000000");
    assert.equal(page.complete, true);
    assert.equal(calls, 1);
  }
});

test("豆包目录分页消除相邻页重叠边界，仍拒绝页内重复", async () => {
  let samePage = false;
  const conversation = (id: string) => ({ id, title: id, messages: [], truncated: false });
  const provider = new DoubaoSessionHistoryProvider({ scope: "本机", client: () => ({ connected: () => true,
    listHistory: async (cursor: string | undefined) => ({ conversations: cursor ? [conversation("乙"), conversation("丙"), ...(samePage ? [conversation("丙")] : [])] : [conversation("甲"), conversation("乙")], ...(cursor ? {} : { nextCursor: "下一页" }), complete: true, missingReasons: [] }),
  }) as unknown as DoubaoClient });
  assert.equal((await provider.listSessions({ limit: 50 })).supported, true);
  assert.equal((await provider.listSessions({ limit: 50 })).supported, true);
  const next = await provider.listSessions({ limit: 50, cursor: "下一页" });
  assert.equal(next.supported, true);
  if (next.supported) assert.deepEqual(next.sessions.map(item => item.id), ["丙"]);
  const concurrent = await provider.listSessions({ limit: 50, cursor: "下一页" });
  assert.equal(concurrent.supported, true);
  if (concurrent.supported) assert.deepEqual(concurrent.sessions.map(item => item.id), ["丙"]);
  samePage = true;
  const invalid = await provider.listSessions({ limit: 50, cursor: "异常页" });
  assert.equal(invalid.supported, false);
});

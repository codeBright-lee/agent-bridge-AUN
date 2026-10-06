# 04 · 豆包适配器设计

> 上层：[架构设计](./架构设计.md) · [03-适配器接口规范](./03-适配器接口规范.md)
> 模块：`src/adapters/doubao/`
> 前置条件：豆包 PC 客户端以 `--remote-debugging-port=9226` 启动

---

## 1. 接入原理

### 1.1 为什么不用 UI 自动化

早期尝试过 UI 注入（CDP 的 `Input` 事件在输入框打字然后点发送），有两个硬伤：

| 问题 | 说明 |
|---|---|
| **客户端有排队队列** | 必须等上一条处理完才能发下一条，无法打断 |
| **只能操作当前打开的会话** | 无法选择目标会话 |

### 1.2 协议级注入

**核心洞察**：在**任意一个 chat 页面**的渲染进程上下文里执行 `fetch`，向 `chat/completion` 发 POST 请求，目标会话由 **`body.client_meta.conversation_id`** 决定——**与当前页面显示的是哪个会话无关**。

```
CDP WebSocket
    │
    │ Runtime.evaluate 注入 JS
    ▼
┌─────────────────────────────────────────────────┐
│ 豆包渲染进程（任意 chat 页面）                     │
│                                                  │
│  页面上下文 fetch()  →  客户端网络层自动附加签名    │
│         │                        (msToken/a_bogus)│
│         ▼                                        │
│  POST https://www.doubao.com/chat/completion     │
│       ?aid=582478&...&web_id=xxx                 │
│  body: { client_meta: { conversation_id }, ... } │
│         │                                        │
│         ▼                                        │
│  SSE 流式响应                                     │
│    STREAM_CHUNK / CHUNK_DELTA / SSE_ACK / ...    │
└─────────────────────────────────────────────────┘
```

**两个关键收益**：
1. **签名自动化** —— 页面上下文的 `fetch` 会被客户端网络层拦截并补全 `msToken` / `a_bogus`，注入脚本无需手工构造签名
2. **目标会话可指定** —— `body.client_meta.conversation_id` 决定注入到哪个会话

---

## 2. 常量与配置

### 2.1 配置结构

```ts
export interface DoubaoConfig {
  /** CDP 调试端口 */
  cdpPort: number;

  /** 目标会话 conversation_id */
  conversationId: string;

  /**
   * 注入模式
   * 1 = 普通对话模板（block_type=10000）
   * 2 = 豆包办公 agent 模板（带 general_task_param）
   *
   * ⚠️ 发图片消息时强制 mode=2（实测：图片请求必须走 agent 模板）
   */
  agentMode: 1 | 2;

  /** Bot 标识 */
  botId: string;

  /** 设备参数（从真实请求捕获，换机器需重新提取） */
  deviceId: string;
  fp: string;
  teaUuid: string;
  runtimeVersion: string;
  pcVersion: string;

  /** 会话游标（运行时维护，持久化） */
  cursor?: {
    lastSectionId: string;
    lastMessageIndex: number | null;
  };

  /** 等待回复超时（ms） */
  replyTimeoutMs?: number;
}
```

### 2.2 默认值

```ts
export const DOUBAO_DEFAULTS = {
  cdpPort: 9226,
  agentMode: 1 as const,
  botId: '7338286299411103781',
  deviceId: '2750296938275162',
  fp: 'verify_2750296938275162',
  teaUuid: '2750296938275162',
  runtimeVersion: '3.37.7',
  pcVersion: '2.30.4',
  replyTimeoutMs: 240_000,
};
```

> ⚠️ **这些设备参数是 agentcp 机器的实测值**。换机器后必须重新提取（从捕获的请求 URL 里读）。控制台应在创建 Agent 时提示用户确认，或提供"从运行中的客户端自动提取"功能。

### 2.3 URL 模板

```ts
export const CHAT_URL_TEMPLATE =
  'https://www.doubao.com/chat/completion'
  + '?aid=582478&channel=win&chromium_version=147.0.7727.149'
  + '&client_platform=pc_client&device_id={device_id}&device_platform=web'
  + '&doubao_device_platform=desktop&doubao_pc_version={pc_version}'
  + '&fp={fp}&language=zh&pc_version={pc_version}'
  + '&pkg_type=release_version&real_aid=582478&region=CN&runtime=web'
  + '&runtime_version={runtime_version}&samantha_web=1&sys_region=CN'
  + '&tea_uuid={tea_uuid}&tz_name=Asia%2FShanghai&use-olympus-account=1'
  + '&version_code=20800&web_id={web_id}&web_platform=desktop&web_tab_id={web_tab_id}';
```

### 2.4 web_id / web_tab_id 的动态提取

这两个参数是**运行时生成**的（不是设备常量），必须从页面的实际请求里提取：

```ts
/**
 * 在页面上下文扫描 performance entries，提取 web_id 与 web_tab_id。
 * 这两个参数由客户端在页面加载时生成，出现在它自己发出的请求 URL 里。
 */
export const EXTRACT_DYNAMIC_PARAMS_JS = `
(() => {
  let web_id = '';
  let web_tab_id = '';
  try {
    for (const e of performance.getEntriesByType('resource')) {
      try {
        const u = new URL(e.name);
        if (u.host !== 'www.doubao.com') continue;
        if (!web_id && u.searchParams.get('web_id')) web_id = u.searchParams.get('web_id');
        if (!web_tab_id && u.searchParams.get('web_tab_id')) web_tab_id = u.searchParams.get('web_tab_id');
        if (web_id && web_tab_id) break;
      } catch (_) {}
    }
  } catch (_) {}
  return JSON.stringify({ web_id, web_tab_id });
})()
`;
```

**降级**：提取失败时用硬编码兜底值（原脚本的做法），但要**记 warn 日志**，因为兜底值过期后请求会被服务端拒绝。

```ts
const FALLBACK_PARAMS = {
  web_id: '7689385646880933426',
  web_tab_id: '98f6fc8e-a1f7-4585-aa08-89b9a10aa451',
};

async function resolveDynamicParams(transport: CdpTransport): Promise<{ web_id: string; web_tab_id: string }> {
  try {
    const raw = await transport.evaluate<string>(EXTRACT_DYNAMIC_PARAMS_JS);
    const parsed = JSON.parse(raw);
    if (parsed.web_id && parsed.web_tab_id) return parsed;
    this.logger.warn('web_id/web_tab_id 提取不完整，使用兜底值');
  } catch (err) {
    this.logger.warn(`web_id/web_tab_id 提取失败: ${err}，使用兜底值`);
  }
  return FALLBACK_PARAMS;
}
```

---

## 3. 请求体构造

### 3.1 完整结构

```ts
export interface DoubaoRequestBody {
  client_meta: {
    conversation_id: string;
    bot_id: string;
    last_section_id: string;
    last_message_index: number | null;
    local_permissions: Array<{ permission_name: string; status: number }>;
  };
  messages: Array<{
    local_message_id: string;
    content_block: ContentBlock[];
    message_status: number;
  }>;
  option: Record<string, unknown>;
  user_context: unknown[];
  ext: Record<string, unknown>;
}
```

### 3.2 文本消息（agent_mode=1）

```ts
function buildTextBlock(text: string) {
  return {
    block_type: 10000,
    content: {
      text_block: { text, icon_url: '', icon_url_dark: '', summary: '' },
      pc_event_block: '',
    },
    block_id: uuid(),
    parent_id: '',
    meta_info: [],
    append_fields: [],
  };
}

function buildTextExt() {
  return {
    agent_mode: '1',
    use_deep_think: '0',
    is_finish: '1',
  };
}
```

### 3.3 文本消息（agent_mode=2）

**差异只在 `ext`**：

```ts
const GENERAL_TASK_PARAM = {
  runtime_type: 0,
  agent_task_param: {},
  agent_task_param_change: {
    runtime_changed: false,
    device_changed: false,
    sandbox_auth_type_changed: false,
  },
  project_id: '',
  need_modify_conversation: false,
};

function buildAgentExt() {
  return {
    agent_mode: '2',
    use_deep_think: '0',
    general_task_param: JSON.stringify(GENERAL_TASK_PARAM),
    collection_id: '',
    is_finish: '1',
    commerce_credit_config_enable: '0',
  };
}
```

### 3.4 图片消息（block_type=10052）

```ts
function buildImageBlock(text: string, imageUrl: string) {
  return {
    block_type: 10052,
    content: {
      attachment_block: {
        attachments: [{
          type: 1,
          identifier: uuid(),
          image: {
            name: text || 'image.png',
            uri: '',
            image_ori: {
              url: imageUrl,          // ← 必须外部可访问
              width: 0,
              height: 0,
              format: 'png',
              url_formats: {},
            },
          },
          parse_state: 0,
          review_state: 1,
          upload_status: 1,
          progress: 100,
          src: '',
        }],
      },
      pc_event_block: '',
    },
    block_id: uuid(),
    parent_id: '',
    meta_info: [],
    append_fields: [],
  };
}
```

> ⚠️ **`image_ori.url` 必须是豆包服务端能访问到的 URL**。这就是为什么 `capabilities.constraints.imageNeedsRemoteUrl = true`。
>
> ⚠️ **发送图片时强制 `agent_mode = 2`**（实测：即使是普通对话会话，图片请求也必须走 agent 模板）。

### 3.5 option 字段（固定值）

```ts
function buildOption(agentMode: 1 | 2) {
  const now = Date.now();
  return {
    send_message_scene: '',
    create_time_ms: now,
    collect_id: '',
    is_audio: false,
    answer_with_suggest: false,
    agent_mode: agentMode,
    tts_switch: false,
    need_deep_think: 0,
    click_clear_context: false,
    from_suggest: false,
    is_regen: false,
    is_replace: false,
    is_from_click_option: false,
    is_from_click_softlink: false,
    disable_sse_cache: false,
    select_text_action: '',
    is_select_text: false,
    resend_for_regen: false,
    scene_type: 0,
    unique_key: uuid(),
    start_seq: 0,
    need_create_conversation: false,
    regen_query_id: [],
    edit_query_id: [],
    regen_instruction: '',
    no_replace_for_regen: false,
    message_from: 0,
    shared_app_name: '',
    shared_app_id: '',
    sse_recv_event_options: { support_chunk_delta: true },
    support_lazy_fetch_stream: true,
    is_ai_playground: false,
    is_old_user: true,
    general_task_param: GENERAL_TASK_PARAM,
    recovery_option: {
      is_recovery: false,
      req_create_time_sec: Math.floor(now / 1000),
      append_sse_event_scene: 0,
    },
    message_storage_type: 0,
    related_deleted_message_ids: {},
    connector_info_list: [],
    model_config: {
      model_item_key: '0',
      model_extra_params: {},
      reasoning_effort: 5,
    },
    aggregate_params: {
      mention_skill_list: '[]',
      mention_plugin_list: '[]',
      mention_ext: '[{}]',
      conversation_mode: '',
      mode_id: '1',
      model_item_key: '0',
      agent_mode: String(agentMode),
      reasoning_effort: '5',
      provider_id: '',
    },
  };
}
```

### 3.6 ⚠️ 双重序列化的坑（最容易犯的错）

**根因**：注入 JS 里 `body` 必须是一个 **JSON 字符串**，不能是 JS 对象。

```ts
// ❌ 错误写法
const js = `
  const body = ${JSON.stringify(payload)};   // ← 生成了 JS 对象字面量
  fetch(url, { method: 'POST', body });
`;
// 结果：fetch 把对象 toString 成 "[object Object]" 发出去
// 服务端解析失败 → 返回错误码 710020202
```

```ts
// ✅ 正确写法：双重序列化
const bodyAsJsStringLiteral = JSON.stringify(JSON.stringify(payload));
const js = `
  const body = ${bodyAsJsStringLiteral};     // ← 生成的是字符串字面量
  fetch(url, { method: 'POST', body });
`;
```

**原理**：
- 内层 `JSON.stringify(payload)` → 生成 JSON 文本
- 外层 `JSON.stringify(...)` → 把这段文本包装成**合法的 JS 字符串字面量**（带引号、转义）

> 📌 **这是本项目最容易复现的 bug**。原项目为此排查了很久，最终定位到序列化问题（**与签名/风控无关**）。必须写单元测试锁定。

---

## 4. 注入 JS 结构

### 4.1 整体骨架

```ts
export function buildInjectJs(params: {
  urlTemplate: string;
  bodyJsonString: string;
  maxMs: number;
}): string {
  return `
(() => {
  // ① 结果槽：Python/Node 侧轮询这个变量
  window.__bridge_res__ = null;

  // ② 用 Promise 包裹整个异步流程
  const __p = new Promise((resolve) => {
    const MAX_MS = ${params.maxMs};
    const started = Date.now();
    let web_id = '';
    let web_tab_id = '';
    // ... 提取动态参数
    const url = ${JSON.stringify(params.urlTemplate)}
      .replace('__WEB_ID__', web_id)
      .replace('__WEB_TAB_ID__', web_tab_id);
    const body = ${params.bodyJsonString};   // ← 字符串，不是对象

    const candidates = [];    // 文本增量候选
    const events = [];        // 事件日志（诊断用）
    let ackMeta = null;       // 会话游标
    let actualUrl = '';
    let briefReply = '';      // SSE_REPLY_END 的 brief 字段（兜底）

    const finish = (ok, reason) => { /* ... */ };

    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body,
    }).then(async (r) => { /* ... 解析 SSE ... */ })
      .catch(e => finish(false, 'fetch_err ' + e.message));

    setTimeout(() => finish(candidates.length > 0 || briefReply.length > 0, 'timeout'), MAX_MS + 2000);
  });

  // ③ 结果挂到 window，立即返回（不 await）
  __p.then(v => { window.__bridge_res__ = v; })
     .catch(e => { window.__bridge_res__ = { ok: false, reason: 'js_err ' + String(e).slice(0, 300) }; });

  return 'started';
})()
`;
}
```

### 4.2 ⚠️ 为什么不用 awaitPromise

```ts
// ❌ 错误：await 长 Promise
await transport.evaluate(js, { awaitPromise: true });
// 豆包回复可能耗时 60s+，CDP 会报 "Promise was collected"
```

```ts
// ✅ 正确：立即返回 + 轮询结果槽
const result = await transport.evaluateDetached(js, '__bridge_res__', { timeoutMs: 240_000 });
```

**机制**：
1. `Runtime.evaluate` 立即返回 `'started'`（不是 Promise）
2. 异步结果写入 `window.__bridge_res__`
3. Node 侧每 300ms 通过 `Runtime.evaluate('window.__bridge_res__')` 轮询
4. 非 `null` 即为结果（JSON 字符串）

---

## 5. SSE 解析

### 5.1 事件类型

| 事件 | 内容 | 用途 |
|---|---|---|
| `STREAM_CHUNK` | 文本增量（在 `patch_op[].patch_value.tts_content`） | **主要文本来源** |
| `CHUNK_DELTA` | 文本增量（在 `text` 字段） | 补充来源 |
| `STREAM_MSG_NOTIFY` | 完整消息块 | 补充来源 |
| `SSE_ACK` | 游标确认 | **游标来源** |
| `FULL_MSG_NOTIFY` | 完整消息 + 游标 | 游标来源 |
| `SSE_REPLY_END` | 结束，含 `msg_finish_attr.brief` | 兜底文本 |

### 5.2 解析规则（含三个已踩过的坑）

```ts
/**
 * SSE 解析器
 *
 * ⚠️ 三个必须遵守的规则（都来自实际 debug）：
 *
 * ① STREAM_CHUNK 只取 tts_content，不取 text_block.text
 *    同一事件里两者内容相同，都提取会产生双份候选，干扰去重合并
 *
 * ② merged 必须在 finish() 内部计算，不能在 fetch 之前
 *    candidates 是异步填充的，提前 reduce 只会得到空串 → 恒取 brief（服务端截断摘要）
 *
 * ③ 需要重叠去重（mergeTail）
 *    STREAM_CHUNK 与 CHUNK_DELTA 常携带相同/重叠的增量文本，直接拼接会重复
 */
export function buildSseParserJs(): string {
  return `
    const candidates = [];
    const events = [];
    let ackMeta = null;
    let briefReply = '';
    let actualUrl = '';

    /**
     * 重叠去重合并：把 t 追加到 acc，但裁掉与 acc 尾部重叠的前缀。
     * 只有当重叠长度 >= 4 才认为真重叠（避免误吞正常的重复字符）。
     */
    const mergeTail = (acc, t) => {
      if (!t) return acc;
      if (acc.endsWith(t)) return acc;
      const n = Math.min(acc.length, t.length);
      let max = 0;
      for (let k = 1; k <= n; k++) {
        if (acc.endsWith(t.slice(0, k))) max = k;
      }
      return (max >= 4) ? acc + t.slice(max) : acc + t;
    };

    const finish = (ok, reason) => {
      // ⚠️ 规则②：必须在解析完成后计算
      const merged = candidates.reduce(mergeTail, '');
      resolve(JSON.stringify({
        ok, reason,
        reply: (merged || briefReply || '').trim(),
        web_id, used_url: url.slice(0, 180),
        actual_url: actualUrl.slice(0, 700),
        ack_meta: ackMeta,
        events: events.slice(0, 60),
      }));
    };

    const pump = () => {
      reader.read().then(({ value, done }) => {
        if (done || Date.now() - started > MAX_MS) {
          finish(candidates.length > 0 || briefReply.length > 0, 'stream_end');
          return;
        }
        buf += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buf.indexOf('\\n\\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = (block.match(/^event: (.+)$/m) || [])[1] || '';
          const data = (block.match(/^data: (.+)$/m) || [])[1] || '';

          if (ev === 'STREAM_CHUNK' && data) {
            try {
              const j = JSON.parse(data);
              // ⚠️ 规则①：只取 tts_content
              const tts = (j.patch_op || [])
                .map(p => p.patch_value && p.patch_value.tts_content)
                .filter(t => typeof t === 'string' && t.length > 0)
                .join('');
              if (tts) candidates.push(tts);
            } catch (_) {}
          } else if (ev === 'CHUNK_DELTA' && data) {
            try {
              const j = JSON.parse(data);
              if (typeof j.text === 'string') candidates.push(j.text);
            } catch (_) {}
          } else if (ev === 'STREAM_MSG_NOTIFY' && data) {
            try {
              const j = JSON.parse(data);
              const blocks = (j.content && j.content.content_block)
                || (j.data && j.data.content && j.data.content.content_block)
                || [];
              for (const b of blocks) {
                const t = b.content && b.content.text_block && b.content.text_block.text;
                if (typeof t === 'string') candidates.push(t);
              }
            } catch (_) {}
          } else if (ev === 'SSE_ACK' || ev === 'FULL_MSG_NOTIFY' || ev === 'SSE_REPLY_END') {
            events.push(ev + (data ? '|' + data.slice(0, 400) : ''));

            if (data && ev === 'SSE_REPLY_END') {
              try {
                const j = JSON.parse(data);
                const fin = j.msg_finish_attr || (j.data && j.data.msg_finish_attr);
                if (fin && fin.brief) briefReply = fin.brief;
              } catch (_) {}
            }

            if (data && (ev === 'SSE_ACK' || ev === 'FULL_MSG_NOTIFY')) {
              try {
                const j = JSON.parse(data);
                const acm = j.ack_client_meta || (j.data && j.data.ack_client_meta);
                const ql = j.query_list || (j.data && j.data.query_list);
                const q0 = Array.isArray(ql) && ql.length ? ql[0] : null;
                if (acm && q0) {
                  ackMeta = {
                    last_section_id: acm.section_id || '',
                    last_message_index: q0.message_index,
                    message_id: q0.message_id || q0.question_id || '',
                  };
                }
              } catch (_) {}
            }
          } else if (ev) {
            events.push(ev + (data ? '|' + data.slice(0, 120) : ''));
          }
        }
        pump();
      }).catch(e => finish(candidates.length > 0 || briefReply.length > 0, 'stream_err ' + e.message));
    };
    pump();
  `;
}
```

### 5.3 坑的详解

#### 坑 ①：`tts_content` 是唯一全程覆盖的字段

| 字段 | 覆盖范围 |
|---|---|
| `patch_op[].patch_value.text_block.text` | **只覆盖前半段** |
| `CHUNK_DELTA.text` | **只覆盖后半段** |
| `patch_op[].patch_value.tts_content` | **全程覆盖** |

段落间的内容**只存在于 `tts_content`**。若只取 `text_block.text`，中间段落会缺失。

但同一 `STREAM_CHUNK` 事件里 `text_block.text` 与 `tts_content` **内容相同**——两者都取会产生双份候选，干扰去重。

**结论：只取 `tts_content`。**

#### 坑 ②：`merged` 的计算位置

```ts
// ❌ 错误：在 fetch 之前同步执行
const merged = candidates.reduce(mergeTail, '');   // candidates 此时是空数组！
fetch(url, ...).then(...)
// 结果：merged 恒为空串 → reply 永远取 briefReply（服务端截断摘要，中间有省略）
```

```ts
// ✅ 正确：在 finish() 内部，解析完成后计算
const finish = (ok, reason) => {
  const merged = candidates.reduce(mergeTail, '');   // ← 此时 candidates 已填充
  resolve(JSON.stringify({ reply: merged || briefReply, ... }));
};
```

判定条件也要相应改为 `candidates.length > 0 || briefReply.length > 0`。

#### 坑 ③：重叠去重

`STREAM_CHUNK` 和 `CHUNK_DELTA` 可能携带重叠文本：

```
CHUNK_DELTA: "你好，我是"
STREAM_CHUNK: "我是豆包"        ← 与 acc 尾部重叠 "我是"
```

若直接拼接：`"你好，我是我是豆包"`

`mergeTail` 用**最长公共后缀**判断（阈值 4 字符，避免误吞正常的重复字符）：

```
acc = "你好，我是"
t   = "我是豆包"
→ 最长公共后缀 = "我是"（长度 2 < 4）→ 不裁剪 → "你好，我是我是豆包"  ❌
```

> ⚠️ **阈值 4 的取舍**：阈值 2 能处理上面的情况，但也可能误吞正常的重复（如 "哈哈" 连续）。原脚本用 4 是保守选择。这个值应该**做成可配置**并在实测中调优。

### 5.4 回复文本的优先级

```ts
/**
 * 优先级：
 *   1. merged（拼接的增量，最完整）
 *   2. briefReply（SSE_REPLY_END 的 brief 摘要，服务端可能截断）
 *
 * ⚠️ brief 是服务端的**截断摘要**，中间段落有省略。
 *    只有当 merged 完全为空（说明 SSE 解析全失败）才用它兜底。
 */
const reply = (merged || briefReply || '').trim();
```

---

## 6. 会话游标

### 6.1 游标的作用

多轮上下文依赖游标：

```ts
// 每次注入时带上上次的游标
body.client_meta.last_section_id = cursor.lastSectionId;
body.client_meta.last_message_index = cursor.lastMessageIndex;
```

**若不带游标**：服务端从"最新位置"定位，多轮上下文会错乱。

### 6.2 游标来源

从 `SSE_ACK` / `FULL_MSG_NOTIFY` 事件解析：

```ts
{
  ack_client_meta: { section_id: "38444077470486018" },
  query_list: [{ message_index: 86, message_id: "..." }]
}
```

### 6.3 游标更新时机

```ts
// DoubaoAdapter.send() 内
const result = await this.transport.evaluateDetached(...);

if (result.ack_meta) {
  this.updateCursor({
    lastSectionId: result.ack_meta.last_section_id || this.binding.cursor.lastSectionId,
    lastMessageIndex: result.ack_meta.last_message_index ?? this.binding.cursor.lastMessageIndex,
  });
  // updateCursor 会触发 AdapterContext.onCursorChanged → StateStore 落盘
}
```

### 6.4 首次启动的游标

**首次绑定会话时，游标为空**。此时服务端从最新位置定位——**这会丢失会话原有的上下文**（豆包会认为你在开新对话）。

两个选择：

| 方案 | 行为 | 适用 |
|---|---|---|
| **A. 空游标**（默认） | 从最新位置开始，旧上下文丢失 | 干净的开始 |
| **B. 预置游标** | 配置里手工填 `lastSectionId` / `lastMessageIndex` | 从现有会话继续 |

**v1 用 A**，控制台允许用户手工填 B（配置里的 `cursor` 字段）。

> 💡 **恢复现有会话上下文的方法**：在豆包的**会话列表**里找到目标会话，发一条消息，然后从 CDP 抓 `SSE_ACK` 拿到游标，填进配置。控制台可以提供辅助工具（v2）。

---

## 7. DoubaoAdapter 实现

### 7.1 类结构

```ts
export class DoubaoAdapter extends BaseAdapter {
  readonly kind = 'doubao' as const;
  readonly capabilities = DOUBAO_CAPABILITIES;

  private transport: CdpTransport;
  private config: DoubaoConfig;
  private dynamicParams: { web_id: string; web_tab_id: string } | null = null;

  constructor(config: DoubaoConfig, ctx: AdapterContext) {
    super(ctx);
    this.config = { ...DOUBAO_DEFAULTS, ...config };
    this.transport = new CdpTransport({
      port: this.config.cdpPort,
      matchTarget: matchChatPage,
      reconnectDelayMs: 3000,
    }, {
      logger: ctx.logger,
      onDisconnected: (reason) => {
        this.connected = false;
        this.setHealth({ status: 'degraded', connected: false, detail: reason });
        this.emit('disconnected', reason);
      },
      onReconnected: () => {
        this.connected = true;
        this.setHealth({ status: 'healthy', connected: true, detail: undefined });
        this.emit('recovered');
      },
    });
  }

  async validateConfig(config: unknown): Promise<void> {
    const c = config as Partial<DoubaoConfig>;

    if (c.cdpPort !== undefined) {
      if (!Number.isInteger(c.cdpPort) || c.cdpPort < 1024 || c.cdpPort > 65535) {
        throw new AdapterError('CONFIG_INVALID',
          `CDP 端口必须是 1024-65535 之间的整数，当前 ${c.cdpPort}`, this.kind, false);
      }
    }

    if (c.conversationId !== undefined) {
      if (typeof c.conversationId !== 'string' || !/^\d+$/.test(c.conversationId)) {
        throw new AdapterError('CONFIG_INVALID',
          `会话 ID 必须是纯数字字符串，当前 ${c.conversationId}`, this.kind, false);
      }
    }

    if (c.agentMode !== undefined && c.agentMode !== 1 && c.agentMode !== 2) {
      throw new AdapterError('CONFIG_INVALID',
        `agentMode 只能是 1 或 2，当前 ${c.agentMode}`, this.kind, false);
    }
  }

  async connect(): Promise<void> {
    // ① 检查端口是否在监听
    const portOpen = await checkPortOpen('127.0.0.1', this.config.cdpPort);
    if (!portOpen) {
      throw new AdapterError('CLIENT_NOT_RUNNING',
        `豆包调试端口 ${this.config.cdpPort} 未监听。\n`
        + `请确认豆包 PC 客户端以 --remote-debugging-port=${this.config.cdpPort} 启动。\n`
        + `启动命令示例：\n`
        + `  & "D:\\doubao\\app\\Doubao.exe" --remote-debugging-port=${this.config.cdpPort}`,
        this.kind, false);
    }

    // ② 建立 CDP 连接
    await this.transport.open();

    // ③ 提取动态参数
    this.dynamicParams = await this.resolveDynamicParams();

    // ④ 绑定会话
    if (!this.exportBinding()) {
      await this.importBinding({
        sessionId: this.config.conversationId,
        boundAt: new Date(),
        cursor: this.config.cursor ?? { lastSectionId: '', lastMessageIndex: null },
      });
    }

    this.connected = true;
    this.setHealth({ status: 'healthy', connected: true, lastSuccessAt: new Date() });
    this.emit('connected');
    this.logger.info(`[豆包] 已连接 CDP ${this.config.cdpPort}，会话 ${this.config.conversationId}`);
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    await this.transport.close();
    this.setHealth({ status: 'unreachable', connected: false });
    this.emit('disconnected', '主动断开');
  }

  async send(input: AdapterInput, opts?: SendOptions): Promise<AdapterReply> {
    if (!this.connected) {
      throw new AdapterError('NOT_CONNECTED', '豆包适配器未连接', this.kind, true);
    }
    if (input.kind !== 'text') {
      throw new AdapterError('CAPABILITY_UNSUPPORTED',
        `豆包适配器 v1 只支持文本输入，收到 ${input.kind}`, this.kind, false);
    }

    const started = Date.now();
    const sessionId = opts?.sessionId ?? this.bindingSessionId();
    const timeoutMs = opts?.timeoutMs ?? this.config.replyTimeoutMs ?? 240_000;

    // ① 构造请求体
    const payload = this.buildPayload(input.text, sessionId);

    // ② 构造注入 JS
    const js = buildInjectJs({
      urlTemplate: this.buildUrlTemplate(),
      bodyJsonString: JSON.stringify(JSON.stringify(payload)),   // ⚠️ 双重序列化
      maxMs: timeoutMs - 5000,
    });

    // ③ 注入 + 轮询
    let result: DoubaoRawResult;
    try {
      result = await this.transport.evaluateDetached<DoubaoRawResult>(
        js, '__bridge_res__', { timeoutMs, pollIntervalMs: 300, signal: opts?.signal }
      );
    } catch (err) {
      if (opts?.signal?.aborted) {
        throw new AdapterError('SEND_ABORTED', '发送被中断', this.kind, false);
      }
      throw err;
    }

    // ④ 校验结果
    if (!result?.ok) {
      throw new AdapterError('SEND_FAILED',
        `豆包请求失败: ${result?.reason ?? '未知'}\n`
        + `actual_url: ${result?.actual_url ?? ''}\n`
        + `events: ${JSON.stringify(result?.events ?? []).slice(0, 500)}`,
        this.kind, false);
    }

    const replyText = (result.reply ?? '').trim();
    if (!replyText) {
      // 空回复通常是客户端忙或会话状态异常，可重试
      throw new AdapterError('EMPTY_REPLY',
        `豆包未返回文本。events: ${JSON.stringify(result.events ?? []).slice(0, 500)}`,
        this.kind, true);
    }

    // ⑤ 更新游标
    if (result.ack_meta) {
      this.updateCursor({
        lastSectionId: result.ack_meta.last_section_id || this.cursorValue('lastSectionId') || '',
        lastMessageIndex: result.ack_meta.last_message_index ?? this.cursorValue('lastMessageIndex'),
      });
    }

    this.setHealth({ status: 'healthy', connected: true, lastSuccessAt: new Date() });

    return {
      parts: [{ kind: 'text', text: replyText, format: 'markdown' }],
      durationMs: Date.now() - started,
      raw: { reason: result.reason, events: result.events },
    };
  }

  async listSessions(): Promise<SessionInfo[]> {
    // v1 不支持：会话列表存于 IndexedDB，协议未打通
    throw new AdapterError('CAPABILITY_UNSUPPORTED',
      '豆包适配器 v1 不支持列出会话（会话列表需读取客户端 IndexedDB，尚未实现）',
      this.kind, false);
  }

  async newSession(opts?: NewSessionOptions): Promise<SessionInfo> {
    throw new AdapterError('CAPABILITY_UNSUPPORTED',
      '豆包适配器 v1 不支持新建会话（需协议探索）', this.kind, false);
  }
}
```

### 7.2 请求体构造

```ts
private buildPayload(text: string, conversationId: string): DoubaoRequestBody {
  const cursor = this.exportBinding()?.cursor ?? {};

  // ⚠️ 图片消息强制 mode=2（v1 未启用图片，此处保留逻辑）
  const mode = this.config.agentMode;

  return {
    client_meta: {
      conversation_id: conversationId,
      bot_id: this.config.botId,
      last_section_id: (cursor.lastSectionId as string) ?? '',
      last_message_index: (cursor.lastMessageIndex as number | null) ?? null,
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    messages: [{
      local_message_id: uuid(),
      content_block: [buildTextBlock(text)],
      message_status: 0,
    }],
    option: buildOption(mode),
    user_context: [],
    ext: mode === 2 ? buildAgentExt() : buildTextExt(),
  };
}

private buildUrlTemplate(): string {
  return CHAT_URL_TEMPLATE
    .replace('{device_id}', this.config.deviceId)
    .replace('{fp}', this.config.fp)
    .replace('{tea_uuid}', this.config.teaUuid)
    .replace('{runtime_version}', this.config.runtimeVersion)
    .replace('{pc_version}', this.config.pcVersion)
    .replace('{pc_version}', this.config.pcVersion)
    .replace('{web_id}', '__WEB_ID__')            // 占位，页面侧替换
    .replace('{web_tab_id}', '__WEB_TAB_ID__');
}
```

### 7.3 类型定义

```ts
interface DoubaoRawResult {
  ok: boolean;
  reason: string;                // 'stream_end' | 'timeout' | 'http 400 ...' | 'fetch_err ...'
  reply: string;
  web_id: string;
  used_url: string;
  actual_url: string;
  actual_has_ms: boolean;
  actual_has_bogus: boolean;
  ack_meta: {
    last_section_id: string;
    last_message_index: number;
    message_id: string;
  } | null;
  events: string[];
}
```

---

## 8. 会话发现（v2 预留）

### 8.1 会话列表存在哪

豆包的会话列表存于 **IndexedDB**：

```
数据库：DoubaoPC_<hash>
表：conversationListDataSnapshots
```

### 8.2 会话判别字段

```ts
interface DoubaoConversationMeta {
  conversation_id: string;
  conversation_type: number;     // 恒为 3（bot 会话）
  update_time: number;           // 排序依据
  extra: {
    mode_id: number;             // ★ 1 = 普通对话，3 = 豆包工作 agent
    agent_task_param?: string;   // 工作会话才有：JSON 含 workspace/sandbox_id/runtime_type=2
  };
}
```

> ⚠️ **两种会话的 `conversation_type` 都是 3**，只能靠 `extra.mode_id` 判别。
>
> ⚠️ **`/im/*` 系列接口在本机返回 `712012002 不支持编码类型`**（请求体需专用编码），页面内普通 `fetch` 不可用。所以会话信息**只能**从 IndexedDB 或 Network 捕获获取。

### 8.3 v2 实现思路

```ts
async listSessions(): Promise<SessionInfo[]> {
  const js = `
  (async () => {
    const dbs = await indexedDB.databases();
    const target = dbs.find(d => d.name && d.name.startsWith('DoubaoPC_'));
    if (!target) return JSON.stringify({ ok: false, reason: 'no_db' });

    const db = await new Promise((res, rej) => {
      const req = indexedDB.open(target.name);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });

    const storeNames = [...db.objectStoreNames].filter(n => n.includes('conversationList'));
    if (!storeNames.length) return JSON.stringify({ ok: false, reason: 'no_store' });

    const tx = db.transaction(storeNames, 'readonly');
    const store = tx.objectStore(storeNames[0]);
    const all = await new Promise((res, rej) => {
      const req = store.getAll();
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });

    return JSON.stringify({ ok: true, data: all });
  })()
  `;

  const raw = await this.transport.evaluate<string>(js, { awaitPromise: true, timeoutMs: 15_000 });
  // ... 解析并映射到 SessionInfo[]
}
```

**映射规则**：

```ts
function toSessionInfo(meta: DoubaoConversationMeta): SessionInfo {
  const modeId = meta.extra?.mode_id;
  return {
    id: meta.conversation_id,
    title: (meta as any).name ?? (meta as any).title,
    lastActiveAt: meta.update_time ? new Date(meta.update_time * 1000) : undefined,
    mode: modeId === 3 ? '工作' : modeId === 1 ? '对话' : `未知(${modeId})`,
    meta: { modeId, hasAgentTaskParam: Boolean(meta.extra?.agent_task_param) },
  };
}
```

---

## 9. 图片链路（v1 未启用，记录探索方向）

### 9.1 现状

| 方向 | 状态 |
|---|---|
| **接收图片**（用户发给豆包） | ⏳ 格式未确认 |
| **发送图片**（豆包生成图回发） | ⏳ 未接线（但上传能力已就位） |

### 9.2 接收图片的探索路径

**问题**：用户发图的请求走客户端 **native / worker 层**，CDP 页面 Network 域**抓不到上传**。

**已确认的**：`payload` 里的图片消息结构含 `block_type: 10052`、`attachment_block.attachments[].image.image_ori.url`。

**待确认的**：客户端**自己**发图时的 `content_block` 完整结构。

**探索路径**（记录自交接文档）：

1. 从 `samantha-web` IndexedDB 找发送请求缓存：
   - `default-chat-im-protocol-store`
   - `input-engine-draft:v3`（`input.attachments` 单元）
2. 或对 **service_worker / background target** 开 `Network.enable`，再让用户发一张图，捕获真实请求体

**已有线索**：`archive-开发期脚本/postdata_capture.jsonl` 与 `watch_conv_capture.log` 记录了捕获的真实 `chat/completion` 请求体。

### 9.3 发送图片（豆包生成的图）

`upload_image` 能力在原 Python 脚本里已就位：

```ts
// 伪代码
async function uploadAndGetUrl(file: Buffer, mime: string): Promise<string> {
  // ① 上传到 AUN storage
  const objectKey = `doubao/${sha256(file).slice(0, 16)}_${filename}`;
  await client.storage.lowlevel.putObject({
    objectKey,
    content: file,                     // Uint8Array，不是 base64
    contentType: mime,
    isPublic: false,
    overwrite: true,
  });

  // ② 生成下载票据
  const ticket = await client.storage.lowlevel.createDownloadTicket({ objectKey });
  return ticket.download_url as string;
}
```

**待打通的是识别豆包输出里的图片**：需要解析 SSE 流中图片相关的事件/字段。

---

## 10. 错误码映射

| 现象 | 错误码 | retryable | 处理建议 |
|---|---|---|---|
| 端口未监听 | `CLIENT_NOT_RUNNING` | ❌ | 提示用户启动客户端（附命令） |
| 找不到 chat target | `CDP_TARGET_NOT_FOUND` | ✅ | 页面可能在加载，重试 3 次 |
| CDP WS 断开 | `NOT_CONNECTED` | ✅ | 自动重连 |
| HTTP 710020202 | `SEND_FAILED` | ❌ | **body 序列化问题**，检查双重序列化 |
| HTTP 4xx/5xx | `SEND_FAILED` | ⚠️ | 按状态码判断 |
| SSE 解析全失败 | `EMPTY_REPLY` | ✅ | 可能是客户端忙 |
| 轮询超时 | `SEND_TIMEOUT` | ❌ | **不重试**（防重复注入） |
| signal 中断 | `SEND_ABORTED` | ❌ | 主动中断 |

> ⚠️ **`710020202` 是本项目的标志性错误**：`common invalid param`。原项目排查了很久，最终定位为 **body 序列化问题**（JS 对象被 toString 成 `"[object Object]"`），**与签名/风控无关**。遇到这个错误第一反应应该是检查双重序列化。

---

## 11. 测试要点

### 11.1 必须有的测试

| 测试项 | 方法 |
|---|---|
| **双重序列化** | 断言生成的 JS 里 body 是字符串字面量（`typeof body === 'string'`），不是对象 |
| **merged 计算位置** | 断言 `finish()` 内的 merged 非空（模拟多个 candidates） |
| **只取 tts_content** | 喂一个同时含 `text_block.text` 和 `tts_content` 的事件，断言只产生一个候选 |
| **mergeTail 去重** | 表驱动测试重叠/不重叠/完全包含三种情况 |
| **游标解析** | 喂真实 `SSE_ACK` 报文，断言解析出游标 |
| **游标不倒退** | 新游标为空时保留旧值 |
| **brief 兜底** | candidates 为空时用 briefReply |
| **超时不重试** | 断言 `SEND_TIMEOUT` 的 `retryable: false` |
| **evaluateDetached** | mock 60s 任务，断言不触发 "Promise was collected" |
| **target 匹配** | 构造多个 page target，断言选中 `/chat/\d+` 的那个 |
| **动态参数降级** | 提取失败时用兜底值并记 warn |

### 11.2 集成测试（需要真实客户端）

| 测试项 | 方法 |
|---|---|
| 短回复闭环 | 发"1+1"，断言回复含"2" |
| 长回复完整性 | 发"写一篇 400 字作文"，断言 4 段齐全无缺段 |
| 无重复拼接 | 断言回复里没有重复段落 |
| 多轮上下文 | 连发 3 条相关消息，断言第 3 条能引用前文 |
| 游标递增 | 断言每次 send 后 `lastMessageIndex` 递增 |
| 中断恢复 | 注入过程中 kill 连接，断言重连后能继续 |

---

## 相关文档

- [03-适配器接口规范](./03-适配器接口规范.md) —— Adapter 接口定义
- [05-Qwen适配器](./05-Qwen适配器.md) —— 同为 CDP，但用 tRPC
- [08-消息类型映射](./08-消息类型映射.md) —— payload 归一化
- [11-部署与运维](./11-部署与运维.md) —— 客户端启动方式与端口管理

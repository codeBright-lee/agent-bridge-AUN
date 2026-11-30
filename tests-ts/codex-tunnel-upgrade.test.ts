import assert from "node:assert/strict";
import test from "node:test";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

for (const busy of ["原生运行", "等待用户", "排队消息", "活动目标"] as const) test(`升级不把${busy}误当成无输出已完成`, async t => {
  const plugin = new CodexTunnelPlugin();
  let idle = false, settled = false;
  const methods: string[] = [];
  (plugin as any).bindings = [{ threadId: "bound-thread" }, { threadId: "bound-thread" }];
  (plugin as any).client = {
    connected: () => true,
    request: async (method: string, params: any) => {
      methods.push(method); assert.equal(params.threadId, "bound-thread");
      if (method === "thread/read") return { thread: { id: params.threadId, status: { type: !idle && ["原生运行", "等待用户"].includes(busy) ? "active" : "idle" } } };
      assert.equal(method, "thread/queue/list");
      return { data: !idle && busy === "排队消息" ? [{ id: "queued" }] : [] };
    },
    goalStatus: async () => !idle && busy === "活动目标" ? "active" : "none",
  };
  assert.equal(typeof (plugin as any).waitForPendingMessages, "function", "升级必须核对原生状态");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const waiting = (plugin as any).waitForPendingMessages("codex-tunnel", controller.signal).then(() => { settled = true; });
  try {
    await flush(); t.mock.timers.tick(10 * 60_000); await flush();
    assert.equal(settled, false, "没有流式输出也不能判断任务完成");
    idle = true; t.mock.timers.tick(1500); await waiting;
    assert.equal(settled, true);
    assert.ok(methods.every(method => ["thread/read", "thread/queue/list"].includes(method)), "升级探测只能读取原生状态");
  } finally { controller.abort(); t.mock.timers.reset(); await waiting.catch(() => undefined); }
});

for (const reason of ["断线", "未知线程状态", "未知目标状态", "查询失败"] as const) test(`升级遇到${reason}保留原实例并报告状态未确认`, async () => {
  const plugin = new CodexTunnelPlugin();
  (plugin as any).bindings = [{ threadId: "bound-thread" }];
  (plugin as any).client = {
    connected: () => reason !== "断线",
    request: async (method: string) => {
      if (reason === "查询失败") throw new Error("原生查询失败");
      return method === "thread/read" ? { thread: { id: "bound-thread", status: { type: reason === "未知线程状态" ? "unknown" : "idle" } } } : { data: [] };
    },
    goalStatus: async () => reason === "未知目标状态" ? "unknown" : "none",
  };
  assert.equal(typeof (plugin as any).waitForPendingMessages, "function");
  await assert.rejects((plugin as any).waitForPendingMessages("codex-tunnel", new AbortController().signal));
  assert.ok((plugin as any).client, "失败不能关闭原连接");
});

for (const reason of ["已结束", "仍运行", "无轮次", "未知轮次", "身份变化"] as const) test(`升级核验系统错误线程：${reason}`, async () => {
  const plugin = new CodexTunnelPlugin();
  const reads: boolean[] = [];
  (plugin as any).bindings = [{ threadId: "failed-thread" }];
  (plugin as any).client = {
    connected: () => true,
    request: async (method: string, params: any) => {
      if (method === "thread/queue/list") return { data: [] };
      assert.equal(method, "thread/read"); reads.push(params.includeTurns);
      return { thread: { id: params.includeTurns && reason === "身份变化" ? "another-thread" : "failed-thread", status: { type: "systemError" },
        ...(params.includeTurns ? { turns: reason === "无轮次" ? [] : [{ id: "old", status: "completed" }, { id: "last", status: reason === "仍运行" ? "inProgress" : reason === "未知轮次" ? "unknown" : "failed" }] } : {}) } };
    },
    goalStatus: async () => "none",
  };
  const waiting = plugin.waitForPendingMessages("codex-tunnel", new AbortController().signal);
  if (reason === "已结束") { await waiting; assert.ok(reads.includes(true), "系统错误不能仅凭线程状态放行"); }
  else await assert.rejects(waiting, /未确认|暂缓升级/);
  assert.ok((plugin as any).client, "不得关闭原生连接或重发任务");
});

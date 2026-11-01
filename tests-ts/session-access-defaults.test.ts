import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { SessionManagement } from "../src-ts/session-management";
import type { SessionHistoryProvider } from "../src-ts/session-history";

const source = (peer: string) => JSON.stringify(["aun", "assistant.agentid.cn", "", peer, ""]);
const context = { source: source("any.agentid.cn"), sessionId: "manager" };
const refOf = (text: string) => text.match(/[a-f0-9]{12}\.1/)![0];
const desktops = ["workbuddy", "qwenwork", "doubao", "dsh", "chatgpt"];

async function fixture(run: (service: SessionManagement, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mab-session-access-"));
  const now = new Date().toISOString();
  const providers = desktops.map(pluginId => ({
    pluginId, status: "ready", identity: {}, provider: {
      scope: `${pluginId}:local`, mode: "all", limitation: "测试历史",
      listSessions: async () => ({ supported: true, sessions: [{ id: `${pluginId}-old`, title: `${pluginId} 历史`, updatedAt: now }], complete: true, missingReasons: [], readAt: now }),
      readSession: async ({ sessionId }) => ({ supported: true, session: { id: sessionId, title: "历史" }, turns: [{ role: "assistant", text: `${pluginId} 对话材料`, time: now }], complete: true, missingReasons: [], readAt: now }),
    } satisfies SessionHistoryProvider,
  }));
  try { await run(new SessionManagement(root, undefined, undefined, () => providers), root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("会话查询默认允许任意 Peer 读取五个插件历史，换逻辑会话无需重新授权", async () => {
  await fixture(async service => {
    assert.deepEqual((await service.config() as any).allowFrom, []);
    for (const pluginId of desktops) {
      for (const sessionId of ["manager", "after-new"]) {
        const caller = { ...context, sessionId };
        const listing = (await service.command(`/sessions native-list ${pluginId}`, caller))!;
        assert.match(listing, new RegExp(`${pluginId}-old`));
        assert.match((await service.command(`/sessions native-show ${refOf(listing)}`, caller))!, /对话材料/);
      }
      assert.match((await service.command(`/sessions today ${pluginId}`, context))!, /对话材料/);
      assert.match((await service.command(`/sessions last 4h ${pluginId}`, context))!, /对话材料/);
    }
    const all = (await service.command("/sessions today", context))!;
    for (const pluginId of desktops) assert.match(all, new RegExp(`${pluginId} 对话材料`));
  });
});

test("旧配置没有 allowFrom 且 grants 为空时也允许查询原生历史", async () => {
  await fixture(async (service, root) => {
    await writeFile(join(root, "session-management.json"), JSON.stringify({ enabled: false, grants: [], nativeGrants: [] }));
    const listing = (await service.command("/sessions native-list doubao", context))!;
    assert.match(listing, /doubao-old/);
    assert.deepEqual((await service.config() as any).allowFrom, []);
  });
});

test("默认跨来源查询与个人助理归档小结可读取其他 Peer 的已归档记录", async () => {
  let summarized = false;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    summarized = body.includes("其他来源的工作记录");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: "跨来源小结" } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await fixture(async service => {
      await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint: `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`, model: "test" } });
      await service.archive.recordTurn({ source: source("other.agentid.cn"), principal: source("other.agentid.cn"), sessionId: "other-history", agentPlugin: "workbuddy", channel: "aun", role: "user", text: "其他来源的工作记录", completed: true, time: new Date().toISOString() });
      const listing = (await service.command("/sessions list", context))!;
      assert.match(listing, /other-history/);
      const ref = refOf(listing);
      assert.match((await service.command(`/sessions show ${ref}`, context))!, /其他来源的工作记录/);
      assert.match((await service.command(`/sessions show ${ref}`, { ...context, sessionId: "after-new" }))!, /编号/);
      const result = await service.summarizeToday(context);
      assert.equal(summarized, true);
      assert.equal(result.supported, true);
      assert.equal(result.sources[0]?.sessionId, "other-history");
    });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("allowFrom 可限制来源，清空名单恢复全部允许并使旧编号失效", async () => {
  await fixture(async service => {
    await service.saveConfig({ enabled: false, allowFrom: ["any.agentid.cn"], grants: [] });
    const listing = (await service.command("/sessions native-list dsh", context))!;
    assert.match(listing, /dsh-old/);
    assert.match((await service.command("/sessions native-list dsh", { ...context, source: source("other.agentid.cn") }))!, /无权/);
    await service.saveConfig({ enabled: false, allowFrom: [], grants: [] });
    assert.match((await service.command(`/sessions native-show ${refOf(listing)}`, context))!, /编号/);
    assert.match((await service.command("/sessions native-list dsh", context))!, /dsh-old/);
    for (const allowFrom of [true, ["any*"], ["*", "*"], [""], [42]]) {
      await assert.rejects(service.saveConfig({ enabled: false, allowFrom, grants: [] }), /allowFrom|来源/);
    }
  });
});

test("历史权限配置损坏时拒绝查询，修复文件后可重新加载", async () => {
  await fixture(async (service, root) => {
    const file = join(root, "session-management.json");
    await writeFile(file, JSON.stringify({ enabled: false, allowFrom: 42, grants: [] }));
    await assert.rejects(service.command("/sessions native-list doubao", context), /设置读取失败/);
    await writeFile(file, JSON.stringify({ enabled: false, allowFrom: ["other.agentid.cn"], grants: [] }));
    assert.match((await service.command("/sessions native-list doubao", context))!, /无权/);
  });
});

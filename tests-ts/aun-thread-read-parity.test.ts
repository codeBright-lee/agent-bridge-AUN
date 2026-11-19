import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { AunThreadService } from "../src-ts/plugins/aun/thread-service";
import { AunThreadStore } from "../src-ts/plugins/aun/thread-store";
import { mainTopicId, type ThreadHistoryMessage } from "../src-ts/plugins/aun/thread-types";

const self = "bridge.agentid.cn", peer = "caller.agentid.cn";
const threadId = "thread-1795060523339-0643-0470";

async function fixture() {
  const temporaryRoot = process.env.TMPDIR;
  assert.ok(temporaryRoot, "测试需要当前会话 TMPDIR");
  const root = await mkdtemp(join(temporaryRoot, "aun-thread-read-"));
  const service = new AunThreadService(new AunThreadStore(join(root, "threads.json")), {
    plugin: () => "workbuddy", send: async () => { throw new Error("只读查询不应发送消息"); },
  });
  const makeMessage = (timestamp: number): ThreadHistoryMessage => ({
    msgId: `m-${timestamp}`, timestamp, dir: timestamp % 2 ? "in" : "out", from: peer, to: self,
    time: new Date(timestamp).toISOString(), msgType: "text", content: `消息 ${timestamp}`,
  });
  const record = await service.register({ self, peer, threadId }, { name: "专项话题", message: makeMessage(1) });
  for (let timestamp = 2; timestamp <= 60; timestamp++) await service.append(record, makeMessage(timestamp));
  return { service, close: () => rm(root, { recursive: true, force: true }) };
}

test("AUN 话题读取对齐：历史默认最近五十条，时间上下界均包含边界", async () => {
  const f = await fixture();
  try {
    const recent: any = await f.service.execute(["history", threadId], { self });
    assert.equal(recent.count, 50); assert.equal(recent.total, 60);
    assert.equal(recent.messages[0].timestamp, 11);
    const range: any = await f.service.execute(["history", threadId, "--after", "20", "--before", "22"], { self });
    assert.deepEqual(range.messages.map((entry: ThreadHistoryMessage) => entry.timestamp), [20, 21, 22]);
    const direction: any = await f.service.execute(["history", threadId, "--after", "20", "--before", "22", "--direction", "out"], { self });
    assert.deepEqual(direction.messages.map((entry: ThreadHistoryMessage) => entry.timestamp), [20, 22]);
  } finally { await f.close(); }
});

test("AUN 话题读取对齐：显式主话题返回可复用标识，列表回显排序与过滤", async () => {
  const f = await fixture();
  try {
    const main = mainTopicId(self, peer);
    await f.service.register({ self, peer }, { name: "主线", message: {
      msgId: "main-1", timestamp: 1, dir: "in", from: peer, to: self,
      time: new Date(1).toISOString(), msgType: "text", content: "主线消息",
    } });
    const history: any = await f.service.execute(["history", main], { self });
    assert.equal(history.threadId, main);
    const legacy: any = await f.service.execute(["history", peer], { self });
    assert.equal(legacy.threadId, "");
    const listing: any = await f.service.execute(["list", peer, "--sort", "created", "--status", "pending"], { self });
    assert.equal(listing.sort, "created"); assert.equal(listing.status, "pending");
    assert.equal(listing.selfAid, self); assert.equal(listing.peer, peer);
  } finally { await f.close(); }
});

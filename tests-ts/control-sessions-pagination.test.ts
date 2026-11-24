import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChannelSessions } from "../src-ts/channel-sessions";
import { ControlServer } from "../src-ts/control-server";

test("通道会话接口每页只返回 50 条并按时间倒序，末页和旧接口保持正确", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-pages-"));
  const entries = Array.from({ length: 123 }, (_, index) => {
    const logicalSessionId = randomUUID();
    return { source: `来源-${index}`, logicalSessionId, agentPlugin: "demo", sessionId: `会话-${index}`, updatedAt: new Date(Date.UTC(2026, 10, 24) + index * 1000).toISOString() };
  });
  const file = join(root, "channel-sessions.json");
  const bytes = JSON.stringify({ version: 1, sessions: Object.fromEntries(entries.map(entry => [entry.logicalSessionId, entry])), active: {} });
  await writeFile(file, bytes);
  const sessions = new ChannelSessions(root);
  const server = new ControlServer({ manager: { sessions } as any, host: "127.0.0.1", port: 0 });
  try {
    const address = await server.start();
    const api = async (query: string) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions${query}`);
      assert.equal(response.status, 200);
      return response.json();
    };
    const expected = [...entries].reverse();
    const collected = [];
    for (const [page, count, hasNext] of [[1, 50, true], [2, 50, true], [3, 23, false], [4, 0, false]] as const) {
      const data = await api(`?page=${page}&pageSize=50`);
      assert.equal(data.page, page);
      assert.equal(data.pageSize, 50);
      assert.equal(data.total, 123);
      assert.equal(data.hasNext, hasNext);
      assert.equal(data.sessions.length, count);
      collected.push(...data.sessions);
    }
    assert.deepEqual(collected, expected);
    assert.equal(new Set(collected.map(item => item.logicalSessionId)).size, 123);
    assert.deepEqual((await api("?page=1")).sessions, expected.slice(0, 50));
    assert.deepEqual((await api("?pageSize=50")).sessions, expected.slice(0, 50));
    assert.deepEqual(await api(""), { sessions: expected }, "不传分页参数的已有调用继续返回原结构");
    assert.equal(await readFile(file, "utf8"), bytes, "分页读取不得修改会话状态");
  } finally { await server.stop(); await rm(root, { recursive: true, force: true }); }
});

test("通道会话空页和无效分页参数有明确结果", async () => {
  let reads = 0;
  const server = new ControlServer({ manager: { sessions: { list: async () => { reads++; return []; } } } as any, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const base = `http://127.0.0.1:${address.port}/api/sessions`;
    const response = await fetch(base + "?page=1&pageSize=50");
    assert.deepEqual(await response.json(), { sessions: [], page: 1, pageSize: 50, total: 0, hasNext: false });
    for (const query of ["page=0", "page=-1", "page=1.5", "page=abc", "page=Infinity", "pageSize=0", "pageSize=101", "pageSize=2.5"]) {
      const invalid = await fetch(base + "?" + query);
      assert.equal(invalid.status, 400, query);
      assert.match((await invalid.json()).error, /页码|每页/);
    }
    assert.equal(reads, 1, "无效参数不得读取全部会话");
  } finally { await server.stop(); }
});

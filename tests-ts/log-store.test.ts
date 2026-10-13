import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LogStore } from "../src-ts/log-store";

test("日志保留重复事件并支持分页", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-logs-"));
  try {
    const store = new LogStore(root, 1024 * 1024);
    store.append({ time: "2026-01-01T00:00:00.000Z", level: "info", source: "测试", message: "重复" });
    store.append({ time: "2026-01-01T00:00:01.000Z", level: "info", source: "测试", message: "重复" });
    await store.flush();
    const page = await store.page(1, 1);
    assert.equal(page.total, 2);
    assert.equal(page.logs.length, 1);
    assert.equal(page.hasNext, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

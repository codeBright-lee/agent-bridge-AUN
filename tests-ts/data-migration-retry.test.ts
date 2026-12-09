import assert from "node:assert/strict";
import test from "node:test";
import { startDataMigrationRetry } from "../src-ts/data-migration-retry";

test("每五分钟重试：任务忙则跳过，目录占用则等待，释放后仅迁移一次", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let idle = false, occupied = true, checks = 0, restarts = 0;
  const stop = startDataMigrationRetry({
    isIdle: () => idle,
    cleanup: async () => { checks++; return { removed: [], deferred: occupied ? ["旧目录"] : [] }; },
    restart: async () => { restarts++; return true; },
    report: () => undefined,
  });
  const tick = async () => { t.mock.timers.tick(300_000); await new Promise(resolve => setImmediate(resolve)); };
  try {
    await tick(); assert.equal(checks, 0);
    idle = true;
    await tick(); assert.equal(checks, 1); assert.equal(restarts, 0);
    occupied = false;
    await tick(); assert.equal(checks, 2); assert.equal(restarts, 1);
    await tick(); assert.equal(checks, 2); assert.equal(restarts, 1);
  } finally { stop(); }
});

test("慢检查不重入，检查失败或检查后有新任务均留到下一轮", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let release!: () => void, checks = 0, restarts = 0, idle = true, failures = 0;
  const stop = startDataMigrationRetry({
    isIdle: () => idle,
    cleanup: async () => {
      checks++;
      if (checks === 1) await new Promise<void>(resolve => { release = resolve; });
      if (checks === 2) throw new Error("进程检查失败");
      return { removed: [], deferred: [] };
    },
    restart: async () => { restarts++; return restarts > 1; },
    report: error => { if (error) failures++; },
  });
  const tick = async () => { t.mock.timers.tick(300_000); await new Promise(resolve => setImmediate(resolve)); };
  try {
    await tick(); await tick(); assert.equal(checks, 1);
    idle = false; release(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(restarts, 0);
    idle = true; await tick(); assert.equal(failures, 1);
    await tick(); assert.equal(restarts, 1);
    await tick(); assert.equal(restarts, 2);
    stop(); await tick(); assert.equal(restarts, 2);
  } finally { stop(); }
});

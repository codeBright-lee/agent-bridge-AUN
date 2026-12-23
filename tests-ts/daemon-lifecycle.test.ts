import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("后台分别记录主动停止和未捕获异常，不吞掉异常退出码", async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-daemon-lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modulePath = join(__dirname, "../src-ts/daemon-lifecycle.js");
  for (const crashed of [false, true]) {
    const state = join(root, String(crashed));
    const code = `const note=require(${JSON.stringify(modulePath)}).trackDaemonLifecycle(${JSON.stringify(state)});`
      + (crashed ? "throw new Error('测试未捕获异常');" : "note('用户停止后台');");
    const result = spawnSync(process.execPath, ["-e", code], { encoding: "utf8" });
    assert.equal(result.status, crashed ? 1 : 0);
    const events = (await readFile(join(state, "logs", "daemon-lifecycle.log"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events[0].event, "启动");
    assert.equal(events.at(-1).event, "退出");
    assert.equal(events.at(-1).code, crashed ? 1 : 0);
    assert.match(events.at(-1).reason, crashed ? /未捕获异常/ : /用户停止/);
    if (crashed) assert.ok(events.some(event => event.error?.includes("测试未捕获异常")));
  }
});

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentAvailability } from "../src-ts/agent-availability";

test("办公 Agent 根据可执行文件和就绪状态决定是否可选", async () => {
  const dir = await mkdtemp(join(tmpdir(), "office-agent-"));
  try {
    const file = join(dir, "WorkBuddy.exe");
    const dshFile = join(dir, "DeepSeek Harness.exe");
    assert.deepEqual(await agentAvailability("workbuddy", { executablePath: file }, "ready"), { available: false, reason: "未找到可执行文件" });
    await writeFile(file, "测试程序");
    assert.deepEqual(await agentAvailability("workbuddy", { executablePath: file }, "ready"), { available: true, reason: "" });
    assert.equal((await agentAvailability("workbuddy", { executablePath: file }, "failed")).available, false);
    assert.equal((await agentAvailability("qwenwork", { executablePath: join(dir, "missing.exe") }, "ready")).available, false);
    assert.equal((await agentAvailability("doubao", { executablePath: file }, "ready")).available, true);
    assert.deepEqual(await agentAvailability("dsh", {}, "ready"), { available: false, reason: "未找到可执行文件" });
    await writeFile(dshFile, "测试程序");
    assert.deepEqual(await agentAvailability("dsh", { executablePath: dshFile }, "ready"), { available: true, reason: "" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

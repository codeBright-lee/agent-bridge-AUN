import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCoordinator } from "../src-ts/plugins/personal-assistant/coordination";
import { executeTool } from "../src-ts/plugins/personal-assistant/tools";

async function fixture(responses: (args: string[]) => unknown) {
  const dir = await mkdtemp(join(tmpdir(), "pa-coordination-"));
  const logPath = join(dir, "args.jsonl");
  const ecPath = join(dir, "ec");
  const responder = `const fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(logPath)},JSON.stringify(args)+'\\n');const value=(${responses.toString()})(args);process.stdout.write(JSON.stringify(value));`;
  await writeFile(ecPath, `#!/usr/bin/env node\n${responder}\n`);
  await chmod(ecPath, 0o755);
  return {
    ecPath,
    coordinator: createCoordinator({ ecPath, selfAid: "self.agentid.cn", allowedAgents: [{ id: "worker", aids: ["worker.agentid.cn"] }] }),
    args: async () => { try { return (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]); } catch { return []; } },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("Agent 通配符可协调派活，但仍校验核心的可调用状态和真实 AID 绑定", async () => {
  const value = await fixture(args => args[0] === "thread" ? { thread_id: "thread-all" } : { ok: true });
  const management = { listAgents: async () => [{ id: "worker", aids: ["worker.agentid.cn"], callable: true }] } as never;
  try {
    const runtime = { selfAid: "self.agentid.cn", ecPath: value.ecPath };
    await assert.rejects(executeTool("coordination_dispatch", { agentId: "worker", aid: "other.agentid.cn", task: "派活" }, management, ["*"], runtime), /不可派活/);
    const result = await executeTool("coordination_dispatch", { agentId: "worker", aid: "worker.agentid.cn", task: "派活" }, management, ["*"], runtime);
    assert.deepEqual(result, { status: "pending", agentId: "worker", aid: "worker.agentid.cn", threadId: "thread-all" });
    assert.equal((await value.args()).length, 2);
  } finally { await value.cleanup(); }
});

test("派活只允许白名单内匹配的 Agent 与 AID", async () => {
  const value = await fixture(() => ({ thread_id: "thread-1" }));
  try {
    await assert.rejects(value.coordinator.dispatch({ agentId: "other", aid: "worker.agentid.cn", task: "工作" }), /白名单/);
    await assert.rejects(value.coordinator.dispatch({ agentId: "worker", aid: "other.agentid.cn", task: "工作" }), /白名单/);
    await assert.rejects(value.coordinator.dispatch({ agentId: "worker; touch /tmp/no", aid: "worker.agentid.cn", task: "工作" }), /白名单/);
    assert.deepEqual(await value.args(), []);
  } finally { await value.cleanup(); }
});

test("创建 thread 后用 argv 派活，特殊字符作为普通任务文本传入", async () => {
  const value = await fixture((args) => args[0] === "thread" ? { ok: true, thread_id: "thread-1" } : { ok: true, status: "completed" });
  try {
    const task = "检查 x; touch /tmp/no && $(whoami)";
    const dispatched = await value.coordinator.dispatch({ agentId: "worker", aid: "worker.agentid.cn", task });
    assert.deepEqual(dispatched, { status: "pending", agentId: "worker", aid: "worker.agentid.cn", threadId: "thread-1" });
    assert.deepEqual(await value.args(), [
      ["thread", "create", "worker.agentid.cn", "--name", "个人助理派活-worker", "--format", "json"],
      ["msg", "send", "self.agentid.cn", "worker.agentid.cn", "--text", task, "--thread", "thread-1", "--return", "required", "--format", "json"],
    ]);
  } finally { await value.cleanup(); }
});

test("thread history 未明确标记完成时保持 pending，且不重发任务", async () => {
  const value = await fixture((args) => {
    if (args[0] === "thread" && args[1] === "create") return { thread_id: "thread-1" };
    if (args[0] === "msg") return { ok: true, status: "completed" };
    return { messages: [{ from: "worker.agentid.cn", text: "仍在处理" }] };
  });
  try {
    await value.coordinator.dispatch({ agentId: "worker", aid: "worker.agentid.cn", task: "执行任务" });
    const result = await value.coordinator.getStatus({ aid: "worker.agentid.cn", threadId: "thread-1" });
    assert.deepEqual(result, { status: "pending", aid: "worker.agentid.cn", threadId: "thread-1", history: { messages: [{ from: "worker.agentid.cn", text: "仍在处理" }] } });
    const calls = await value.args();
    assert.equal(calls.filter((args) => args[0] === "msg" && args[1] === "send").length, 1);
    assert.deepEqual(calls.at(-1), ["thread", "history", "thread-1", "--format", "json"]);
  } finally { await value.cleanup(); }
});

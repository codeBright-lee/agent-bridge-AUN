import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { DshAgent } from "../src-ts/dsh-agent";
import { DshPlugin } from "../src-ts/plugins/dsh";

test("DSH 插件声明由通用层处理的新会话能力", () => {
  const plugin = new DshPlugin();
  assert.deepEqual(plugin.sessionOperations, ["new"]);
});

function fakeSpawn(_file: string, _args: string[], _options: object): any {
  const child = new EventEmitter() as any;
  child.stdin = { end: (task: string) => { child.task = task; queueMicrotask(() => { child.stdout.emit("data", `{"type":"session","sessionId":"session-1"}\n`); child.stdout.emit("data", `{"type":"final","text":"hello from model"}\n`); child.emit("close", 0); }); } };
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => undefined;
  return child;
}

test("DSH agent sends stdin and parses session and final events", async () => {
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn: fakeSpawn });
  assert.deepEqual(await agent.send({ task: "hi" }), { text: "hello from model", sessionId: "session-1" });
});

test("DSH agent includes a session id when continuing", async () => {
  let captured: string[] = [];
  const spawn = (file: string, args: string[], options: object) => { captured = args; return fakeSpawn(file, args, options); };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  await agent.send({ task: "again", sessionId: "session-old" });
  assert.deepEqual(captured.slice(-3), ["--session-id", "session-old", "-"]);
});

test("DSH 新会话首条消息不把逻辑 ID 当成已存在的后端会话", async () => {
  let captured: string[] = [];
  const spawn = (file: string, args: string[], options: object) => { captured = args; return fakeSpawn(file, args, options); };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  const response = await agent.send({ task: "首条消息", sessionId: "logical-id", newSession: true });
  assert.equal(captured.includes("--session-id"), false);
  assert.equal(response.sessionId, "session-1");
});

test("DSH 新会话缺少真实 ID 时拒绝用逻辑 ID 冒充创建成功", async () => {
  const spawn = () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = () => queueMicrotask(() => {
      child.stdout.emit("data", '{"type":"final","text":"回复"}\n');
      child.emit("close", 0);
    });
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  await assert.rejects(agent.send({ task: "首条消息", sessionId: "logical-id", newSession: true }), /未返回真实新会话标识/);
});

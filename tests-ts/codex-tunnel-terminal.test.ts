import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import childProcess = require("node:child_process");
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCodexTerminal } from "../src-ts/plugins/codex-tunnel/terminal";

test("Linux 备用终端启动后立即返回，不等待窗口退出或结束终端", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "codex-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of ["codex", "x-terminal-emulator"]) await writeFile(join(directory, name), "", { mode: 0o700 });
  const previous = { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY };
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.PATH = directory; process.env.DISPLAY = ":test";
  let unreferenced = false;
  const child = Object.assign(new EventEmitter(), { unref() { unreferenced = true; } });
  t.mock.method(childProcess, "spawn", (file: string, args: string[], options: childProcess.SpawnOptions) => {
    assert.equal(file, join(directory, "x-terminal-emulator"));
    assert.equal(options.detached, true); assert.equal(options.stdio, "ignore");
    assert.ok(args.includes("thread-new")); assert.ok(args.some(value => value.endsWith("terminal-entry.js")));
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  await openCodexTerminal({ socketPath: "/tmp/codex.sock", threadId: "thread-new", rolloutPath: "/tmp/rollout" });
  assert.equal(unreferenced, true);
});

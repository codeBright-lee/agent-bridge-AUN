import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { acquireDaemonLock, DaemonAlreadyRunningError } from "../src-ts/daemon-lock";

test("同一状态目录只允许一个 daemon 锁持有者", async () => {
  const state = await mkdtemp(join(tmpdir(), "mab-daemon-lock-"));
  const release = await acquireDaemonLock(state, process.pid);
  try {
    await assert.rejects(acquireDaemonLock(state, process.pid), (error: unknown) => {
      assert.ok(error instanceof DaemonAlreadyRunningError);
      assert.equal(error.pid, process.pid);
      return true;
    });
  } finally { await release(); }
  const again = await acquireDaemonLock(state, process.pid);
  await again();
});

test("两个独立进程竞争同一状态目录时只有一个持锁", async () => {
  const state = await mkdtemp(join(tmpdir(), "mab-daemon-lock-race-"));
  const modulePath = resolve(__dirname, "../src-ts/daemon-lock.js");
  const owner = spawn(process.execPath, ["-e", `require(${JSON.stringify(modulePath)}).acquireDaemonLock(process.argv[1]).then(()=>{console.log('LOCKED');setInterval(()=>{},1000)}).catch(e=>{console.error(e.message);process.exitCode=1})`, state], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    let output = "";
    await new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`首个进程未获取锁：${output}`)), 3000);
      owner.stdout.on("data", chunk => { output += chunk; if (output.includes("LOCKED")) { clearTimeout(timer); resolvePromise(); } });
      owner.once("error", error => { clearTimeout(timer); reject(error); });
      owner.once("exit", code => { clearTimeout(timer); reject(new Error(`首个进程提前退出：${code} ${output}`)); });
    });
    const contender = spawn(process.execPath, ["-e", `require(${JSON.stringify(modulePath)}).acquireDaemonLock(process.argv[1]).then(()=>process.exit(0)).catch(e=>{console.error(e.message);process.exit(1)})`, state], { stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    contender.stderr.on("data", chunk => { error += chunk; });
    const [code] = await once(contender, "exit");
    assert.equal(code, 1);
    assert.match(error, new RegExp(`PID ${owner.pid}`));
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) { const exited = once(owner, "exit"); owner.kill("SIGKILL"); await exited; }
    await rm(state, { recursive: true, force: true });
  }
});

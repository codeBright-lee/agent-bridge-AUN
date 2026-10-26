import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateCoreAtStartup } from "../src-ts/core-updater";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mab-core-update-"));
  const packageRoot = join(root, "node_modules", "mu-agent-bridge");
  const globalRoot = join(root, "node_modules");
  await mkdir(join(packageRoot, "dist", "src-ts"), { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "mu-agent-bridge", version: "1.0.0" }));
  await writeFile(join(packageRoot, "dist", "src-ts", "cli.js"), "old");
  return { root, packageRoot, globalRoot };
}

test("mab start 在核心有新版本时安装、启动并等待健康检查", async () => {
  const value = await fixture();
  const events: string[] = [];
  try {
    const updated = await updateCoreAtStartup({
      packageRoot: value.packageRoot,
      globalRoot: value.globalRoot,
      stateDir: join(value.root, "state"),
      npm: async (args) => {
        events.push(args.join(" "));
        if (args[0] === "view") return '"1.1.0"';
        await writeFile(join(value.packageRoot, "package.json"), JSON.stringify({ name: "mu-agent-bridge", version: "1.1.0" }));
        await writeFile(join(value.packageRoot, "dist", "src-ts", "cli.js"), "new");
        return "";
      },
      stopDaemon: async () => { events.push("stop"); },
      startDaemon: async () => { events.push("start"); },
      waitForHealth: async () => true,
    });
    assert.equal(updated, true);
    assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, "1.1.0");
    assert.deepEqual(events, ["view mu-agent-bridge version --json", "stop", "install -g mu-agent-bridge@1.1.0 --no-fund --no-audit", "start"]);
  } finally { await rm(value.root, { recursive: true, force: true }); }
});

test("新 daemon 健康检查失败时恢复旧核心包并继续旧进程", async () => {
  const value = await fixture();
  const events: string[] = [];
  try {
    const updated = await updateCoreAtStartup({
      packageRoot: value.packageRoot,
      globalRoot: value.globalRoot,
      stateDir: join(value.root, "state"),
      npm: async (args) => {
        if (args[0] === "view") return '"1.1.0"';
        await writeFile(join(value.packageRoot, "package.json"), JSON.stringify({ name: "mu-agent-bridge", version: "1.1.0" }));
        return "";
      },
      stopDaemon: async () => { events.push("stop"); },
      startDaemon: async () => { events.push("start"); },
      waitForHealth: async () => { events.push("health"); return false; },
    });
    assert.equal(updated, false);
    assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, "1.0.0");
    assert.deepEqual(events, ["stop", "start", "health", "stop", "start"]);
  } finally { await rm(value.root, { recursive: true, force: true }); }
});

test("核心已是最新或不是 npm 全局安装时不停止 daemon", async () => {
  const value = await fixture();
  let stops = 0;
  try {
    const current = await updateCoreAtStartup({ packageRoot: value.packageRoot, globalRoot: value.globalRoot, stateDir: join(value.root, "state"), npm: async () => '"1.0.0"', stopDaemon: async () => { stops++; }, startDaemon: async () => undefined, waitForHealth: async () => true });
    const local = await updateCoreAtStartup({ packageRoot: value.packageRoot, globalRoot: value.root, stateDir: join(value.root, "state"), npm: async () => '"2.0.0"', stopDaemon: async () => { stops++; }, startDaemon: async () => undefined, waitForHealth: async () => true });
    assert.equal(current, false);
    assert.equal(local, false);
    assert.equal(stops, 0);
  } finally { await rm(value.root, { recursive: true, force: true }); }
});

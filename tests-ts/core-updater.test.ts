import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { acquireCoreUpdateLock, updateCoreAtStartup } from "../src-ts/core-updater";

const execFileAsync = promisify(execFile);

test("后台升级与目录迁移通过同一互斥锁串行化", async () => {
  const value = await fixture();
  const lockPath = join(value.root, ".agent-bridge", "core-update.lock");
  let releaseView!: (version: string) => void, viewed!: () => void, npmCalls = 0;
  const viewStarted = new Promise<void>(resolve => { viewed = resolve; });
  const viewResult = new Promise<string>(resolve => { releaseView = resolve; });
  const options = {
    ...value, lockPath,
    npm: async () => { npmCalls++; viewed(); return viewResult; },
    stopDaemon: async () => {}, startDaemon: async () => {}, waitForHealth: async () => true,
  };
  const migrationRelease = await acquireCoreUpdateLock(lockPath);
  try {
    await assert.rejects(updateCoreAtStartup(options), /已有核心升级检查正在运行/);
  } finally { await migrationRelease(); }
  const update = updateCoreAtStartup(options);
  try {
    await viewStarted;
    await assert.rejects(acquireCoreUpdateLock(lockPath), /已有核心升级检查正在运行/);
    releaseView('"1.0.0"');
    assert.equal(await update, false);
    assert.equal(npmCalls, 1);
  } finally { releaseView('"1.0.0"'); await update.catch(() => undefined); await rm(value.root, { recursive: true, force: true }); }
});

for (const code of ["EBUSY", "EPERM"]) for (const healthy of [true, false]) {
  test(`桌面进程占用发布目录（${code}）时仍可${healthy ? "升级并清理旧文件" : "回滚原文件"}`, async t => {
    const value = await fixture();
    const originalRm = fs.rm;
    t.mock.method(fs, "rm", async (target: Parameters<typeof rm>[0], options: Parameters<typeof rm>[1]) => {
      if ([join(value.packageRoot, "dist"), join(value.packageRoot, "dist", "src-ts")].includes(String(target))) {
        throw Object.assign(new Error("目录被桌面进程占用"), { code });
      }
      return originalRm(target, options);
    });
    let checks = 0;
    try {
      const updated = await updateCoreAtStartup({ ...value,
        npm: async args => args[0] === "view" ? '"1.1.0"' : stagePackage(args),
        stopDaemon: async () => {}, startDaemon: async () => {}, waitForHealth: async () => healthy || ++checks > 1,
      });
      assert.equal(updated, healthy);
      assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, healthy ? "1.1.0" : "1.0.0");
      if (healthy) await assert.rejects(readFile(join(value.packageRoot, "dist", "obsolete.js")), { code: "ENOENT" });
      else assert.equal(await readFile(join(value.packageRoot, "dist", "obsolete.js"), "utf8"), "旧发布文件");
      assert.equal(await readFile(join(value.packageRoot, "local-config.json"), "utf8"), "保留本地配置");
    } finally { t.mock.restoreAll(); await rm(value.root, { recursive: true, force: true }); }
  });
}

for (const healthy of [true, false]) {
  test(`Windows 子进程工作目录占用时仍可${healthy ? "升级" : "回滚"}`, { skip: process.platform !== "win32" }, async t => {
    const value = await fixture(), directory = join(value.packageRoot, "dist", "skills", "agent-bridge-install");
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, "obsolete.txt"), "旧文件");
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"], { cwd: directory, stdio: ["ignore", "pipe", "ignore"] });
    t.after(async () => { child.kill(); await new Promise<void>(done => child.once("exit", () => done())); await rm(value.root, { recursive: true, force: true }); });
    await new Promise<void>((done, fail) => { child.stdout!.once("data", () => done()); child.once("error", fail); });
    let checks = 0;
    const updated = await updateCoreAtStartup({ ...value,
      npm: async args => args[0] === "view" ? '"1.1.0"' : stagePackage(args),
      stopDaemon: async () => {}, startDaemon: async () => {}, waitForHealth: async () => healthy || ++checks > 1,
    });
    assert.equal(updated, healthy);
    assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, healthy ? "1.1.0" : "1.0.0");
    if (healthy) await assert.rejects(readFile(join(directory, "obsolete.txt")), { code: "ENOENT" });
    else assert.equal(await readFile(join(directory, "obsolete.txt"), "utf8"), "旧文件");
  });
}

async function fixture(directory = "测试目录/package", version = "1.0.0") {
  const root = await mkdtemp(join(tmpdir(), "mab-core-update-"));
  const packageRoot = join(root, directory);
  await mkdir(join(packageRoot, "dist", "src-ts"), { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "agent-bridge-aun", version }));
  await writeFile(join(packageRoot, "dist", "src-ts", "cli.js"), `console.log(${JSON.stringify(version)});`);
  await writeFile(join(packageRoot, "dist", "obsolete.js"), "旧发布文件");
  await writeFile(join(packageRoot, "local-config.json"), "保留本地配置");
  await mkdir(join(packageRoot, "node_modules", "local-tool"), { recursive: true });
  await writeFile(join(packageRoot, "node_modules", "local-tool", "index.js"), "保留本地依赖");
  await mkdir(join(packageRoot, "plugins", "local-plugin"), { recursive: true });
  await mkdir(join(packageRoot, "plugins", "dsh", "9.0.0"), { recursive: true });
  await writeFile(join(packageRoot, "plugins", "local-plugin", "plugin.json"), "本地插件");
  await writeFile(join(packageRoot, "plugins", "dsh", "9.0.0", "plugin.json"), "高版本插件");
  return { root, packageRoot, stateDir: join(root, "state") };
}

async function stagePackage(args: string[], version = "1.1.0") {
  const prefixIndex = args.indexOf("--prefix");
  assert.notEqual(prefixIndex, -1, "安装应在暂存目录执行");
  assert.ok(args.includes("--install-strategy=nested"), "依赖需要随核心一起迁移");
  const candidate = join(args[prefixIndex + 1], "node_modules", "agent-bridge-aun");
  await mkdir(join(candidate, "dist", "src-ts"), { recursive: true });
  await mkdir(join(candidate, "node_modules", "fixture-dependency"), { recursive: true });
  await writeFile(join(candidate, "package.json"), JSON.stringify({ name: "agent-bridge-aun", version }));
  await writeFile(join(candidate, "dist", "src-ts", "cli.js"), 'console.log(require("../../package.json").version + ":" + require("fixture-dependency"));');
  await mkdir(join(candidate, "dist", "installer", "node"), { recursive: true });
  for (const name of ["desktop-acp.js", "desktop-chat.js"]) await writeFile(join(candidate, "dist", "installer", "node", name), `新 ${name}`);
  await writeFile(join(candidate, "node_modules", "fixture-dependency", "index.js"), 'module.exports="依赖可用";');
  if (process.platform !== "win32") {
    await mkdir(join(candidate, "node_modules", ".bin"));
    await symlink("../fixture-dependency/index.js", join(candidate, "node_modules", ".bin", "fixture"));
  }
  await writeFile(join(candidate, "LICENSE"), "新发布文件");
  await mkdir(join(candidate, "plugins", "dsh"), { recursive: true });
  await writeFile(join(candidate, "plugins", "dsh", "plugin.json"), "新版内置插件");
  return "";
}

for (const healthy of [true, false]) {
  test(`安装器管理的后台自动升级${healthy ? "同步版本清单" : "回滚时恢复原清单"}`, async () => {
    const value = await fixture("app/node_modules/agent-bridge-aun");
    const file = join(value.root, "bundle.json");
    const original = { packaging: "msi-online", version: "1.0.0", installerVersion: "1.0.144", sourceCommit: "a".repeat(40), desktop: { sourceCommit: "b".repeat(40) } };
    const bytes = JSON.stringify(original, null, 2) + "\n";
    await writeFile(file, bytes);
    const adapterRoot = join(value.root, "node");
    await mkdir(adapterRoot, { recursive: true });
    for (const name of ["desktop-acp.js", "desktop-chat.js"]) await writeFile(join(adapterRoot, name), `旧 ${name}`);
    let launches = 0;
    try {
      const updated = await updateCoreAtStartup({ ...value,
        npm: async args => args[0] === "view" ? '"1.1.0"' : stagePackage(args),
        stopDaemon: async () => {},
        startDaemon: async () => {
          const version = ++launches === 1 ? "1.1.0" : "1.0.0";
          assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ...original, version });
          assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, version);
          for (const name of ["desktop-acp.js", "desktop-chat.js"]) assert.equal(await readFile(join(adapterRoot, name), "utf8"), version === "1.1.0" ? `新 ${name}` : `旧 ${name}`);
        },
        waitForHealth: async () => healthy || launches > 1,
      });
      assert.equal(updated, healthy);
      if (!healthy) assert.equal(await readFile(file, "utf8"), bytes);
      else assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ...original, version: "1.1.0" });
      for (const name of ["desktop-acp.js", "desktop-chat.js"]) assert.equal(await readFile(join(adapterRoot, name), "utf8"), healthy ? `新 ${name}` : `旧 ${name}`);
    } finally { await rm(value.root, { recursive: true, force: true }); }
  });
}

for (const directory of ["node_modules/agent-bridge-aun", "测试目录/package"]) {
  test(`${directory} 的低版本升级后仍由原路径运行新核心及依赖`, async () => {
    const value = await fixture(directory);
    const events: string[] = [];
    try {
      const updated = await updateCoreAtStartup({
        ...value,
        npm: async args => {
          events.push(args[0]);
          if (args[0] === "root") return join(value.root, "node_modules");
          if (args[0] === "view") return '"1.1.0"';
          return stagePackage(args);
        },
        stopDaemon: async () => { events.push("stop"); },
        startDaemon: async () => {
          events.push("start");
          const { stdout } = await execFileAsync(process.execPath, [join(value.packageRoot, "dist", "src-ts", "cli.js")]);
          assert.equal(stdout.trim(), "1.1.0:依赖可用");
        },
        waitForHealth: async () => true,
      });
      assert.equal(updated, true);
      assert.deepEqual(events, ["view", "install", "stop", "start"]);
      assert.equal(await readFile(join(value.packageRoot, "local-config.json"), "utf8"), "保留本地配置");
      assert.equal(await readFile(join(value.packageRoot, "node_modules", "local-tool", "index.js"), "utf8"), "保留本地依赖");
      assert.equal(await readFile(join(value.packageRoot, "plugins", "local-plugin", "plugin.json"), "utf8"), "本地插件");
      assert.equal(await readFile(join(value.packageRoot, "plugins", "dsh", "9.0.0", "plugin.json"), "utf8"), "高版本插件");
      await assert.rejects(readFile(join(value.packageRoot, "plugins", "dsh", "plugin.json")), { code: "ENOENT" });
      if (process.platform !== "win32") assert.equal(await readlink(join(value.packageRoot, "node_modules", ".bin", "fixture")), "../fixture-dependency/index.js");
      await assert.rejects(readFile(join(value.packageRoot, "dist", "obsolete.js")), { code: "ENOENT" });
      assert.deepEqual(await readdir(value.stateDir), []);
    } finally { await rm(value.root, { recursive: true, force: true }); }
  });

  for (const currentVersion of ["1.1.0", "9.0.0"]) {
    test(`${directory} 的当前版本 ${currentVersion} 不被 npmjs 的相同或较低版本覆盖`, async () => {
      const value = await fixture(directory, currentVersion);
      const calls: string[] = [];
      try {
        const updated = await updateCoreAtStartup({
          ...value,
          npm: async args => { calls.push(args[0]); return args[0] === "root" ? join(value.root, "node_modules") : '"1.1.0"'; },
          stopDaemon: async () => { assert.fail("不应停止当前后台"); },
          startDaemon: async () => { assert.fail("不应启动其他版本"); },
          waitForHealth: async () => true,
        });
        assert.equal(updated, false);
        assert.deepEqual(calls, ["view"]);
        assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, currentVersion);
      } finally { await rm(value.root, { recursive: true, force: true }); }
    });
  }
}

test("新 daemon 健康检查失败时恢复原路径的旧核心及文件", async () => {
  const value = await fixture();
  const events: string[] = [];
  let healthChecks = 0;
  try {
    const updated = await updateCoreAtStartup({
      ...value,
      npm: async args => args[0] === "root" ? join(value.root, "node_modules") : args[0] === "view" ? '"1.1.0"' : stagePackage(args),
      stopDaemon: async () => { events.push("stop"); },
      startDaemon: async () => {
        const { stdout } = await execFileAsync(process.execPath, [join(value.packageRoot, "dist", "src-ts", "cli.js")]);
        events.push(stdout.trim());
      },
      waitForHealth: async () => ++healthChecks > 1,
    });
    assert.equal(updated, false);
    assert.deepEqual(events, ["stop", "1.1.0:依赖可用", "stop", "1.0.0"]);
    assert.equal(await readFile(join(value.packageRoot, "dist", "obsolete.js"), "utf8"), "旧发布文件");
    assert.equal(await readFile(join(value.packageRoot, "local-config.json"), "utf8"), "保留本地配置");
    await assert.rejects(readFile(join(value.packageRoot, "LICENSE")), { code: "ENOENT" });
  } finally { await rm(value.root, { recursive: true, force: true }); }
});

test("并发检查遇到已有进程的升级锁时中止，避免启动入口继续覆盖后台", async () => {
  const value = await fixture();
  const lock = join(value.stateDir, "core-update.lock");
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, String(process.pid)), "");
  try {
    await assert.rejects(updateCoreAtStartup({
      ...value,
      npm: async () => assert.fail("锁冲突时不能调用 npm"),
      stopDaemon: async () => assert.fail("锁冲突时不能停止后台"),
      startDaemon: async () => assert.fail("锁冲突时不能启动后台"),
      waitForHealth: async () => false,
    }), /已有核心升级检查正在运行/);
    assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, "1.0.0");
    assert.deepEqual(await readdir(lock), [String(process.pid)]);
  } finally { await rm(value.root, { recursive: true, force: true }); }
});

test("回滚后的旧后台仍不健康时清理本次进程并保留备份", async () => {
  const value = await fixture();
  const stops: Array<number | undefined> = [];
  let launches = 0;
  try {
    await assert.rejects(updateCoreAtStartup({
      ...value,
      npm: async args => args[0] === "view" ? '"1.1.0"' : stagePackage(args),
      stopDaemon: async pid => { stops.push(pid); },
      startDaemon: async () => ({ pid: 1000 + ++launches }),
      waitForHealth: async () => false,
    }), /旧后台恢复后的健康检查失败/);
    assert.deepEqual(stops, [undefined, 1001, 1002]);
    assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, "1.0.0");
    const remaining = await readdir(value.stateDir);
    assert.equal(remaining.length, 1);
    assert.match(remaining[0], /^mab-core-update-/);
    assert.equal(JSON.parse(await readFile(join(value.stateDir, remaining[0], "backup", "package.json"), "utf8")).version, "1.0.0");
  } finally { await rm(value.root, { recursive: true, force: true }); }
});

test("退出进程遗留的升级锁由下一次检查清理", async () => {
  const value = await fixture();
  const lock = join(value.stateDir, "core-update.lock");
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, "2147483647"), "");
  let views = 0;
  try {
    const updated = await updateCoreAtStartup({
      ...value,
      npm: async () => { views++; return '"1.0.0"'; },
      stopDaemon: async () => assert.fail("版本相同时不能停止后台"),
      startDaemon: async () => assert.fail("版本相同时不能启动后台"),
      waitForHealth: async () => false,
    });
    assert.equal(updated, false);
    assert.equal(views, 1);
    assert.deepEqual(await readdir(value.stateDir), []);
  } finally { await rm(value.root, { recursive: true, force: true }); }
});

test("两个检查并发时只有锁持有者可以调用 npm", async () => {
  const value = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>(done => { release = done; });
  const started = new Promise<void>(done => { entered = done; });
  let checks = 0;
  const options = {
    ...value,
    npm: async () => { checks++; entered(); await pending; return '"1.0.0"'; },
    stopDaemon: async () => assert.fail("版本相同时不能停止后台"),
    startDaemon: async () => assert.fail("版本相同时不能启动后台"),
    waitForHealth: async () => false,
  };
  const first = updateCoreAtStartup(options);
  try {
    await started;
    await assert.rejects(updateCoreAtStartup(options), /已有核心升级检查正在运行/);
    assert.equal(checks, 1);
  } finally {
    release();
    await first;
    await rm(value.root, { recursive: true, force: true });
  }
});

for (const failure of ["下载失败", "包版本不匹配"]) {
  test(`${failure} 时保留原后台和安装内容`, async () => {
    const value = await fixture();
    const logs: string[] = [];
    try {
      const updated = await updateCoreAtStartup({
        ...value,
        npm: async args => {
          if (args[0] === "root") return join(value.root, "node_modules");
          if (args[0] === "view") return '"1.1.0"';
          if (failure === "下载失败") throw new Error(failure);
          return stagePackage(args, "1.0.9");
        },
        stopDaemon: async () => { assert.fail("下载和验证完成前不能停止后台"); },
        startDaemon: async () => { assert.fail("不应启动无效包"); },
        waitForHealth: async () => true,
        log: (_level, message, fields) => { logs.push(message + JSON.stringify(fields)); },
      });
      assert.equal(updated, false);
      assert.equal(JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8")).version, "1.0.0");
      assert.ok(logs.some(line => /下载失败|版本不匹配/.test(line)), JSON.stringify(logs));
      assert.deepEqual(await readdir(value.stateDir), []);
    } finally { await rm(value.root, { recursive: true, force: true }); }
  });
}

test("显式新版更新器可迁移旧包目录，失败回滚原包身份和入口", async () => {
  for (const healthy of [true, false]) {
    const value = await fixture("node_modules/mu-agent-bridge");
    await writeFile(join(value.packageRoot, "package.json"), JSON.stringify({ name: "mu-agent-bridge", version: "1.0.0" }));
    let checks = 0;
    try {
      const updated = await updateCoreAtStartup({ ...value,
        npm: async args => {
          if (args[0] === "view") { assert.equal(args[1], "agent-bridge-aun@latest"); return '"1.1.0"'; }
          assert.ok(args.includes("agent-bridge-aun@1.1.0"));
          return stagePackage(args);
        },
        stopDaemon: async () => {}, startDaemon: async () => {}, waitForHealth: async () => healthy || ++checks > 1,
      });
      assert.equal(updated, healthy);
      const metadata = JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8"));
      assert.equal(metadata.name, healthy ? "agent-bridge-aun" : "mu-agent-bridge");
      assert.equal(metadata.version, healthy ? "1.1.0" : "1.0.0");
      assert.equal(await readFile(join(value.packageRoot, "local-config.json"), "utf8"), "保留本地配置");
    } finally { await rm(value.root, { recursive: true, force: true }); }
  }
});

test("两个旧包名可迁移同版本总包，健康失败仍恢复旧包名", async () => {
  for (const oldName of ["mu-agent-bridge", "mu-agent-daemon"]) for (const healthy of [true, false]) {
    const value = await fixture(`node_modules/${oldName}`, "1.1.0");
    await writeFile(join(value.packageRoot, "package.json"), JSON.stringify({ name: oldName, version: "1.1.0" }));
    let checks = 0;
    try {
      const updated = await updateCoreAtStartup({ ...value,
        npm: async args => args[0] === "view" ? '"1.1.0"' : stagePackage(args),
        stopDaemon: async () => {}, startDaemon: async () => {}, waitForHealth: async () => healthy || ++checks > 1,
      });
      assert.equal(updated, healthy);
      const metadata = JSON.parse(await readFile(join(value.packageRoot, "package.json"), "utf8"));
      assert.equal(metadata.name, healthy ? "agent-bridge-aun" : oldName);
      assert.equal(metadata.version, "1.1.0");
    } finally { await rm(value.root, { recursive: true, force: true }); }
  }
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

test("桌面更新包的维护命令沿用显式安装根，保持原状态目录", async () => {
  const { paths } = await import("../installer/node/common");
  const install = resolve("原 MSI 安装目录"), override = resolve("显式安装目录"), state = resolve("原状态目录");
  const env = { AGENT_BRIDGE_INSTALL_ROOT: install, AGENT_BRIDGE_STATE_DIR: state };
  assert.equal(paths(undefined, env).install, install);
  assert.equal(paths(undefined, env).state, state);
  assert.equal(paths(override, env).install, override);
});

async function fixturePaths(...args: Parameters<typeof import("../installer/node/common").paths>) {
  const { paths } = await import("../installer/node/common");
  const context = paths(...args);
  if (process.platform === "win32") {
    assert.ok(process.env.MAB_INSTALLER_NATIVE_HELPER, "Windows 回归需指定真实无窗口宿主");
    await mkdir(context.install, { recursive: true });
    await copyFile(process.env.MAB_INSTALLER_NATIVE_HELPER, context.host);
  }
  return context;
}

async function cli(operation: string, input = "") {
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-cli-"));
  try {
    const install = join(root, "安装目录"), dependencies = resolve("node_modules");
    await cp(join(process.cwd(), "dist/installer/node"), join(install, "node"), { recursive: true });
    await fixturePaths(install);
    return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [join(install, "node", "entry.js"), "desktop", operation], {
        env: { ...process.env, NODE_PATH: dependencies, USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming"), AGENT_BRIDGE_STATE_DIR: join(root, "state") }, stdio: "pipe",
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", data => stdout += data); child.stderr.on("data", data => stderr += data);
      child.once("error", reject); child.once("exit", code => resolve({ code, stdout, stderr })); child.stdin.on("error", () => {}); child.stdin.end(input);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("桌面维护 status 仅返回一个版本化 JSON", async () => {
  const result = await cli("status");
  assert.equal(result.code, 0);
  const response = JSON.parse(result.stdout);
  assert.equal(response.protocolVersion, 1); assert.equal(response.ok, true);
  assert.equal(response.data.installed, false); assert.equal(response.data.running, false);
  assert.ok(Array.isArray(response.data.agents));
});

test("桌面维护拒绝非对象、超限输入与路径越界任务", async () => {
  for (const [operation, input] of [["status", "[]"], ["status", "x".repeat(1024 * 1024 + 1)], ["task", '{"taskId":"../outside"}']]) {
    const result = await cli(operation, input);
    assert.notEqual(result.code, 0);
    const response = JSON.parse(result.stdout);
    assert.equal(response.protocolVersion, 1); assert.equal(response.ok, false); assert.ok(response.message);
  }
});

test("桌面维护在非 Windows 明确拒绝修改操作", { skip: process.platform === "win32" }, async () => {
  for (const [operation, input] of [["start", "{}"], ["autostart", '{"enabled":false}'], ["onboard", '{"agents":{},"noDesktopRestart":true}'], ["agent-connect", '{"pluginId":"chatgpt"}'], ["agent-test", '{"pluginId":"chatgpt"}']]) {
    const result = await cli(operation, input), response = JSON.parse(result.stdout);
    assert.notEqual(result.code, 0); assert.equal(response.ok, false); assert.match(response.message, /Windows/);
  }
});

test("桌面 Agent 连接恢复和消息测试只接受受支持的 Agent", async () => {
  const { validateDesktopInput } = await import("../installer/node/desktop");
  for (const operation of ["agent-connect", "agent-test"]) {
    const input = { pluginId: "chatgpt" };
    assert.deepEqual(validateDesktopInput(operation, input), input);
    assert.throws(() => validateDesktopInput(operation, { pluginId: "../manager" }));
    assert.throws(() => validateDesktopInput(operation, { pluginId: "dsh-chrome" }));
  }
  assert.throws(() => validateDesktopInput("agent-test", { pluginIds: ["chatgpt"] }), /参数无效/);
  assert.deepEqual(validateDesktopInput("agent-connect", { pluginIds: ["chatgpt", "workbuddy"] }), { pluginIds: ["chatgpt", "workbuddy"] });
});

test("状态轮询不扫描磁盘或安装注册表", async () => {
  const { DesktopMaintenance } = await import("../installer/node/desktop");
  const { Journal, paths } = await import("../installer/node/common");
  const { WindowsBridge } = await import("../installer/node/windows");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-status-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    let scans = 0;
    class FixtureBridge extends WindowsBridge {
      async address() { return undefined; }
      async taskXml() { return undefined; }
      async findExecutable(): Promise<undefined> { scans++; return undefined; }
    }
    const log = new Journal(context), service = new DesktopMaintenance(context, log, new FixtureBridge(context, log), "win32");
    const result = await service.status();
    assert.equal(scans, 0, "状态轮询不得物理扫描");
    assert.equal(result.running, false); assert.ok(Array.isArray(result.agents));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("只读扫描离线仍查找主程序，配置单项失败保留检测结果", async () => {
  const { DesktopMaintenance } = await import("../installer/node/desktop");
  const { Journal, paths } = await import("../installer/node/common");
  const { WindowsBridge } = await import("../installer/node/windows");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-scan-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const scanned: string[] = [];
    class FixtureBridge extends WindowsBridge {
      async findExecutable(id: string) { scanned.push(id); return id === "doubao" ? "Doubao.exe" : undefined; }
    }
    const log = new Journal(context), service = new DesktopMaintenance(context, log, new FixtureBridge(context, log), "win32");
    const offline = await service.scan();
    assert.equal(offline.find(agent => agent.id === "doubao")?.detected, true);
    assert.ok(scanned.includes("workbuddy"));
    const api = {
      async request(path: string, method = "GET") {
        assert.equal(method, "GET", "扫描不得修改后台");
        if (path === "/api/plugins") return { plugins: [{ id: "doubao", status: "ready" }] };
        if (path === "/api/agents/availability") return { agents: [{ id: "doubao", available: true }] };
        if (path === "/api/plugins/aun/identities") return { bindings: {}, groups: { muAgentBridge: ["local.agentid.cn"] } };
        throw new Error("单项配置读取失败");
      },
      async command(argv: string[]) { assert.deepEqual(argv, ["list"]); return { data: { aids: ["local.agentid.cn"] } }; },
    };
    const online = await service.scan(api as any), doubao = online.find(agent => agent.id === "doubao")!;
    assert.equal(doubao.detected, true); assert.match(doubao.error!, /单项配置读取失败/);
    assert.deepEqual(doubao.existingAids, ["local.agentid.cn"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("任务持久化步骤结果并互斥，取消不会强杀安装切换", async () => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths, readJson } = await import("../installer/node/common");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-task-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    if (process.platform === "win32") {
      assert.ok(process.env.MAB_INSTALLER_NATIVE_HELPER, "Windows 回归必须指定真实无窗口宿主");
      await mkdir(context.install, { recursive: true });
      await copyFile(process.env.MAB_INSTALLER_NATIVE_HELPER, context.host);
    }
    const tasks = new DesktopTasks(context, new Journal(context), async () => {});
    const first = await tasks.start("onboard", { agents: {} });
    await assert.rejects(tasks.start("setup", {}), /正在运行/);
    await tasks.work(first.id, async (_operation, input, wizard) => {
      assert.deepEqual(input, { agents: {} });
      wizard.progress({ id: "bridge", label: "管理员", status: "done", detail: "已核验" });
      return { aid: "bridge.agentid.cn", message: "安装完成；ChatGPT 连接待处理。" };
    });
    assert.equal((await tasks.get(first.id)).status, "completed");
    assert.equal((await tasks.get(first.id)).message, "安装完成；ChatGPT 连接待处理。", "有待处理 Agent 时任务仍应完成并离开初始化页");
    assert.equal((await tasks.get(first.id)).steps[0].detail, "已核验");
    assert.deepEqual(await readJson(join(tasks.directory(first.id), "result.json")), { aid: "bridge.agentid.cn", message: "安装完成；ChatGPT 连接待处理。" });
    const second = await tasks.start("setup", {});
    await tasks.work(second.id, async (_operation, _input, wizard) => {
      await tasks.cancel(second.id);
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal(wizard.signal.aborted, false, "安装切换必须执行至安全边界");
      return {};
    });
    assert.equal((await tasks.get(second.id)).status, "cancelled");
    assert.equal((await tasks.latest())?.id, second.id);
  } finally { await rm(root, { recursive: true, force: true }); }
});
for (const failure of ["短暂占用", "持续占用", "非占用错误"] as const) test(`桌面任务状态${failure}时不重复业务且释放领取记录与维护锁`, async t => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, readJson } = await import("../installer/node/common");
  const fs: typeof import("node:fs") = require("node:fs");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-status-busy-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new DesktopTasks(context, new Journal(context), async () => {}), task = await tasks.start("agent-test", { pluginId: "workbuddy" });
    const directory = tasks.directory(task.id), status = join(directory, "status.json"), rename = fs.renameSync;
    let failures = 0, business = 0;
    t.mock.method(Atomics, "wait", () => "timed-out" as const);
    const mocked = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[1]) === status && (failure === "短暂占用" ? failures < 2 : business > 0)) {
        failures++; throw Object.assign(new Error("模拟状态替换失败"), { code: failure === "非占用错误" ? "EIO" : "EPERM" });
      }
      return rename(...args);
    });
    const work = tasks.work(task.id, async (_operation, _input, ui) => {
      business++;
      ui.progress({ id: "workbuddy", label: "WorkBuddy", status: "done", detail: "已收到原消息回复" });
      return { message: "消息测试通过" };
    });
    if (failure === "短暂占用") {
      await work;
      assert.equal((await tasks.get(task.id)).status, "completed");
      assert.equal((await readJson<any>(join(directory, "result.json"))).message, "消息测试通过");
      assert.equal(failures, 2);
    } else {
      await assert.rejects(work, /模拟状态替换失败/);
      if (failure === "非占用错误") assert.equal(failures, 2, "业务中的进度写入及最终写入各失败一次，不重试其它错误");
      else assert.ok(failures <= 12, "持续占用必须有界退出");
    }
    mocked.mock.restore();
    assert.equal(business, 1, "保存状态重试不能重复执行消息测试");
    assert.equal(fs.existsSync(join(directory, "worker.claim")), false);
    assert.equal(fs.existsSync(tasks.lockDirectory), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("任务目录按安装与状态隔离，死亡进程锁可恢复", async () => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths, readJson, saveJson } = await import("../installer/node/common");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-isolation-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new DesktopTasks(context, new Journal(context), async () => {});
    const isolated = new DesktopTasks({ ...context, state: join(root, "其它状态") }, new Journal(context), async () => {});
    assert.notEqual(tasks.root, isolated.root);
    const first = await tasks.start("onboard", { agents: {} }), directory = tasks.directory(first.id);
    const record = await readJson<any>(join(directory, "status.json"));
    record.createdAt = Date.now() - 120_000; record.pid = 2147483647;
    await saveJson(join(directory, "status.json"), record);
    const ownerFile = join(tasks.lockDirectory, (await readdir(tasks.lockDirectory))[0]);
    await saveJson(ownerFile, { ...await readJson<any>(ownerFile), pid: 2147483647, createdAt: record.createdAt });
    assert.equal((await tasks.get(first.id)).status, "failed");
    const next = await tasks.start("setup", {});
    assert.equal(next.status, "running");
    await tasks.cancel(next.id);
    await tasks.work(next.id, async () => assert.fail("已取消任务不得执行"));
    assert.equal((await tasks.get(next.id)).status, "cancelled");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("重复工作进程不能领取同一任务，运行取消通过 AbortSignal 结束", async () => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths } = await import("../installer/node/common");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-claim-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new DesktopTasks(context, new Journal(context), async () => {}), first = await tasks.start("onboard", { agents: {} });
    let ready!: () => void; const started = new Promise<void>(resolve => ready = resolve);
    const running = tasks.work(first.id, async (_operation, _input, wizard) => {
      ready();
      await new Promise<void>((_resolve, reject) => wizard.signal.addEventListener("abort", () => reject(wizard.signal.reason), { once: true }));
    });
    await started;
    await assert.rejects(tasks.work(first.id, async () => assert.fail("重复工作不得执行")), /已有工作进程|已被工作进程领取/);
    await tasks.cancel(first.id); await running;
    assert.equal((await tasks.get(first.id)).status, "cancelled");
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("自启开关只修改并回读登录任务，不停止后台", async () => {
  const { DesktopMaintenance } = await import("../installer/node/desktop");
  const { Journal, paths, readJson } = await import("../installer/node/common");
  const { WindowsBridge } = await import("../installer/node/windows");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-autostart-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new Map<string, string>();
    class FixtureBridge extends WindowsBridge {
      async taskXml(name = "aba") { return tasks.get(name); }
      async stop(): Promise<void> { assert.fail("关闭自启不得停止后台"); }
      async registerTask() { tasks.set("aba", "<Task><Enabled>true</Enabled></Task>"); }
      assertTask() {}
      async changeTasks(commands: string[][]) { for (const command of commands) if (command[0] === "/Delete") tasks.delete(command[2]); }
    }
    const log = new Journal(context), service = new DesktopMaintenance(context, log, new FixtureBridge(context, log), "win32");
    assert.equal((await service.run("autostart", { enabled: true })).enabled, true);
    assert.equal((await service.run("autostart", { enabled: false })).enabled, false);
    assert.equal((await readJson<any>(join(context.user, "paths.json"))).autostart, false);
    assert.equal(await service.autostart(), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("无法核验已有登录任务时仍返回状态与诊断，禁止改动原任务", async () => {
  const { DesktopMaintenance } = await import("../installer/node/desktop");
  const { Journal, paths } = await import("../installer/node/common");
  const { WindowsBridge } = await import("../installer/node/windows");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-foreign-task-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    class FixtureBridge extends WindowsBridge {
      async address() { return undefined; }
      async taskXml(): Promise<undefined> { throw new Error("已有 aba 任务无法核验"); }
      async changeTasks(): Promise<void> { assert.fail("状态查询不能修改任务"); }
    }
    const log = new Journal(context), service = new DesktopMaintenance(context, log, new FixtureBridge(context, log), "win32");
    const result = await service.status();
    assert.equal(result.running, false); assert.ok(Array.isArray(result.agents));
    assert.equal(result.autostartAvailable, false); assert.match(result.error!, /无法核验/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("失效查询与新任务创建交错时，旧查询不能删除新锁", async t => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths, readJson, saveJson } = await import("../installer/node/common");
  const fs: typeof import("node:fs/promises") = require("node:fs/promises");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-lock-race-"));
  let resume!: () => void;
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new DesktopTasks(context, new Journal(context), async () => {});
    const first = await tasks.start("onboard", { agents: {} });
    const statusFile = join(tasks.directory(first.id), "status.json"), record = await readJson<any>(statusFile);
    record.createdAt = Date.now() - 120_000; record.pid = 2147483647;
    await saveJson(statusFile, record);
    const lockPath = join(tasks.lockDirectory, (await readdir(tasks.lockDirectory))[0]);
    await saveJson(lockPath, { ...await readJson<any>(lockPath), pid: 2147483647, createdAt: record.createdAt });
    let paused!: () => void; const blocked = new Promise<void>(resolve => paused = resolve);
    const release = new Promise<void>(resolve => resume = resolve), original = fs.rm;
    let intercepted = false;
    t.mock.method(fs, "rm", async (path: any, options: any) => {
      if (String(path) === lockPath && !intercepted) { intercepted = true; paused(); await release; }
      return original(path, options);
    });
    const oldQuery = tasks.get(first.id);
    await blocked;
    const next = await tasks.start("setup", {});
    resume(); await oldQuery;
    assert.equal((await tasks.get(next.id)).status, "running");
    await assert.rejects(tasks.start("setup", {}), /正在运行/, "旧查询必须保留新任务锁");
  } finally { resume?.(); await rm(root, { recursive: true, force: true }); }
});

test("进程身份核验失败后不发布空锁，恢复后可以重试", async t => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths } = await import("../installer/node/common");
  const fs = await import("node:fs/promises");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-lock-identity-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new DesktopTasks(context, new Journal(context), async () => {});
    const mocked = t.mock.method(tasks as any, "currentIdentity", async () => { throw new Error("临时身份查询失败"); });
    await assert.rejects(tasks.exclusive(async () => assert.fail("未核验身份不得执行")), /临时身份查询失败/);
    mocked.mock.restore();
    let ran = false;
    await tasks.exclusive(async () => { ran = true; });
    assert.equal(ran, true);
    assert.deepEqual(await fs.readdir(tasks.root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("身份初始化期间并发维护只能读取完整锁", async t => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths } = await import("../installer/node/common");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-lock-initializing-"));
  let resume!: () => void, pending: Promise<void> | undefined;
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const first = new DesktopTasks(context, new Journal(context), async () => {}), second = new DesktopTasks(context, new Journal(context), async () => {});
    const original = (first as any).currentIdentity.bind(first);
    let paused!: () => void; const blocked = new Promise<void>(resolve => paused = resolve);
    const release = new Promise<void>(resolve => resume = resolve);
    t.mock.method(first as any, "currentIdentity", async () => { paused(); await release; return original(); });
    let firstRan = false, secondRan = false;
    pending = first.exclusive(async () => { firstRan = true; });
    await blocked;
    await second.exclusive(async () => { secondRan = true; });
    resume(); await pending;
    assert.equal(firstRan, true); assert.equal(secondRan, true);
  } finally { resume?.(); await pending?.catch(() => {}); await rm(root, { recursive: true, force: true }); }
});
test("锁私有文件准备期间其它维护看不到半成品", async t => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths } = await import("../installer/node/common");
  const fs: typeof import("node:fs/promises") = require("node:fs/promises");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-lock-preparing-"));
  let resume!: () => void, pending: Promise<void> | undefined;
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const first = new DesktopTasks(context, new Journal(context)), second = new DesktopTasks(context, new Journal(context));
    let paused!: () => void; const blocked = new Promise<void>(resolve => paused = resolve);
    const release = new Promise<void>(resolve => resume = resolve), original = fs.writeFile;
    let intercepted = false;
    t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).includes(".lock-") && !intercepted) { intercepted = true; paused(); await release; }
      return original(...args);
    });
    let ran = false;
    pending = first.exclusive(async () => { ran = true; });
    await blocked;
    await second.exclusive(async () => {});
    resume(); await pending;
    assert.equal(ran, true);
    assert.deepEqual(await readdir(first.root), []);
  } finally { resume?.(); await pending?.catch(() => {}); await rm(root, { recursive: true, force: true }); }
});

test("私有锁准备失败清理本次目录并允许重试，空锁目录可恢复", async t => {
  const { DesktopTasks } = await import("../installer/node/desktop-tasks");
  const { Journal, paths } = await import("../installer/node/common");
  const fs: typeof import("node:fs/promises") = require("node:fs/promises");
  const root = await mkdtemp(join(process.env.TMPDIR!, "desktop-lock-prepare-error-"));
  try {
    const context = await fixturePaths(join(root, "安装目录"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const tasks = new DesktopTasks(context, new Journal(context));
    const original = fs.writeFile;
    const mocked = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).includes(".lock-")) throw new Error("模拟私有锁写入失败");
      return original(...args);
    });
    await assert.rejects(tasks.exclusive(async () => assert.fail("准备失败不得执行")), /模拟私有锁写入失败/);
    assert.deepEqual(await readdir(tasks.root), []);
    mocked.mock.restore();
    const originalRename = fs.rename;
    const publish = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]) === tasks.lockDirectory) throw Object.assign(new Error("模拟锁发布失败"), { code: "EIO" });
      return originalRename(...args);
    });
    await assert.rejects(tasks.exclusive(async () => assert.fail("发布失败不得执行")), /模拟锁发布失败/);
    assert.deepEqual(await readdir(tasks.root), []);
    publish.mock.restore();
    await fs.mkdir(tasks.lockDirectory);
    await tasks.exclusive(async () => {});
    assert.deepEqual(await readdir(tasks.root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("桌面手机共享离线状态使用同一版本化 CLI，校验参数后不触碰外部环境", async () => {
  const result = await cli("network-status", "{}");
  const response = JSON.parse(result.stdout);
  assert.equal(result.code, 0); assert.equal(response.ok, true);
  assert.equal(response.data.running, false); assert.equal(response.data.installed, false);
  const invalid = await cli("network-revoke", '{"peerAid":"bad"}');
  assert.match(JSON.parse(invalid.stdout).message, /AID|参数/);
});

test("巡检状态与配置可离线使用，定时巡检离线不创建运行记录", async () => {
  const result = JSON.parse((await cli("inspection-status", "{}")).stdout);
  assert.equal(result.ok, true); assert.equal(result.data.enabled, false);
  assert.equal(result.data.time, "10:00"); assert.equal(result.data.running, false);
  const invalid = JSON.parse((await cli("inspection-configure", '{"enabled":true,"time":"25:00"}')).stdout);
  assert.equal(invalid.ok, false); assert.match(invalid.message, /HH:mm/);
  const tick = JSON.parse((await cli("inspection-tick", "{}")).stdout);
  assert.equal(tick.ok, true, tick.message); assert.equal(tick.data.running, false); assert.equal(tick.data.report, undefined);
  const history = JSON.parse((await cli("inspection-list", "{}")).stdout);
  assert.equal(history.ok, true); assert.deepEqual(history.data.runs, []); assert.equal(history.data.total, 0);
  const invalidPage = JSON.parse((await cli("inspection-list", '{"page":0}')).stdout);
  assert.equal(invalidPage.ok, false); assert.match(invalidPage.message, /页码/);
});

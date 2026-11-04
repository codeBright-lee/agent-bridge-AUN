import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";
import { join } from "node:path";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveDshPaths } from "../src-ts/dsh-paths";
import { DshAgent } from "../src-ts/dsh-agent";
import { DshPlugin } from "../src-ts/plugins/dsh";
import { DshChromePlugin } from "../src-ts/plugins/dsh-chrome";
import { DshCdpClient } from "../src-ts/plugins/dsh/cdp-client";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";

test("DSH Chrome 只暴露网页聊天，不注册 DSH 本地历史或模型 API", async () => {
  let receivedRequest: any;
  const client = {
    connect: async () => undefined, close: () => undefined, connected: () => true,
    activeSession: async () => "web-session", createSession: async () => "web-session",
    activateSession: async () => undefined, complete: async (request: any) => { receivedRequest = request; return { text: "网页回复" }; },
  };
  const plugin = new DshChromePlugin({ client });
  assert.equal(plugin.manifest.id, "dsh-chrome");
  assert.equal(plugin.modelProvider, undefined);
  assert.deepEqual(plugin.sessionOperations, ["new"]);
  const routes: unknown[] = [];
  await plugin.activate({ config: {}, http: { register: route => { routes.push(route); }, unregister: () => undefined } });
  assert.equal(plugin.sessionHistory, undefined);
  assert.deepEqual(routes, []);
  assert.deepEqual((await plugin.health()).details, { transport: "cdp", port: 9232, connected: true });
  assert.deepEqual(await plugin.handle({ task: "网页聊天", attachmentOutput: true }), { text: "网页回复", sessionId: "web-session" });
  assert.equal(receivedRequest.attachmentOutput, false);
  await plugin.deactivate();
});

test("DSH 插件声明由通用层处理的新会话能力", () => {
  const plugin = new DshPlugin();
  assert.deepEqual(plugin.sessionOperations, ["new"]);
  assert.equal((plugin as any).attachmentInput, true);
});

test("DSH 插件通过桌面 CDP 发送并返回真实会话标识", async () => {
  const calls: string[] = [];
  const client = {
    connect: async () => { calls.push("connect"); },
    close: () => { calls.push("close"); },
    connected: () => true,
    activeSession: async () => "",
    createSession: async () => { calls.push("new"); return "dsh-session-7"; },
    activateSession: async (id: string) => { calls.push(`select:${id}`); },
    complete: async (request: { task: string }) => { calls.push(`send:${request.task}`); return { text: "桌面回复" }; },
  };
  const plugin = Reflect.construct(DshPlugin, [{ client }]) as DshPlugin;
  await plugin.activate({ config: {} });
  const response = await plugin.handle({ task: "CDP 历史可见性测试", sessionId: "logical-id", newSession: true });
  assert.deepEqual(calls, ["connect", "new", "send:CDP 历史可见性测试"]);
  assert.deepEqual(response, { text: "桌面回复", sessionId: "dsh-session-7" });
  assert.deepEqual(await plugin.health(), { status: "ready", details: { transport: "cdp", port: 9226, connected: true } });
  await plugin.deactivate();
});

test("DSH CDP 不可用时保持降级并重试，不回退到后台 CLI", async () => {
  const calls: string[] = [];
  const client = {
    connect: async () => { throw new Error("DSH CDP 端口不可达"); },
    close: () => { calls.push("close"); },
    connected: () => false,
    activeSession: async () => "",
    createSession: async () => "",
    activateSession: async () => undefined,
    complete: async () => ({ text: "" }),
  };
  const plugin = new DshPlugin({ client, recoveryIntervalMs: 60_000 });
  await plugin.activate({ config: {} });
  assert.equal((await plugin.health()).status, "degraded");
  assert.deepEqual((await plugin.health()).details, { transport: "cdp", port: 9226, connected: false });
  assert.deepEqual(calls, ["close"]);
  await plugin.deactivate();
});

test("DSH Windows CDP 端口拒绝连接时带本机调试参数启动桌面", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-cdp-start-"));
  const executable = join(directory, "DeepSeek Harness.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  let connects = 0;
  let started = false;
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    if (++connects === 1) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const running = mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => false);
  const connected = mock.method(DshCdpClient.prototype, "connected", () => true);
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    assert.equal(args[0], executable);
    assert.deepEqual(args[1], ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9226"]);
    assert.equal(args[2], undefined);
    started = true;
    await args[3]();
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable } });
    assert.equal(started, true);
    assert.equal((await plugin.health()).status, "ready");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); running.mock.restore(); connected.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(directory, { recursive: true, force: true });
  }
});

test("DSH autoStart=false 时 CDP 端口拒绝后不启动桌面", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-cdp-disabled-"));
  const executable = join(directory, "DeepSeek Harness.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  let launches = 0;
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async () => { launches++; throw new Error("不应启动桌面"); });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshPlugin();
  try {
    await plugin.activate({ config: { executablePath: executable, autoStart: false } });
    assert.equal(launches, 0);
    assert.equal((await plugin.health()).status, "degraded");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(directory, { recursive: true, force: true });
  }
});

test("DSH 桌面已运行但 CDP 未开放时恢复不会再次唤起窗口", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-cdp-existing-desktop-"));
  const executable = join(directory, "DeepSeek Harness.exe");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  await writeFile(executable, "");
  let cdpReady = false;
  let desktopRunning = true;
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    if (cdpReady) return;
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const connected = mock.method(DshCdpClient.prototype, "connected", () => cdpReady);
  const running = mock.method(desktopLaunch, "isWindowsExecutableRunning", async () => desktopRunning);
  let launches = 0;
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    launches++;
    cdpReady = true;
    await args[3]();
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshPlugin({ recoveryIntervalMs: 5 });
  try {
    await plugin.activate({ config: { executablePath: executable } });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(launches, 0);
    assert.equal((await plugin.health()).status, "degraded");
    desktopRunning = false;
    const deadline = Date.now() + 1_000;
    while (launches === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(launches, 1);
    assert.equal((await plugin.health()).status, "ready");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); running.mock.restore(); connected.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
    await rm(directory, { recursive: true, force: true });
  }
});

test("DSH Chrome 的网页 CDP 断开时不启动本机 DSH 桌面", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async () => { assert.fail("网页插件不能启动桌面客户端"); });
  Object.defineProperty(process, "platform", { value: "win32" });
  const plugin = new DshChromePlugin();
  try {
    await plugin.activate({ config: {} });
    assert.equal((await plugin.health()).status, "degraded");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); connect.mock.restore();
    Object.defineProperty(process, "platform", platform);
  }
});

test("DSH Chrome 在 Linux 默认启动带配置端口的独立 Chrome，保留中文输入环境", { skip: process.platform !== "linux" }, async () => {
  let connects = 0;
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    if (++connects === 1) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const connected = mock.method(DshCdpClient.prototype, "connected", () => true);
  const find = mock.method(desktopLaunch, "findChromeExecutable", () => "/usr/bin/google-chrome");
  let launched = false;
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    launched = true;
    assert.equal(args[0], "/usr/bin/google-chrome");
    assert.ok(args[1].includes("--remote-debugging-port=19332"));
    assert.ok(args[1].includes("--remote-debugging-address=127.0.0.1"));
    assert.ok(args[1].includes("http://localhost:64220/"));
    assert.ok(args[2].endsWith("dsh-chrome-profile"));
    await args[3]();
  });
  const plugin = new DshChromePlugin();
  try {
    await plugin.activate({ config: { cdpPort: 19332, pageUrlPrefix: "http://localhost:64220/" } });
    assert.equal(launched, true);
    assert.equal(connects, 2);
    assert.equal((await plugin.health()).status, "ready");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); find.mock.restore(); connected.mock.restore(); connect.mock.restore();
  }
});

test("DSH Chrome 首次自动启动失败后恢复轮询仍会重试 Chrome", { skip: process.platform !== "linux" }, async () => {
  let connects = 0;
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    if (++connects < 3) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const connected = mock.method(DshCdpClient.prototype, "connected", () => connects >= 3);
  const find = mock.method(desktopLaunch, "findChromeExecutable", () => "/usr/bin/google-chrome");
  let launches = 0;
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async (...args: any[]) => {
    if (++launches === 1) throw new Error("Chrome 启动超时");
    await args[3]();
  });
  const plugin = new DshChromePlugin({ recoveryIntervalMs: 1 });
  try {
    await plugin.activate({ config: {} });
    for (let attempt = 0; attempt < 50 && (await plugin.health()).status !== "ready"; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(launches, 2);
    assert.equal((await plugin.health()).status, "ready");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); find.mock.restore(); connected.mock.restore(); connect.mock.restore();
  }
});

test("DSH Chrome 保留显式关闭自动启动的插件选项", { skip: process.platform !== "linux" }, async () => {
  const connect = mock.method(DshCdpClient.prototype, "connect", async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  let launches = 0;
  const launch = mock.method(desktopLaunch, "launchManagedAndWait", async () => { launches++; });
  const plugin = new DshChromePlugin({ autoStart: false });
  try {
    await plugin.activate({ config: {} });
    assert.equal(launches, 0);
    assert.equal((await plugin.health()).status, "degraded");
  } finally {
    await plugin.deactivate();
    launch.mock.restore(); connect.mock.restore();
  }
});

test("DSH CDP 启动或运行中断开后自动恢复，任务只提交一次", async () => {
  let connected = false;
  let connects = 0;
  const tasks: string[] = [];
  const client = {
    connect: async () => { if (++connects === 1) throw new Error("fetch failed"); connected = true; },
    close: () => { connected = false; },
    connected: () => connected,
    activeSession: async () => "desktop-session",
    createSession: async () => "desktop-session",
    activateSession: async () => undefined,
    complete: async (request: { task: string }) => { tasks.push(request.task); return { text: "桌面回复" }; },
  };
  const plugin = new DshPlugin({ client, recoveryIntervalMs: 10 });
  try {
    await plugin.activate({ config: {} });
    assert.equal((await plugin.health()).status, "degraded");
    const deadline = Date.now() + 1_000;
    while ((await plugin.health()).status !== "ready" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await plugin.health()).status, "ready");

    connected = false;
    const reconnectDeadline = Date.now() + 1_000;
    while (connects < 3 && Date.now() < reconnectDeadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(connects, 3);
    assert.equal((await plugin.health()).status, "ready");

    connected = false;
    assert.deepEqual(await plugin.handle({ task: "断线后新请求" }), { text: "桌面回复", sessionId: "desktop-session" });
    assert.deepEqual(tasks, ["断线后新请求"]);
    assert.equal(connects, 4);
  } finally { await plugin.deactivate(); }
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

test("DSH 纯文字请求不追加附件处理说明", async () => {
  let task = "";
  const spawn = (file: string, args: string[], options: object) => {
    const child = fakeSpawn(file, args, options);
    const end = child.stdin.end;
    child.stdin.end = (value: string) => { task = value; end(value); };
    return child;
  };
  await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "只回答这一句" });
  assert.equal(task, "只回答这一句");
});

test("DSH 为支持附件回复的通道提供回传目录但不声明空输入", async () => {
  let task = "";
  const spawn = (file: string, args: string[], options: object) => {
    const child = fakeSpawn(file, args, options);
    const end = child.stdin.end;
    child.stdin.end = (value: string) => { task = value; end(value); };
    return child;
  };
  await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "生成报告", attachmentOutput: true });
  assert.match(task, /附件传输：\n\{"outputDirectory":"/);
  assert.doesNotMatch(task, /"inputs":\[\]/);
  assert.match(task, /写入.*outputDirectory.*present/);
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

test("DSH 模型入口只发送决策提示，不追加普通附件任务指令", async () => {
  let input = "";
  const spawn = (file: string, args: string[], options: object) => {
    const child = fakeSpawn(file, args, options);
    const end = child.stdin.end;
    child.stdin.end = (task: string) => { input = task; end(task); };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }) as any;
  await agent.send({ task: "只返回结构化决策" }, true);
  assert.equal(input, "只返回结构化决策");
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

test("DSH 取消时只终止本次启动的 CLI 子进程", async () => {
  let child: any;
  let killed = 0;
  const spawn = () => {
    child = new EventEmitter() as any;
    child.stdin = { end: () => undefined };
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { killed++; queueMicrotask(() => child.emit("close", null)); return true; };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn, defaultTimeoutMs: 20 });
  const controller = new AbortController();
  const task = agent.send({ task: "长任务", signal: controller.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort(new Error("模型请求已取消"));
  await assert.rejects(task, /模型请求已取消/);
  assert.equal(killed, 1);
});

test("DSH 附件先落盘供真实工具读取，成功 present 后回传原字节与 MIME 并清理临时目录", async () => {
  const { readFile, copyFile, access } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const input = { kind: "file" as const, data: Buffer.from("随机附件内容"), filename: "输入.txt", contentType: "text/plain" };
  let inputPath = "";
  const spawn = () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = (task: string) => { void (async () => {
      const block = JSON.parse(task.slice(task.indexOf("\n附件传输：\n") + "\n附件传输：\n".length).split("\n")[0]);
      inputPath = block.inputs[0].path;
      assert.deepEqual(await readFile(inputPath), input.data);
      const outputPath = join(block.outputDirectory, input.filename);
      await copyFile(inputPath, outputPath);
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_call", callId: "p1", tool: "present", input: { files: [{ path: outputPath }] } })}\n`);
      child.stdout.emit("data", '{"type":"tool_result","callId":"p1","status":"completed","result":"Presented"}\n');
      child.stdout.emit("data", '{"type":"final","text":"附件已回传"}\n');
      child.emit("close", 0);
    })().catch((error) => child.emit("error", error)); };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  const response = await agent.send({ task: "读取并复制附件回传", attachments: [input] });
  assert.deepEqual(response.attachments, [{ ...input, data: new Uint8Array(input.data) }]);
  await assert.rejects(access(inputPath));
});

test("DSH 无效附件在启动进程前拒绝", async () => {
  let called = false;
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn: (...args) => { called = true; return fakeSpawn(...args); } });
  await assert.rejects(agent.send({ task: "读取", attachments: [{ kind: "file", filename: "x", contentType: "text/plain", data: new Uint8Array() }] }), /附件内容不能为空/);
  assert.equal(called, false);
});

test("DSH 回传图片和视频保持字节、MIME 与类型", async () => {
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const video = Uint8Array.from([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
  const inputs = [
    { kind: "image" as const, data: png, filename: "输入.png", contentType: "image/png" },
    { kind: "file" as const, data: video, filename: "输入.mp4", contentType: "video/mp4" },
  ];
  const spawn = () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = (task: string) => { void (async () => {
      const block = JSON.parse(task.slice(task.indexOf("\n附件传输：\n") + "\n附件传输：\n".length).split("\n")[0]);
      for (const item of inputs) await (await import("node:fs/promises")).copyFile(join(block.inputs[inputs.indexOf(item)].path), join(block.outputDirectory, item.filename));
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_call", callId: "p2", tool: "present", input: { files: inputs.map((item) => ({ path: join(block.outputDirectory, item.filename) })) } })}\n`);
      child.stdout.emit("data", '{"type":"tool_result","callId":"p2","status":"completed"}\n');
      child.stdout.emit("data", '{"type":"final","text":"已回传"}\n');
      child.emit("close", 0);
    })(); };
    return child;
  };
  const agent = new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn });
  const response = await agent.send({ task: "复制附件", attachments: inputs });
  assert.deepEqual(response.attachments?.map((item) => ({ kind: item.kind, filename: item.filename, contentType: item.contentType, data: [...item.data] })), [
    { kind: "image", filename: "输入.png", contentType: "image/png", data: [...png] },
    { kind: "file", filename: "输入.mp4", contentType: "video/mp4", data: [...video] },
  ]);
});

function presentSpawn(prepare: (block: any) => Promise<string[]>, status = "completed", text = "已完成"): any {
  return () => {
    const child = fakeSpawn("", [], {});
    child.stdin.end = (task: string) => { void (async () => {
      const block = JSON.parse(task.slice(task.indexOf("\n附件传输：\n") + "\n附件传输：\n".length).split("\n")[0]);
      const paths = await prepare(block);
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_call", callId: "p", tool: "present", input: { files: paths.map((path) => ({ path })) } })}\n`);
      child.stdout.emit("data", `${JSON.stringify({ type: "tool_result", callId: "p", status })}\n`);
      child.stdout.emit("data", `${JSON.stringify({ type: "final", text })}\n`);
      child.emit("close", 0);
    })().catch((error) => child.emit("error", error)); };
    return child;
  };
}

test("DSH 为原附件提供可显式选择的回传文件，未 present 不自动回传", async () => {
  const input = { kind: "file" as const, data: Buffer.from("原始附件"), filename: "输入.txt", contentType: "text/plain" };
  const spawn = presentSpawn(async (block) => {
    assert.deepEqual(await (await import("node:fs/promises")).readFile(block.inputs[0].returnPath), input.data);
    return [block.inputs[0].returnPath];
  });
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "原样回传", attachments: [input] });
  assert.deepEqual(response.attachments, [{ ...input, data: new Uint8Array(input.data) }]);
  const withoutPresent = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn: fakeSpawn }).send({ task: "只读取", attachments: [input] });
  assert.equal(withoutPresent.attachments, undefined);
});

test("DSH 为支持附件回复的通道生成并回传无输入文件", async () => {
  const spawn = presentSpawn(async (block) => {
    assert.equal(block.inputs, undefined);
    const path = join(block.outputDirectory, "result.txt");
    await (await import("node:fs/promises")).writeFile(path, "生成文件");
    return [path];
  });
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "创建文本文件并回传", attachmentOutput: true });
  assert.equal(Buffer.from(response.attachments![0].data).toString(), "生成文件");
});

test("DSH 允许只有成功交付附件的空正文回复", async () => {
  const spawn = presentSpawn(async (block) => {
    const path = join(block.outputDirectory, "result.txt");
    await (await import("node:fs/promises")).writeFile(path, "附件正文");
    return [path];
  }, "completed", "");
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "只回传文件", attachmentOutput: true });
  assert.equal(response.text, "");
  assert.equal(response.attachments?.length, 1);
});

test("DSH 不回传失败 present 调用的文件", async () => {
  const spawn = presentSpawn(async () => ["/不存在的路径"], "error");
  const response = await new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "创建文件", attachments: [{ kind: "file", data: Buffer.from("x"), filename: "x.txt", contentType: "text/plain" }] });
  assert.equal(response.attachments, undefined);
});

test("DSH 拒绝回传输出目录外的文件与符号链接", async () => {
  for (const symlink of [false, true]) {
    const spawn = presentSpawn(async (block) => {
      const source = block.inputs[0].path;
      if (!symlink) return [source];
      const path = join(block.outputDirectory, "link.txt");
      await (await import("node:fs/promises")).symlink(source, path);
      return [path];
    });
    await assert.rejects(new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "回传文件", attachments: [{ kind: "file", data: Buffer.from("x"), filename: "x.txt", contentType: "text/plain" }] }), /输出目录|普通文件/);
  }
});

test("DSH 拒绝回传超量和超大附件", async () => {
  const input = { kind: "file" as const, data: Buffer.from("输入"), filename: "输入.txt", contentType: "text/plain" };
  for (const limit of ["count", "size"] as const) {
    const spawn = presentSpawn(async (block) => {
      const path = join(block.outputDirectory, "large.txt");
      const { writeFile, truncate } = await import("node:fs/promises");
      await writeFile(path, "x");
      if (limit === "size") await truncate(path, 32 * 1024 * 1024 + 1);
      return limit === "count" ? Array.from({ length: 9 }, (_, index) => join(block.outputDirectory, `${index}.txt`)) : [path];
    });
    await assert.rejects(new DshAgent({ patchPath: "patch.yml", paths: { executable: "dsh.exe", cli: "cli.js", patch: "patch.yml" }, spawn }).send({ task: "回传文件", attachments: [input] }), /最多|大小/);
  }
});


test("DSH 使用发现的真实安装路径构建 CLI 路径，启动前拒绝不存在的程序", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-install-"));
  const executable = join(root, "DeepSeek Harness.exe");
  const before = process.env.DSH_INSTALL_DIR;
  try {
    await writeFile(executable, "");
    const paths = await resolveDshPaths("patch.yml", executable);
    assert.equal(paths.executable, executable);
    assert.equal(paths.cli, join(root, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"));
    process.env.DSH_INSTALL_DIR = root;
    assert.equal((await resolveDshPaths("patch.yml")).executable, executable);
    await rm(executable);
    if (process.platform !== "win32") await assert.rejects(resolveDshPaths("patch.yml", executable), /未找到.*DeepSeek Harness/);
  } finally {
    if (before === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});


test("DSH 模型排队取消立即返回，桌面请求完成前不启动模型 CLI", async () => {
  let release!: () => void;
  const sent: unknown[] = [];
  const plugin = new DshPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    activeSession: async () => "desktop-session", createSession: async () => "desktop-session", activateSession: async () => undefined,
    complete: async request => { sent.push(request); if (request.task === "用户任务") await new Promise<void>(resolve => { release = resolve; }); return { text: "回复" }; },
  } });
  await plugin.activate({ config: {} });
  (plugin as any).agent = { send: async () => { throw new Error("排队取消后不应调用模型 CLI"); } };
  const running = plugin.handle({ task: "用户任务" });
  await new Promise<void>(resolve => setImmediate(resolve));
  const controller = new AbortController();
  let error: any;
  const model = (plugin as any).modelProvider.complete({ prompt: "不应发送", sessionId: "pa-queued", timeoutMs: 5000, signal: controller.signal }).catch((value: unknown) => { error = value; });
  controller.abort(new Error("排队取消"));
  await new Promise<void>(resolve => setImmediate(resolve));
  const canceledImmediately = Boolean(error);
  release();
  await Promise.all([running, model]);
  await plugin.handle({ task: "用户续聊" });
  await plugin.deactivate();
  assert.equal(canceledImmediately, true);
  assert.match(error.stage, /queue/);
  assert.deepEqual(sent, [{ task: "用户任务" }, { task: "用户续聊" }]);
});

test("DSH 模型会话在重载后恢复，普通桌面任务不调用 CLI 或写入模型映射", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-model-session-"));
  const executablePath = join(directory, "DeepSeek Harness.exe");
  await writeFile(executablePath, "");
  const requests: any[] = [];
  const desktopRequests: string[] = [];
  const { mock } = await import("node:test");
  const stub = mock.method(DshAgent.prototype, "send", async (request: import("../src-ts/agent").AgentRequest, modelRequest?: boolean) => {
    assert.equal(modelRequest, true);
    requests.push(request);
    return { text: "模型回复", sessionId: "native-model-session" };
  });
  try {
    for (let round = 0; round < 2; round++) {
      const plugin = new DshPlugin({ client: {
        connect: async () => undefined, close() {}, connected: () => true,
        activeSession: async () => "ordinary-session", createSession: async () => "ordinary-session", activateSession: async () => undefined,
        complete: async request => { desktopRequests.push(request.task); return { text: "桌面回复" }; },
      } });
      await plugin.activate({ config: { executablePath }, dataDir: directory });
      await plugin.handle({ task: "普通用户任务", sessionId: "ordinary-session" });
      assert.equal((plugin as any).agent, undefined);
      await plugin.modelProvider!.complete({ prompt: "模型提示", sessionId: "pa-logical", timeoutMs: 1000, signal: new AbortController().signal });
      await plugin.deactivate();
    }
    assert.deepEqual(desktopRequests, ["普通用户任务", "普通用户任务"]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].newSession, true);
    assert.equal(requests[1].sessionId, "native-model-session");
    assert.equal(requests[1].newSession, undefined);
    assert.deepEqual(JSON.parse(await readFile(join(directory, "model-provider-sessions.json"), "utf8")), { "pa-logical": "native-model-session" });
  } finally { stub.mock.restore(); await rm(directory, { recursive: true, force: true }); }
});

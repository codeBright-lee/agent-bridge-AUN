import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { join } from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveDshPaths } from "../src-ts/dsh-paths";
import { DshAgent } from "../src-ts/dsh-agent";
import { DshPlugin } from "../src-ts/plugins/dsh";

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

test("DSH 插件不能在 CDP 断开时回退到后台 CLI", async () => {
  const calls: string[] = [];
  const client = {
    connect: async () => { throw new Error("DSH CDP 端口不可达"); },
    close: () => { calls.push("close"); },
    connected: () => false,
  };
  const plugin = Reflect.construct(DshPlugin, [{ client }]) as DshPlugin;
  await assert.rejects(plugin.activate({ config: {} }), /DSH CDP 端口不可达/);
  assert.equal((await plugin.health()).status, "failed");
  assert.deepEqual((await plugin.health()).details, { transport: "cdp", port: 9226, connected: false });
  assert.deepEqual(calls, ["close"]);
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

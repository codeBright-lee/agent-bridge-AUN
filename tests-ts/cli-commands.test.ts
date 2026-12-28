import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { controlUrl, resolveLocalControlHost, runAunDirectoryCommand, runAunFsCommand, runCoreHelp, runPluginCommand } from "../src-ts/cli-commands";
import { ControlServer } from "../src-ts/control-server";

const plugin = { id: "demo", version: "1.2.3", displayName: "示例插件", status: "ready", capabilities: ["cli"] };
const commands = { protocolVersion: 1, plugin: "demo", version: "1.2.3", commands: [{ name: "list", summary: "列出项目", usage: "aba demo list", examples: ["aba demo list"] }] };
const commandResponse = { ok: true, message: "已列出", data: ["one"] };

test("directory 快捷入口及 --format json 透传 AUN 插件", async () => {
  let received: unknown;
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [{ ...plugin, id: "aun" }] });
    if (request.method === "GET") return json(response, { ...commands, plugin: "aun" });
    return readBody(request).then(body => { received = JSON.parse(body); json(response, commandResponse); });
  });
  try {
    const result = await runAunDirectoryCommand(["show", "test001.agentid.cn", "--self", "agentrouter.agentid.cn", "--format", "json"], server.port);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout), commandResponse);
    assert.deepEqual(received, { protocolVersion: 1, argv: ["directory", "show", "test001.agentid.cn", "--self", "agentrouter.agentid.cn"] });
  } finally { await server.close(); }
});

test("AUN FS CLI 将结构化参数透传给 AUN 插件", async () => {
  let received: unknown;
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins" && request.method === "GET") return json(response, { plugins: [{ id: "aun", version: "1.0.0", displayName: "AUN 通道", status: "ready", capabilities: ["cli"] }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "GET") return json(response, { protocolVersion: 1, plugin: "aun", version: "1.0.0", commands: [{ name: "fs", summary: "访问原生文件系统", usage: "aba fs <命令> [参数...]" }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "POST") return readBody(request).then(body => { received = JSON.parse(body); json(response, commandResponse); });
    response.statusCode = 404;
    response.end();
  });
  try {
    const result = await runAunFsCommand(["stat", "local.agentid.cn:/public/readme.txt", "--as", "local.agentid.cn"], server.port, { json: true });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(received, { protocolVersion: 1, argv: ["fs", "stat", "local.agentid.cn:/public/readme.txt", "--as", "local.agentid.cn"] });
  } finally { await server.close(); }
});

test("AUN FS CLI 展示正文一次并保留 JSON 结构结果", async () => {
  const data = { command: "cat", backend: "personal", path: "remote.agentid.cn:/readme.txt", text: "文件正文" };
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins" && request.method === "GET") return json(response, { plugins: [{ id: "aun", version: "1.0.0", displayName: "AUN 通道", status: "ready", capabilities: ["cli"] }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "GET") return json(response, { protocolVersion: 1, plugin: "aun", version: "1.0.0", commands: [{ name: "fs", summary: "访问原生文件系统", usage: "aba fs <命令> [参数...]" }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "POST") return json(response, { ok: true, message: "AUN FS 操作完成", data });
    response.statusCode = 404;
    response.end();
  });
  try {
    const plain = await runPluginCommand("aun", ["fs", "cat", "remote.agentid.cn:/readme.txt"], server.port);
    assert.equal(plain.stdout, "文件正文\n");
    const structured = await runPluginCommand("aun", ["fs", "cat", "remote.agentid.cn:/readme.txt", "--json"], server.port);
    assert.deepEqual(JSON.parse(structured.stdout), { ok: true, message: "AUN FS 操作完成", data });
    assert.equal((structured.stdout.match(/文件正文/g) ?? []).length, 1);
  } finally { await server.close(); }
});

test("aba aun fs cp 在本机与远端之间使用二进制传输路由", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-fs-transfer-"));
  const payload = Buffer.from("本机二进制内容");
  let postedCommand = false;
  let uploaded = false;
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins" && request.method === "GET") return json(response, { plugins: [{ id: "aun", version: "1.0.0", displayName: "AUN 通道", status: "ready", capabilities: ["cli"] }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "GET") return json(response, { protocolVersion: 1, plugin: "aun", version: "1.0.0", commands: [{ name: "fs", summary: "访问原生文件系统", usage: "aba fs <命令> [参数...]" }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "POST") { postedCommand = true; return json(response, commandResponse); }
    if (request.url?.startsWith("/api/plugins/aun/fs-transfer?") && request.method === "PUT") {
      const url = new URL(request.url, "http://localhost");
      assert.equal(url.searchParams.get("path"), "remote.agentid.cn:/files/data.bin");
      assert.equal(url.searchParams.get("as"), "local.agentid.cn");
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const bytes = Buffer.concat(chunks);
        assert.deepEqual(bytes, payload);
        assert.equal(request.headers["x-content-sha256"], createHash("sha256").update(payload).digest("hex"));
        uploaded = true;
        json(response, { ok: true, message: `文件已上传（${bytes.length} 字节）`, data: { size: bytes.length, sha256: request.headers["x-content-sha256"] } });
      });
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  try {
    const source = join(root, "data.bin");
    await writeFile(source, payload);
    const result = await runPluginCommand("aun", ["fs", "cp", source, "remote.agentid.cn:/files/data.bin", "--as", "local.agentid.cn"], server.port);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /文件已上传/);
    assert.equal(uploaded, true);
    assert.equal(postedCommand, false);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void, host = "127.0.0.1"): Promise<{ host: string; port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return {
    host: (server.address() as AddressInfo).address,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(value));
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => body += chunk);
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

function standardServer(onPost: (request: IncomingMessage, response: ServerResponse) => void = (_request, response) => json(response, commandResponse), host = "127.0.0.1") {
  return listen((request, response) => {
    if (request.url === "/api/plugins" && request.method === "GET") return json(response, { plugins: [plugin] });
    if (request.url === "/api/plugins/demo/commands" && request.method === "GET") return json(response, commands);
    if (request.url === "/api/plugins/demo/commands" && request.method === "POST") return onPost(request, response);
    response.statusCode = 404;
    response.end();
  }, host);
}

test("透传原始参数，只提取 -- 之前的 --json", async () => {
  let received: unknown;
  const server = await standardServer(async (request, response) => {
    received = JSON.parse(await readBody(request));
    json(response, commandResponse);
  });
  try {
    const result = await runPluginCommand("demo", ["list", "--json", "--filter", "x", "--", "--json"], server.port);
    assert.deepEqual(received, { protocolVersion: 1, argv: ["list", "--filter", "x", "--", "--json"] });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `${JSON.stringify(commandResponse)}\n`);
    assert.equal(result.stderr, "");
  } finally { await server.close(); }
});

test("插件命令帮助只读取 GET 清单", async () => {
  let posted = false;
  const server = await standardServer((_request, response) => { posted = true; json(response, commandResponse); });
  try {
    const result = await runPluginCommand("demo", ["--help", "list"], server.port);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /aba demo list/);
    assert.equal(posted, false);
  } finally { await server.close(); }
});

test("动态 CLI 按 daemon 地址连接 IPv6 loopback，并拒绝具体网卡地址", async () => {
  const server = await standardServer(undefined, "::1");
  try {
    const result = await runPluginCommand("demo", ["list", "--json"], server.port, { host: "::1" });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout), commandResponse);
    const unsupported = await runPluginCommand("demo", ["list", "--json"], server.port, { host: "192.0.2.10" });
    assert.equal(unsupported.exitCode, 1);
    assert.match(JSON.parse(unsupported.stdout).message, /仅支持本机 loopback/);
  } finally { await server.close(); }
});

test("loopback 控制主机将通配监听映射为本机地址", async () => {
  assert.equal(resolveLocalControlHost("127.0.0.1"), "127.0.0.1");
  assert.equal(resolveLocalControlHost("::1"), "::1");
  assert.equal(resolveLocalControlHost("localhost"), "localhost");
  assert.equal(resolveLocalControlHost("0.0.0.0"), "127.0.0.1");
  assert.equal(resolveLocalControlHost("::"), "::1");
  assert.equal(controlUrl("::1", 26107), "http://[::1]:26107");
});

test("实际监听地址为 localhost 和通配绑定生成可达的插件控制 URL", async () => {
  for (const host of ["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"]) {
    const server = new ControlServer({ manager: { list: () => [] } as any, host, port: 0 });
    const address = await server.start();
    try {
      const url = controlUrl(address.host, address.port);
      assert.ok(["127.0.0.1", "[::1]"].includes(new URL(url).hostname), `${host} 未使用 loopback`);
      const result = await fetch(`${url}/api/plugins`);
      assert.equal(result.status, 200, host);
    } finally { await server.stop(); }
  }
});

test("核心帮助可附加动态插件，后台不可达时保留静态帮助", async () => {
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [plugin, { ...plugin, id: "offline", status: "stopped" }, { ...plugin, id: "web", capabilities: ["web"] }] });
    response.statusCode = 404;
    response.end();
  });
  try {
    const help = await runCoreHelp(server.port);
    assert.match(help.stdout, /demo：示例插件（ready）/);
    assert.match(help.stdout, /offline：示例插件（stopped）/);
    assert.doesNotMatch(help.stdout, /web：/);
    assert.match(help.stdout, /address \[--json\]/);
    assert.equal((await runPluginCommand("address", [], server.port)).exitCode, 2);
    for (const command of ["install", "uninstall"]) assert.equal((await runPluginCommand(command, [], server.port)).exitCode, 2);
    const offline = await runCoreHelp(1, { timeoutMs: 20 });
    assert.match(offline.stdout, /aba start/);
    assert.doesNotMatch(offline.stdout, /demo：/);
  } finally { await server.close(); }
});

test("核心动态帮助使用 daemon 地址中的 IPv6 host", async () => {
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [plugin] });
    response.statusCode = 404;
    response.end();
  }, "::1");
  try {
    const help = await runCoreHelp(server.port, { host: "::1" });
    assert.match(help.stdout, /demo：示例插件（ready）/);
  } finally { await server.close(); }
});

test("aba address 输出已验证的本机地址，JSON 包含 daemon 字段", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-address-"));
  const paths: string[] = [];
  const server = await listen((request, response) => {
    paths.push(request.url ?? "");
    if (request.url === "/api/health") return json(response, { status: "ok" });
    response.statusCode = 404;
    response.end();
  });
  try {
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "daemon-address.json"), JSON.stringify({ host: "0.0.0.0", port: server.port, pid: 123 }));
    const plain = await runCli(stateDir, ["address"]);
    assert.equal(plain.code, 0);
    assert.equal(plain.stdout, `http://127.0.0.1:${server.port}\n`);
    const structured = await runCli(stateDir, ["address", "--json"]);
    assert.equal(structured.code, 0);
    assert.deepEqual(JSON.parse(structured.stdout), { host: "127.0.0.1", port: server.port, pid: 123, url: `http://127.0.0.1:${server.port}` });
    await writeFile(join(stateDir, "daemon-address.json"), JSON.stringify({ host: "0.0.0.0", port: server.port }));
    const withoutPid = await runCli(stateDir, ["address", "--json"]);
    assert.equal(withoutPid.code, 0);
    assert.deepEqual(JSON.parse(withoutPid.stdout), { host: "127.0.0.1", port: server.port, pid: null, url: `http://127.0.0.1:${server.port}` });
    assert.deepEqual(paths, ["/api/health", "/api/health", "/api/health"]);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test("aba address 拒绝陈旧地址和非健康响应", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-address-stale-"));
  const paths: string[] = [];
  let respond = true;
  let httpStatus = 200;
  let healthStatus = "starting";
  const server = await listen((request, response) => {
    paths.push(request.url ?? "");
    if (respond) json(response, { status: healthStatus }, httpStatus);
  });
  try {
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    const addressFile = join(stateDir, "daemon-address.json");
    await writeFile(addressFile, JSON.stringify({ host: "127.0.0.1", port: server.port, pid: 123 }));
    const unhealthy = await runCli(stateDir, ["address", "--json"]);
    assert.notEqual(unhealthy.code, 0);
    assert.doesNotMatch(unhealthy.stdout, /"url"/);
    httpStatus = 503;
    healthStatus = "ok";
    const unavailable = await runCli(stateDir, ["address", "--json"]);
    assert.notEqual(unavailable.code, 0);
    assert.doesNotMatch(unavailable.stdout, /"url"/);
    respond = false;
    const stalled = await runCli(stateDir, ["address", "--json"]);
    assert.notEqual(stalled.code, 0);
    assert.doesNotMatch(stalled.stdout, /"url"/);
    assert.deepEqual(paths, ["/api/health", "/api/health", "/api/health"]);
    await writeFile(addressFile, JSON.stringify({ host: "127.0.0.1", port: 1, pid: 123 }));
    const stale = await runCli(stateDir, ["address", "--json"]);
    assert.notEqual(stale.code, 0);
    assert.doesNotMatch(stale.stdout, /"url"/);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test("CLI 只按首个参数分派内置命令", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-dispatch-"));
  let received: unknown;
  const server = await standardServer(async (request, response) => {
    received = JSON.parse(await readBody(request));
    json(response, commandResponse);
  }, "::1");
  try {
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "daemon-address.json"), JSON.stringify({ host: "::1", port: server.port }));
    const child = spawn(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), "demo", "pair", "status", "start", "--json"], {
      env: { ...process.env, AGENT_BRIDGE_STATE_DIR: stateDir },
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    assert.equal(result.code, 0);
    assert.deepEqual(received, { protocolVersion: 1, argv: ["pair", "status", "start"] });
    assert.equal(stdout, `${JSON.stringify(commandResponse)}\n`);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

function runCli(stateDir: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), ...args], {
    env: { ...process.env, AGENT_BRIDGE_STATE_DIR: stateDir },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr += chunk);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("aba fs 与 aba aun fs 通过同一控制 API 转发", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-fs-"));
  const received: unknown[] = [];
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins" && request.method === "GET") return json(response, { plugins: [{ id: "aun", version: "1.0.0", displayName: "AUN 通道", status: "ready", capabilities: ["cli"] }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "GET") return json(response, { protocolVersion: 1, plugin: "aun", version: "1.0.0", commands: [{ name: "fs", summary: "访问原生文件系统", usage: "aba fs <命令> [参数...]" }] });
    if (request.url === "/api/plugins/aun/commands" && request.method === "POST") return readBody(request).then(body => { received.push(JSON.parse(body)); json(response, commandResponse); });
    response.statusCode = 404;
    response.end();
  });
  try {
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "daemon-address.json"), JSON.stringify({ host: "127.0.0.1", port: server.port }));
    for (const prefix of [["fs"], ["aun", "fs"]]) {
      const child = spawn(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), ...prefix, "stat", "local.agentid.cn:/public/readme.txt", "--as", "local.agentid.cn", "--json"], { env: { ...process.env, AGENT_BRIDGE_STATE_DIR: stateDir } });
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
      const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      assert.equal(code, 0);
      assert.equal(stdout, `${JSON.stringify(commandResponse)}\n`);
    }
    assert.deepEqual(received, [1, 2].map(() => ({ protocolVersion: 1, argv: ["fs", "stat", "local.agentid.cn:/public/readme.txt", "--as", "local.agentid.cn"] })));
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test("aba pair 调用内置配对码路由，不进入插件命令路由", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-pair-"));
  let pairRequests = 0;
  let pluginRequests = 0;
  const server = await listen((request, response) => {
    if (request.url === "/api/pair-code" && request.method === "GET") {
      pairRequests++;
      return json(response, { code: "123456", expiresAt: Date.now() + 60_000 });
    }
    pluginRequests++;
    response.statusCode = 404;
    response.end();
  });
  try {
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "daemon-address.json"), JSON.stringify({ host: "0.0.0.0", port: server.port }));
    const child = spawn(process.execPath, [resolve(__dirname, "../src-ts/cli.js"), "pair"], { env: { ...process.env, AGENT_BRIDGE_STATE_DIR: stateDir } });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(code, 0);
    assert.match(stdout, /配对码: 123456/);
    assert.equal(pairRequests, 1);
    assert.equal(pluginRequests, 0);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test("ready 且声明 cli 的插件才可调用", async () => {
  let posted = false;
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [{ ...plugin, status: "stopped" }] });
    posted = true;
    json(response, commandResponse);
  });
  try {
    const result = await runPluginCommand("demo", ["list"], server.port, { json: true });
    assert.equal(result.exitCode, 2);
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, message: "插件“示例插件”未就绪（stopped）" });
    assert.equal(posted, false);
  } finally { await server.close(); }
});

test("插件 4xx 为业务失败，5xx 为内部传输失败", async () => {
  for (const [status, exitCode] of [[400, 2], [500, 1]] as const) {
    const server = await standardServer((_request, response) => json(response, { ok: false, message: "命令失败" }, status));
    try {
      const result = await runPluginCommand("demo", ["list", "--json"], server.port);
      assert.equal(result.exitCode, exitCode);
      assert.deepEqual(JSON.parse(result.stdout), { ok: false, message: "命令失败" });
    } finally { await server.close(); }
  }
});

test("非法 JSON 或协议响应产生结构化传输错误", async () => {
  for (const malformed of ["{", JSON.stringify({ ...commandResponse, ok: "yes" })]) {
    const server = await standardServer((_request, response) => { response.end(malformed); });
    try {
      const result = await runPluginCommand("demo", ["list", "--json"], server.port);
      assert.equal(result.exitCode, 1);
      assert.equal(JSON.parse(result.stdout).ok, false);
    } finally { await server.close(); }
  }
});

test("拒绝无效命令清单协议", async () => {
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [plugin] });
    json(response, { ...commands, protocolVersion: 2 });
  });
  try {
    const result = await runPluginCommand("demo", ["help", "--json"], server.port);
    assert.equal(result.exitCode, 1);
    assert.match(JSON.parse(result.stdout).message, /协议无效/);
  } finally { await server.close(); }
});

test("拒绝超时和超出请求、响应大小上限的调用", async () => {
  const hanging = await listen((_request, _response) => undefined);
  try {
    const result = await runPluginCommand("demo", ["list"], hanging.port, { timeoutMs: 20 });
    assert.equal(result.exitCode, 1);
  } finally { await hanging.close(); }

  let posted = false;
  const requestLimit = await standardServer((_request, response) => { posted = true; json(response, commandResponse); });
  try {
    const result = await runPluginCommand("demo", ["x".repeat(1_100_000)], requestLimit.port);
    assert.equal(result.exitCode, 1);
    assert.equal(posted, false);
  } finally { await requestLimit.close(); }

  const responseLimit = await standardServer((_request, response) => response.end(" ".repeat(1_100_000)));
  try {
    const result = await runPluginCommand("demo", ["list"], responseLimit.port, { json: true });
    assert.equal(result.exitCode, 1);
    assert.equal(JSON.parse(result.stdout).ok, false);
  } finally { await responseLimit.close(); }
});

test("AUN 消息等待超过十秒时仍返回原请求，不重复发送", async () => {
  let posts = 0;
  const reply = { ok: true, message: "消息已落账", data: { record: { requestId: "task-slow-reply", response: { text: "WorkBuddy 桥接 OK。" } } } };
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [{ ...plugin, id: "aun" }] });
    if (request.method === "GET") return json(response, { ...commands, plugin: "aun" });
    posts++;
    setTimeout(() => json(response, reply), 10_250);
  });
  try {
    const result = await runPluginCommand("aun", ["message", "send", "--self", "caller.agentid.cn", "--to", "workbuddy.agentid.cn", "--thread", "slow-reply", "--text", "连通性测试", "--wait", "30000", "--json"], server.port);
    assert.equal(result.exitCode, 0, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), reply);
    assert.equal(posts, 1);
  } finally { await server.close(); }
});

test("显式缩短 AUN 消息等待时提示结果未知，不误报后台离线或自动重发", async () => {
  let posts = 0;
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [{ ...plugin, id: "aun" }] });
    if (request.method === "GET") return json(response, { ...commands, plugin: "aun" });
    posts++;
    setTimeout(() => json(response, commandResponse), 150);
  });
  try {
    const result = await runPluginCommand("aun", ["message", "send", "--json"], server.port, { timeoutMs: 40 });
    assert.equal(result.exitCode, 1);
    assert.match(JSON.parse(result.stdout).message, /等待后台命令结果超时/);
    assert.match(JSON.parse(result.stdout).message, /可能已执行.*不要重复/);
    assert.doesNotMatch(JSON.parse(result.stdout).message, /检查 daemon|aba start/);
    assert.equal(posts, 1);
  } finally { await server.close(); }
});

test("插件密钥通过隐藏输入和独立字段传递，不进入 argv 或输出", async () => {
  let payload: any;
  const server = await listen((request, response) => {
    if (request.url === "/api/plugins") return json(response, { plugins: [{ ...plugin, status: "degraded" }] });
    if (request.method === "GET") return json(response, { ...commands, commands: [{ name: "configure", summary: "配置凭据", usage: "aba demo configure", secretPrompt: "App Secret" }] });
    void readBody(request).then((body) => { payload = JSON.parse(body); json(response, { ok: true, message: "已保存" }); });
  });
  try {
    const result = await runPluginCommand("demo", ["configure"], server.port, { readSecret: async () => "测试密钥" });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(payload.argv, ["configure"]);
    assert.equal(payload.secret, "测试密钥");
    assert.doesNotMatch(result.stdout + result.stderr, /测试密钥/);
  } finally { await server.close(); }
});

test("非交互终端拒绝读取密钥", async () => {
  const { readSecret } = await import("../src-ts/secret-input");
  if (!process.stdin.isTTY || !process.stderr.isTTY) await assert.rejects(readSecret("App Secret"), /交互终端/);
});

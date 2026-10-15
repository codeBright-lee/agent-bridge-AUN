import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runCoreHelp, runPluginCommand } from "../src-ts/cli-commands";

const plugin = { id: "demo", version: "1.2.3", displayName: "示例插件", status: "ready", capabilities: ["cli"] };
const commands = { protocolVersion: 1, plugin: "demo", version: "1.2.3", commands: [{ name: "list", summary: "列出项目", usage: "mab demo list", examples: ["mab demo list"] }] };
const commandResponse = { ok: true, message: "已列出", data: ["one"] };

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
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

function standardServer(onPost: (request: IncomingMessage, response: ServerResponse) => void = (_request, response) => json(response, commandResponse)) {
  return listen((request, response) => {
    if (request.url === "/api/plugins" && request.method === "GET") return json(response, { plugins: [plugin] });
    if (request.url === "/api/plugins/demo/commands" && request.method === "GET") return json(response, commands);
    if (request.url === "/api/plugins/demo/commands" && request.method === "POST") return onPost(request, response);
    response.statusCode = 404;
    response.end();
  });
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
    assert.match(result.stdout, /mab demo list/);
    assert.equal(posted, false);
  } finally { await server.close(); }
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
    const offline = await runCoreHelp(1, { timeoutMs: 20 });
    assert.match(offline.stdout, /mab start/);
    assert.doesNotMatch(offline.stdout, /demo：/);
  } finally { await server.close(); }
});

test("CLI 只按首个参数分派内置命令", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-dispatch-"));
  let received: unknown;
  const server = await standardServer(async (request, response) => {
    received = JSON.parse(await readBody(request));
    json(response, commandResponse);
  });
  try {
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "daemon-address.json"), JSON.stringify({ port: server.port }));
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

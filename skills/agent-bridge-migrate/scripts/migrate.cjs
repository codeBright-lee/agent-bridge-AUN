#!/usr/bin/env node
const { existsSync } = require("node:fs");
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");

const home = process.env.USERPROFILE || homedir();
const root = join(home, ".agent-bridge");
const pathsFile = join(root, "paths.json");
if (!existsSync(pathsFile)) throw new Error(`未找到 Agent Bridge 安装记录：${pathsFile}`);
const paths = JSON.parse(readFileSync(pathsFile, "utf8"));
const node = typeof paths.node === "string" && paths.node ? paths.node : process.execPath;
const cli = typeof paths.cli === "string" && paths.cli ? paths.cli : undefined;
if (!cli || !existsSync(cli)) throw new Error("未找到 Agent Bridge 后台入口，请先安装或升级后台");
const source = readFileSync(cli, "utf8");
if (!source.includes('args[0] === "migrate" && args[1] === "--check"')) throw new Error("当前后台不支持只读迁移预检，请先升级后台");

function run(args) {
  const result = spawnSync(node, [cli, ...args], { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  if (result.error) throw result.error;
  return { code: result.status ?? 1, output };
}

const preview = process.argv.includes("--preview");
const check = run(["migrate", "--check"]);
if (check.code !== 0) process.exit(check.code);
if (preview) process.exit(0);
const applied = run(["migrate"]);
if (applied.code === 0) process.exit(0);
if (/迁移暂缓|迁移尚未完成|清理暂缓|仍在使用|下次启动/.test(applied.output)) process.exit(2);
process.exit(applied.code);

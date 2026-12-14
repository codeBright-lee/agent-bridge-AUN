#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect, promisify } from "node:util";

const execute = promisify(execFile);
const expectedVersion = "__INSTALLER_VERSION__";
const expectedSourceCommit = "__SOURCE_COMMIT__";
const expectedPayloadSha256 = "__PAYLOAD_SHA256__";
const payloadName = "__PAYLOAD_NAME__";
const root = dirname(fileURLToPath(import.meta.url));
const home = process.env.USERPROFILE ?? homedir();
const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
const installRoot = join(local, "agent-bridge-aun");
const logFile = join(installRoot, "workbuddy-install.log");
const payloadPath = join(root, payloadName);
const help = `用法：node "${process.argv[1]}" --owner <Owner-AID> [--preview] [--no-desktop-restart] [--no-autostart]\n可由 DSH、WorkBuddy、其它桌面 Agent 或 SSH 在 Windows 本机执行；默认允许重启需要建立调试连接的办公客户端，请先保存工作。\n--no-autostart 跳过 aba 登录启动任务，并核验后移除本工程旧 mab 任务。`;

function options(argv) {
  const result = { preview: false, noDesktopRestart: false, noAutostart: false };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === "--preview") result.preview = true;
    else if (value === "--no-desktop-restart") result.noDesktopRestart = true;
    else if (["--allow-workbuddy-restart", "--allow-desktop-restart"].includes(value)) result.noDesktopRestart = false;
    else if (value === "--no-autostart") result.noAutostart = true;
    else if (value === "--owner") result.ownerAid = argv[++index];
    else if (value === "--help" || value === "-h") result.help = true;
    else throw new Error(`不支持的参数：${value}。\n${help}`);
  }
  if (result.ownerAid && !/^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$/.test(result.ownerAid)) throw new Error("Owner AID 格式无效。");
  if (!result.preview && !result.help && !result.ownerAid) throw new Error(`首次运行必须提供 Owner AID。\n${help}`);
  return result;
}

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function status(message) {
  const line = `${new Date().toISOString()} ${message}`;
  process.stdout.write(`${line}\n`);
  await appendFile(logFile, `${line}\r\n`, "utf8");
}

function containedPath(directory, file) {
  const result = resolve(directory, file);
  const rest = relative(resolve(directory), result);
  if (!rest || rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest)) throw new Error(`载荷清单包含无效路径：${file}`);
  return result;
}

async function runCaptured(file, argv, label, timeout = 180_000) {
  try {
    const { stdout, stderr } = await execute(file, argv, { cwd: installRoot, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" });
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  } catch (error) {
    if (error.stdout) process.stdout.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    throw new Error(`${label}失败，退出代码：${error.code ?? "未知"}。`, { cause: error });
  }
}

async function runInherited(file, argv) {
  const child = spawn(file, argv, { cwd: installRoot, windowsHide: true, stdio: "inherit" });
  return new Promise((resolveCode, reject) => {
    child.once("error", reject);
    child.once("close", code => resolveCode(code ?? 1));
  });
}

async function expandArchive(archive, destination) {
  const windows = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const powershell = join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const command = `Add-Type -AssemblyName System.IO.Compression.FileSystem;[System.IO.Compression.ZipFile]::ExtractToDirectory(${quote(archive)},${quote(destination)})`;
  try {
    await execute(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], { windowsHide: true, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`Windows 无法解压安装载荷：${error.stderr || error.message}`, { cause: error });
  }
}

async function main() {
  const config = options(process.argv.slice(2));
  if (config.help) { process.stdout.write(`${help}\n`); return 0; }
  if (process.platform !== "win32") throw new Error("该安装脚本只能在 Windows 本机运行，调用方可以是任意桌面 Agent 或 SSH。");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || major === 22 && minor < 16) throw new Error(`Node.js 版本过低：${process.version}；需要 22.16 或更高版本。`);

  await mkdir(installRoot, { recursive: true });
  await status(`Agent Bridge Node.js 安装入口启动：版本 ${expectedVersion}；运行时 ${process.version}；源码 ${expectedSourceCommit}。`);
  if (await hashFile(payloadPath) !== expectedPayloadSha256) throw new Error(`载荷 SHA-256 校验失败：${payloadPath}`);

  const temporaryRoot = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), `mab-workbuddy-${randomUUID()}-`));
  try {
    await status("正在解压并校验安装载荷。");
    await expandArchive(payloadPath, temporaryRoot);
    const node = join(temporaryRoot, "runtime", "node.exe");
    const entry = join(temporaryRoot, "node", "entry.js");
    const helper = join(temporaryRoot, "windows-host.exe");
    const bundlePath = join(temporaryRoot, "bundle.json");
    const packagePath = join(temporaryRoot, "app", "node_modules", "agent-bridge-aun", "package.json");
    const required = [node, entry, helper, bundlePath, packagePath, join(temporaryRoot, "script-files.json")];
    for (const file of required) await readFile(file);

    const bundle = JSON.parse(await readFile(bundlePath, "utf8"));
    const metadata = JSON.parse(await readFile(packagePath, "utf8"));
    if (bundle.installerVersion !== expectedVersion || bundle.sourceCommit !== expectedSourceCommit || bundle.packaging !== "script" || metadata.name !== "agent-bridge-aun" || metadata.version !== bundle.version) throw new Error("载荷清单、后台包名或版本不一致。");
    const nodeResult = await execute(node, ["--version"], { windowsHide: true, encoding: "utf8" });
    if (nodeResult.stdout.trim() !== `v${bundle.nodeVersion}`) throw new Error(`包内 Node.js 版本不匹配：${nodeResult.stdout.trim()}。`);
    if (await hashFile(helper) !== bundle.nativeSha256) throw new Error("Windows 系统辅助程序完整性校验失败。");
    const manifest = JSON.parse(await readFile(join(temporaryRoot, "script-files.json"), "utf8"));
    if (!Array.isArray(manifest) || manifest.length < 5) throw new Error("载荷文件校验清单无效。");
    const seenPaths = new Set();
    for (const file of manifest) {
      if (!file || typeof file.path !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256) || seenPaths.has(file.path)) throw new Error("载荷文件校验清单包含重复或无效项目。");
      seenPaths.add(file.path);
      if (await hashFile(containedPath(temporaryRoot, file.path)) !== file.sha256) throw new Error(`载荷文件校验失败：${file.path}`);
    }
    await runCaptured(node, [entry, "self-test"], "安装载荷自检");
    if (config.preview) { await status("预览验证通过，未停止后台、复制文件或开始自动关联。"); return 0; }

    await status("正在核对 Owner AID 与已有安装进度。");
    await runCaptured(node, [entry, "automatic-check", "--owner", config.ownerAid], "Owner AID 核对");
    const oldNode = join(installRoot, "runtime", "node.exe");
    const oldEntry = join(installRoot, "node", "entry.js");
    if (config.noAutostart) {
      await status("正在停止 Bridge 后台，并核验移除 aba 与旧 mab 登录任务；重启后可使用 aba start 手动启动。");
      await runCaptured(node, [entry, "stop", "--no-autostart"], "停止 Bridge 后台");
    } else {
      try {
        await readFile(oldNode);
        await readFile(oldEntry);
        await status("正在停止 Bridge 后台并释放安装文件。");
        await runCaptured(oldNode, [oldEntry, "stop"], "停止旧后台");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }

    await status("正在复制已校验的运行环境和后台文件。");
    for (const name of await readdir(temporaryRoot)) await cp(join(temporaryRoot, name), join(installRoot, name), { recursive: true, force: true });
    for (const file of manifest) {
      const destination = containedPath(installRoot, file.path);
      if (await hashFile(destination) !== file.sha256) throw new Error(`安装文件校验失败：${file.path}；尚未开始自动关联。`);
    }

    const installedNode = join(installRoot, "runtime", "node.exe");
    const installedEntry = join(installRoot, "node", "entry.js");
    await runCaptured(installedNode, [installedEntry, "self-test"], "安装后自检");
    await status("正在配置 Bridge 并自动关联办公 AI；下方会逐项显示进度。");
    const automaticArgs = [installedEntry, "automatic", "--owner", config.ownerAid];
    if (config.noDesktopRestart) automaticArgs.push("--no-desktop-restart");
    if (config.noAutostart) automaticArgs.push("--no-autostart");
    const code = await runInherited(installedNode, automaticArgs);
    if (code === 2) { await status("安装完成，部分办公 AI 关联未完成；已保留成功项，可重新运行脚本继续。"); return 2; }
    if (code !== 0) throw new Error(`自动关联未完成，Node.js 退出代码：${code}。`);
    await status(`安装与办公 AI 自动关联已完成；${config.noAutostart ? "未登记登录启动任务" : "Bridge 将在登录后自动启动"}；以后可在 ABWeb 绑定 AI 管家。`);
    return 0;
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

main().then(code => { process.exitCode = code; }).catch(async error => {
  const detail = inspect(error, { depth: 6, colors: false });
  const line = `${new Date().toISOString()} 安装失败：${detail}`;
  try { await mkdir(installRoot, { recursive: true }); await appendFile(logFile, `${line}\r\n`, "utf8"); } catch { /* 日志目录不可写时仍将错误输出到终端。 */ }
  process.stderr.write(`${line}\n完整日志：${logFile}\n`);
  process.exitCode = 1;
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);

test("Windows 后台重启的进程查询、清理和计划任务均不显示控制台", async t => {
  const root = await mkdtemp(join(tmpdir(), "mab-hidden-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = resolve(__dirname, "../src-ts/cli.js");
  const callsFile = join(root, "calls.json");
  await writeFile(join(root, "daemon-address.json"), JSON.stringify({ pid: 2147483000, port: 26107 }));
  const script = `
    const cp = require('node:child_process');
    const { promisify } = require('node:util');
    const calls = [];
    const command = ${JSON.stringify(`"${process.execPath}" "${cli}" start`)};
    cp.execFile = Object.assign(() => { throw new Error('不应绕过异步执行接口'); }, {
      [promisify.custom]: async (file, args, options) => {
        calls.push({ file, args, options });
        return { stdout: file === 'powershell.exe'
          ? args.includes('-Command') ? command : JSON.stringify([{ ProcessId: 2147483000, CommandLine: command }])
          : '', stderr: '' };
      }
    });
    Object.defineProperty(process, 'platform', { value: 'win32' });
    global.fetch = async () => ({ status: 503 });
    process.argv = [process.execPath, ${JSON.stringify(cli)}, 'restart'];
    process.on('exit', () => require('node:fs').writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls)));
    require(${JSON.stringify(cli)});
  `;
  await execute(process.execPath, ["-e", script], {
    env: { ...process.env, AGENT_BRIDGE_STATE_DIR: root }, windowsHide: true, timeout: 10_000,
  });
  const calls = JSON.parse(await readFile(callsFile, "utf8")) as Array<{ file: string; args: string[]; options: { windowsHide?: boolean } }>;
  assert.deepEqual(calls.map(call => call.file), ["powershell.exe", "powershell.exe", "taskkill.exe", "schtasks.exe", "schtasks.exe", "schtasks.exe"]);
  assert.ok(calls[3].args.includes("/End") && calls[3].args.includes("aba"));
  assert.ok(calls[4].args.includes("/End") && calls[4].args.includes("mab"));
  assert.ok(calls[5].args.includes("/Run") && calls[5].args.includes("aba"));
  for (const call of calls) assert.equal(call.options.windowsHide, true, `${call.file} 必须在创建时隐藏控制台`);
});

test("Windows 桌面路径探测和已托管进程清理均不显示控制台", async t => {
  const root = await mkdtemp(join(tmpdir(), "mab-hidden-desktop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = `
    const cp = require('node:child_process');
    const { promisify } = require('node:util');
    const calls = [];
    cp.execFile = Object.assign(() => { throw new Error('不应绕过异步执行接口'); }, {
      [promisify.custom]: async (file, args, options) => {
        calls.push({ file, args, options });
        return { stdout: 'C:\\\\Apps\\\\ChatGPT.exe\\r\\n', stderr: '' };
      }
    });
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const desktop = require(${JSON.stringify(resolve(__dirname, "../src-ts/plugins/desktop-launch.js"))});
    (async () => {
      const executable = await desktop.findChatgptExecutable();
      await desktop.terminateOwnedProcess({ pid: 2147483000, exitCode: null, signalCode: null });
      require('node:fs').writeFileSync(${JSON.stringify(join(root, "calls.json"))}, JSON.stringify({ executable, calls }));
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  await execute(process.execPath, ["-e", script], { windowsHide: true, timeout: 10_000 });
  const result = JSON.parse(await readFile(join(root, "calls.json"), "utf8"));
  assert.equal(result.executable, "C:\\Apps\\ChatGPT.exe");
  assert.deepEqual(result.calls.map((call: { file: string }) => call.file), ["powershell.exe", "taskkill.exe"]);
  for (const call of result.calls) assert.equal(call.options.windowsHide, true, `${call.file} 必须在创建时隐藏控制台`);
});

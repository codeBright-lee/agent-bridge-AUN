import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { paths, restoreMsiUpgrade } from "../installer/node/common";

test("Windows MSI 在没有 Node/PowerShell 的 PATH 中完成安装、修复、升级和可选清理卸载", { skip: process.platform !== "win32" || !process.env.MAB_WIX_EXE, timeout: 300_000 }, async () => {
  assert.ok(process.env.TMPDIR); assert.ok(process.env.LOCALAPPDATA);
  const root = await mkdtemp(join(process.env.TMPDIR, "node-msi-test-"));
  const name = root.split(/[\\/]/).at(-1)!;
  const install = join(process.env.LOCALAPPDATA, name), oldName = name + "-legacy", oldInstall = join(process.env.LOCALAPPDATA, oldName);
  const marker = join(root, "operations.jsonl"), relocated = join(root, "用户选择的程序目录");
  const encode = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
  const wxs = (await readFile("installer/Product.wxs", "utf8")).replaceAll('Name="agent-bridge-aun"', `Name="${name}"`).replaceAll('Key="Software\\agent-bridge-aun', `Key="Software\\${name}`).replaceAll('Key="Software\\mu-agent-bridge', `Key="Software\\${name}-legacy`).replaceAll("28B171A4-6783-4AE7-ABCB-5A88BB740C83", randomUUID()).replaceAll("C285FE6B-7D66-4913-91D0-A7BE182B1CD0", randomUUID()).replaceAll("39A9324C-7C89-48E8-BF87-360815E56D53", randomUUID()).replaceAll("117CF852-570D-4F10-9652-01710B68EBEF", randomUUID()).replaceAll('ProductName="agent-bridge-aun"', `ProductName="${name}"`).replaceAll('Name="agent-bridge-aun 安装维护"', `Name="${name} 安装维护"`);
  assert.ok(wxs.includes("'agent-bridge-aun'"), "隔离测试保留备份协议中的真实后台包名");
  const oldWxs = wxs.replace(`Id="INSTALLFOLDER" Name="${name}"`, `Id="INSTALLFOLDER" Name="${oldName}"`).replaceAll(`Key="Software\\${name}"`, `Key="Software\\${oldName}"`).replace(/Guid="[A-Fa-f0-9-]+"/g, () => `Guid="${randomUUID()}"`);
  await writeFile(join(root, "Product.wxs"), wxs);
  await writeFile(join(root, "OldProduct.wxs"), oldWxs);
  await cp(process.execPath, join(root, "node.exe"));
  // Windows 无窗口控制台仍可能报告 isTTY，直接核验实际窗口是否可见。
  const consoleProbe = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class ConsoleProbe{[DllImport("kernel32.dll")]public static extern bool FreeConsole();[DllImport("kernel32.dll")]public static extern bool AttachConsole(uint pid);[DllImport("kernel32.dll")]public static extern IntPtr GetConsoleWindow();[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);}';[ConsoleProbe]::FreeConsole()|Out-Null;[ConsoleProbe]::AttachConsole(PARENT_PID)|Out-Null;@{visible=[ConsoleProbe]::IsWindowVisible([ConsoleProbe]::GetConsoleWindow())}|ConvertTo-Json -Compress`;
  await writeFile(join(root, "entry.js"), `const cp=require('node:child_process'),path=require('node:path');const code=${JSON.stringify(consoleProbe)}.replace('PARENT_PID',String(process.pid));const probe=cp.spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{windowsHide:true,encoding:'utf8'});if(probe.status!==0)throw new Error('控制台窗口核验失败：'+probe.stderr);const consoleVisible=JSON.parse(probe.stdout.trim()).visible;require('node:fs').appendFileSync(${JSON.stringify(marker)},JSON.stringify({args:process.argv.slice(2),consoleVisible})+'\\n');`);
  const oldCli = "旧离线 MSI 后台入口";
  const oldBundle = { version: "1.0.0", sourceCommit: "a".repeat(40) };
  const source = join(root, "offline");
  await mkdir(source);
  await writeFile(join(source, "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: oldBundle.version }));
  await writeFile(join(source, "cli.js"), oldCli);
  await writeFile(join(source, "bundle.json"), JSON.stringify(oldBundle));
  const runtimeGuid = randomUUID(), scriptGuid = randomUUID();
  const component = (id: string, file: string) => `<Component Id="${id}" Guid="${randomUUID()}"><File Source="${encode(join(source, file))}"/><RegistryValue Root="HKCU" Key="Software\\${name}" Name="${id}" Type="integer" Value="1" KeyPath="yes"/></Component>`;
  const offline = `<Directory Id="App" Name="app"><Directory Id="Modules" Name="node_modules"><Directory Id="Backend" Name="agent-bridge-aun">${component("PackageC", "package.json")}<Directory Id="Dist" Name="dist"><Directory Id="SourceTs" Name="src-ts">${component("CliC", "cli.js")}</Directory></Directory></Directory></Directory></Directory>${component("BundleC", "bundle.json")}`;
  const fragment = (includeOffline: boolean) => `<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs"><Fragment><DirectoryRef Id="INSTALLFOLDER"><Directory Id="Runtime" Name="runtime"><Component Id="RuntimeC" Guid="${includeOffline ? randomUUID() : runtimeGuid}"><File Source="${encode(join(root, "node.exe"))}"/><RegistryValue Root="HKCU" Key="Software\\${name}" Name="Runtime" Type="integer" Value="1" KeyPath="yes"/></Component></Directory><Directory Id="Scripts" Name="node"><Component Id="ScriptC" Guid="${includeOffline ? randomUUID() : scriptGuid}"><File Source="${encode(join(root, "entry.js"))}"/><RegistryValue Root="HKCU" Key="Software\\${name}" Name="Script" Type="integer" Value="1" KeyPath="yes"/></Component></Directory>${includeOffline ? offline : ""}</DirectoryRef><ComponentGroup Id="NodePayload"><ComponentRef Id="RuntimeC"/><ComponentRef Id="ScriptC"/>${includeOffline ? '<ComponentRef Id="PackageC"/><ComponentRef Id="CliC"/><ComponentRef Id="BundleC"/>' : ""}</ComponentGroup></Fragment></Wix>`;
  const execute = promisify(execFile);
  const windows = process.env.SystemRoot ?? "C:\\Windows";
  const msiexec = join(windows, "System32", "msiexec.exe");
  const env = { ...process.env, PATH: "", DOTNET_ROLL_FORWARD: "Major" };
  let installed: string | undefined;
  async function build(version: string) {
    const file = join(root, version + ".msi");
    const payload = join(root, "Payload-" + version + ".wxs");
    await writeFile(payload, fragment(version === "1.0.0"));
    await execute(process.env.MAB_WIX_EXE!, ["build", join(root, version === "1.0.0" ? "OldProduct.wxs" : "Product.wxs"), payload, "-arch", "x64", "-d", "NativeHelperPath=" + (process.env.MAB_INSTALLER_NATIVE_HELPER ?? resolve("installer/native/windows-host.exe")), "-d", `ProductVersion=${version}`, "-o", file], { env: { ...process.env, DOTNET_ROLL_FORWARD: "Major" }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }); return file;
  }
  async function msi(operation: string, file: string, step: string, ...properties: string[]) {
    try { await execute(msiexec, [operation, file, "/qn", "/norestart", "/l*v", join(root, step + ".log"), ...properties], { env, timeout: 120_000 }); }
    catch (error) { throw new Error(`MSI ${step} 失败；日志：${join(root, step + ".log")}`, { cause: error }); }
  }
  async function assertFilesReleasedBeforeValidation(step: string) {
    const bytes = await readFile(join(root, step + ".log"));
    const log = bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "utf8");
    const release = log.indexOf("Doing action: ReleaseBridgeFiles");
    const validate = log.indexOf("Doing action: InstallValidate");
    assert.ok(release >= 0 && release < validate, step + " 应先清理后台再检查文件占用");
    assert.match(log.slice(release), /ReleaseBridgeFiles[.。]\s*(?:Return value|返回值) 1[.。]/);
  }
  try {
    const older = await build("1.0.0"), newer = await build("1.0.1");
    await msi("/i", older, "install"); installed = older;
    assert.ok(existsSync(join(oldInstall, "runtime", "node.exe")));
    assert.equal(await readFile(join(oldInstall, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "utf8"), oldCli);
    const beforeRepair = (await readFile(marker, "utf8")).trim().split(/\r?\n/).length;
    await msi("/fa", older, "repair");
    await assertFilesReleasedBeforeValidation("repair");
    const repairOperations = (await readFile(marker, "utf8")).trim().split(/\r?\n/).slice(beforeRepair).map(line => JSON.parse(line) as {args:string[];consoleVisible:boolean});
    assert.ok(repairOperations.some(({args}) => args[0] === "stop"), "修复前先释放包内 Node 及后台文件");
    assert.equal(await readFile(join(oldInstall, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "utf8"), oldCli);
    const updatedBundle = { ...oldBundle, version: "1.0.2" };
    await writeFile(join(oldInstall, "app", "node_modules", "agent-bridge-aun", "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: updatedBundle.version }));
    assert.deepEqual(JSON.parse(await readFile(join(oldInstall, "bundle.json"), "utf8")), oldBundle, "复现旧安装清单落后于已自动升级的后台");
    await msi("/i", newer, "upgrade"); installed = newer;
    await assertFilesReleasedBeforeValidation("upgrade");
    assert.equal(existsSync(join(install, "app", "node_modules", "agent-bridge-aun", "package.json")), false, "旧版 MSI 应移除自己登记的后台文件");
    assert.equal(existsSync(join(install, "bundle.json")), false);
    assert.deepEqual(JSON.parse(await readFile(join(install, ".msi-upgrade", "bundle.json"), "utf8")), updatedBundle);
    assert.deepEqual(JSON.parse(await readFile(join(install, ".msi-upgrade", "app", "node_modules", "agent-bridge-aun", "package.json"), "utf8")), { name: "agent-bridge-aun", version: updatedBundle.version });
    assert.equal(await readFile(join(install, ".msi-upgrade", "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "utf8"), oldCli);
    assert.equal(await restoreMsiUpgrade(paths(install)), true);
    assert.equal(await readFile(join(install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "utf8"), oldCli);
    assert.deepEqual(JSON.parse(await readFile(join(install, "bundle.json"), "utf8")), updatedBundle);
    assert.equal(existsSync(join(install, ".msi-upgrade")), false);
    const moved = await build("1.0.3");
    await msi("/i", moved, "relocate", "INSTALLFOLDER=" + relocated); installed = moved;
    assert.ok(existsSync(join(relocated, "runtime", "node.exe")), "升级必须采用用户选择的程序目录");
    assert.deepEqual(JSON.parse(await readFile(join(relocated, ".msi-upgrade", "bundle.json"), "utf8")), updatedBundle, "从旧根备份到用户选择的新根");
    assert.equal(await restoreMsiUpgrade(paths(relocated)), true);
    assert.equal(await readFile(join(relocated, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "utf8"), oldCli);
    await msi("/x", moved, "remove", "BRIDGE_REMOVE_BINDINGS=1", "BRIDGE_REMOVE_DATA=1"); installed = undefined;
    await assertFilesReleasedBeforeValidation("remove");
    assert.equal(existsSync(join(install, "runtime", "node.exe")), false);
    const operations = (await readFile(marker, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line) as {args:string[];consoleVisible:boolean});
    assert.ok(operations.every(entry => entry.consoleVisible === false), "MSI 维护动作不能显示控制台窗口");
    assert.ok(operations.some(({args}) => args[0] === "retire-exe"));
    assert.ok(operations.some(({args}) => args[0] === "stop"));
    assert.ok(operations.some(({args}) => args[0] === "uninstall" && args.includes("--remove-data=1") && args.includes("--remove-bindings=1")));
    assert.equal(operations.some(({args}) => args.includes("--launch")), false);
  } finally {
    try { if (installed) await msi("/x", installed, "cleanup"); }
    finally {
      // 测试入口只记日志，在线恢复的文件不归新 MSI 所有，由隔离测试负责移除。
      for (const directory of [install, relocated]) for (const file of ["app", "bundle.json", ".msi-upgrade"]) await rm(join(directory, file), { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
    console.log(`Windows MSI 隔离验收日志：${root}`);
    // 保留安装日志，便于查看 Windows Installer 的真实执行结果。
    for (const file of ["node.exe", "entry.js", "1.0.0.msi", "1.0.1.msi"]) await rm(join(root, file), { force: true });
  }
});

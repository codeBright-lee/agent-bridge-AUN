import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Windows MSI 在没有 Node/PowerShell 的 PATH 中完成安装、修复、升级和可选清理卸载", { skip: process.platform !== "win32" || !process.env.MAB_WIX_EXE, timeout: 300_000 }, async () => {
  assert.ok(process.env.TMPDIR); assert.ok(process.env.LOCALAPPDATA);
  const root = await mkdtemp(join(process.env.TMPDIR, "node-msi-test-"));
  const name = root.split(/[\\/]/).at(-1)!;
  const install = join(process.env.LOCALAPPDATA, name);
  const marker = join(root, "operations.jsonl");
  const encode = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
  const wxs = (await readFile("installer/Product.wxs", "utf8")).replaceAll("mu-agent-bridge", name).replaceAll("28B171A4-6783-4AE7-ABCB-5A88BB740C83", randomUUID()).replaceAll("CA8D644B-5E40-4DB8-A234-45DC0CCCD140", randomUUID()).replaceAll('Name="agent-bridge-aun"', `Name="${name}"`).replaceAll('Name="agent-bridge-aun 安装维护"', `Name="${name} 安装维护"`);
  await writeFile(join(root, "Product.wxs"), wxs);
  await cp(process.execPath, join(root, "node.exe"));
  await writeFile(join(root, "entry.js"), `require('node:fs').appendFileSync(${JSON.stringify(marker)},JSON.stringify(process.argv.slice(2))+'\\n');`);
  const fragment = `<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs"><Fragment><DirectoryRef Id="INSTALLFOLDER"><Directory Id="Runtime" Name="runtime"><Component Id="RuntimeC" Guid="${randomUUID()}"><File Source="${encode(join(root, "node.exe"))}"/><RegistryValue Root="HKCU" Key="Software\\${name}" Name="Runtime" Type="integer" Value="1" KeyPath="yes"/></Component></Directory><Directory Id="Scripts" Name="node"><Component Id="ScriptC" Guid="${randomUUID()}"><File Source="${encode(join(root, "entry.js"))}"/><RegistryValue Root="HKCU" Key="Software\\${name}" Name="Script" Type="integer" Value="1" KeyPath="yes"/></Component></Directory></DirectoryRef><ComponentGroup Id="NodePayload"><ComponentRef Id="RuntimeC"/><ComponentRef Id="ScriptC"/></ComponentGroup></Fragment></Wix>`;
  await writeFile(join(root, "Payload.wxs"), fragment);
  const execute = promisify(execFile);
  const windows = process.env.SystemRoot ?? "C:\\Windows";
  const msiexec = join(windows, "System32", "msiexec.exe");
  const env = { ...process.env, PATH: "", DOTNET_ROLL_FORWARD: "Major" };
  let installed: string | undefined;
  async function build(version: string) {
    const file = join(root, version + ".msi");
    await execute(process.env.MAB_WIX_EXE!, ["build", join(root, "Product.wxs"), join(root, "Payload.wxs"), "-arch", "x64", "-d", `ProductVersion=${version}`, "-o", file], { env: { ...process.env, DOTNET_ROLL_FORWARD: "Major" }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }); return file;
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
    assert.ok(existsSync(join(install, "runtime", "node.exe")));
    const beforeRepair = (await readFile(marker, "utf8")).trim().split(/\r?\n/).length;
    await msi("/fa", older, "repair");
    await assertFilesReleasedBeforeValidation("repair");
    const repairOperations = (await readFile(marker, "utf8")).trim().split(/\r?\n/).slice(beforeRepair).map(line => JSON.parse(line) as string[]);
    assert.ok(repairOperations.some(args => args[0] === "stop"), "修复前先释放包内 Node 及后台文件");
    await msi("/i", newer, "upgrade"); installed = newer;
    await assertFilesReleasedBeforeValidation("upgrade");
    await msi("/x", newer, "remove", "BRIDGE_REMOVE_BINDINGS=1", "BRIDGE_REMOVE_DATA=1"); installed = undefined;
    await assertFilesReleasedBeforeValidation("remove");
    assert.equal(existsSync(join(install, "runtime", "node.exe")), false);
    const operations = (await readFile(marker, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line) as string[]);
    assert.ok(operations.some(args => args[0] === "retire-exe"));
    assert.ok(operations.some(args => args[0] === "stop"));
    assert.ok(operations.some(args => args[0] === "uninstall" && args.includes("--remove-data=1") && args.includes("--remove-bindings=1")));
    assert.equal(operations.some(args => args.includes("--launch")), false);
  } finally {
    if (installed) await msi("/x", installed, "cleanup");
    console.log(`Windows MSI 隔离验收日志：${root}`);
    // 保留安装日志，便于查看 Windows Installer 的真实执行结果。
    for (const file of ["node.exe", "entry.js", "1.0.0.msi", "1.0.1.msi"]) await rm(join(root, file), { force: true });
  }
});

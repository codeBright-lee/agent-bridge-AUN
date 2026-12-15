import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

test("Windows 桌面 MSI 验证快捷方式默认值、四种开关组合、自选目录、修复、升级与卸载清理", { skip: process.platform !== "win32" || !process.env.MAB_WIX_EXE, timeout: 600_000 }, async () => {
  assert.ok(process.env.TMPDIR); assert.ok(process.env.LOCALAPPDATA);
  const run = promisify(execFile), root = await mkdtemp(join(process.env.TMPDIR, "desktop-shortcuts-"));
  const name = root.split(/[\\/]/).at(-1)!, windows = process.env.SystemRoot ?? "C:\\Windows";
  const install = join(process.env.LOCALAPPDATA, name), label = name + " 桌面", legacy = name + " 旧管理器";
  const shell = join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await run(shell, ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); @{programs=[Environment]::GetFolderPath('Programs');desktop=[Environment]::GetFolderPath('DesktopDirectory')} | ConvertTo-Json -Compress"]);
  const folders = JSON.parse(stdout.trim()) as { programs: string; desktop: string };
  assert.ok(folders.programs); assert.ok(folders.desktop);
  const shortcuts = [join(folders.programs, label + ".lnk"), join(folders.desktop, label + ".lnk")];
  const oldShortcuts = [folders.programs, folders.desktop].flatMap(folder => [join(folder, legacy + ".lnk"), join(folder, legacy + "2.lnk")]);
  let template = (await readFile("installer/Product.wxs", "utf8")).replaceAll('Name="agent-bridge-aun"', `Name="${name}"`).replaceAll('Key="Software\\agent-bridge-aun', `Key="Software\\${name}`).replaceAll('Key="Software\\mu-agent-bridge', `Key="Software\\${name}-legacy`).replaceAll("Agent Bridge 桌面管理器", legacy + "2").replaceAll("Agent Bridge 桌面", label).replaceAll("Agent Bridge 管理器", legacy).replaceAll("agent-bridge-aun 安装维护", name + " 安装维护");
  for (const guid of ["28B171A4-6783-4AE7-ABCB-5A88BB740C83", "C285FE6B-7D66-4913-91D0-A7BE182B1CD0", "39A9324C-7C89-48E8-BF87-360815E56D53", "117CF852-570D-4F10-9652-01710B68EBEF"]) template = template.replaceAll(guid, randomUUID());
  await writeFile(join(root, "Product.wxs"), template);
  await cp(process.execPath, join(root, "node.exe")); await writeFile(join(root, "entry.js"), "process.exitCode=0;");
  const encode = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
  const components: string[] = [];
  const file = (id: string, source: string, target: string) => {
    components.push(id);
    return `<Component Id="${id}" Guid="${randomUUID()}"><File Source="${encode(join(root, source))}" Name="${target}"/><RegistryValue Root="HKCU" Key="Software\\${name}" Name="${id}" Type="integer" Value="1" KeyPath="yes"/></Component>`;
  };
  const fragment = `<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs"><Fragment><DirectoryRef Id="INSTALLFOLDER"><Directory Id="Runtime" Name="runtime">${file("RuntimeFile", "node.exe", "node.exe")}</Directory><Directory Id="Node" Name="node">${file("EntryFile", "entry.js", "entry.js")}</Directory><Directory Id="Desktop" Name="desktop">${file("DesktopFile", "node.exe", "agent-bridge-desktop.exe")}</Directory></DirectoryRef><ComponentGroup Id="NodePayload">${components.map(id => `<ComponentRef Id="${id}"/>`).join("")}</ComponentGroup></Fragment></Wix>`;
  await writeFile(join(root, "Payload.wxs"), fragment);
  const env = { ...process.env, DOTNET_ROLL_FORWARD: "Major" }, msiexec = join(windows, "System32", "msiexec.exe");
  let installed: string | undefined;
  async function build(version: string) {
    const output = join(root, version + ".msi");
    await run(process.env.MAB_WIX_EXE!, ["build", join(root, "Product.wxs"), join(root, "Payload.wxs"), "-arch", "x64", "-d", "NativeHelperPath=" + (process.env.MAB_INSTALLER_NATIVE_HELPER ?? resolve("installer/native/windows-host.exe")), "-d", "DesktopEnabled=1", "-d", "ProductVersion=" + version, "-o", output], { env, timeout: 120_000 });
    return output;
  }
  async function msi(operation: string, file: string, step: string, properties: string[] = []) {
    const log = join(root, step + ".log");
    // MSI 的属性参数要求引号包住等号后的路径，不能由 Node 包住整个参数。
    const quotedProperties = properties.map(property => { const at = property.indexOf("="); return property.slice(0, at + 1) + '"' + property.slice(at + 1) + '"'; });
    try { await run(msiexec, [operation, '"' + file + '"', "/qn", "/norestart", "/l*v", '"' + log + '"', ...quotedProperties], { env, windowsVerbatimArguments: true, timeout: 120_000 }); }
    catch (error) { throw new Error("快捷方式 MSI 验证失败，日志：" + log, { cause: error }); }
  }
  function check(menu: boolean, desktop: boolean) { assert.deepEqual(shortcuts.map(existsSync), [menu, desktop]); }
  try {
    const first = await build("1.0.0"), next = await build("1.0.1");
    for (const [menu, desktop] of [[1, 1], [0, 0], [1, 0], [0, 1]]) {
      const step = `${menu}-${desktop}`;
      await msi("/i", first, "install-" + step, menu && desktop ? [] : [`BRIDGE_CREATE_STARTMENU=${menu}`, `BRIDGE_CREATE_DESKTOP=${desktop}`]); installed = first;
      assert.ok(existsSync(join(install, "desktop", "agent-bridge-desktop.exe"))); check(!!menu, !!desktop);
      await msi("/fa", first, "repair-" + step); check(!!menu, !!desktop);
      if (menu && desktop) {
        for (const shortcut of oldShortcuts) await writeFile(shortcut, "本隔离产品遗留的旧入口");
        await msi("/i", next, "upgrade", ["BRIDGE_CREATE_STARTMENU=0", "BRIDGE_CREATE_DESKTOP=1"]); installed = next;
        check(false, true); assert.deepEqual(oldShortcuts.map(existsSync), [false, false, false, false]);
      }
      await msi("/x", installed, "uninstall-" + step); installed = undefined; check(false, false);
    }
    const custom = join(root, "自选 程序目录");
    await msi("/i", first, "custom-install", [`INSTALLFOLDER=${custom}`]); installed = first;
    assert.ok(existsSync(join(custom, "desktop", "agent-bridge-desktop.exe")));
    const target = async () => {
      const escaped = shortcuts[1].replaceAll("'", "''");
      const result = await run(shell, ["-NoProfile", "-Command", `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); (New-Object -ComObject WScript.Shell).CreateShortcut('${escaped}').TargetPath`]);
      return result.stdout.trim();
    };
    assert.equal(await target(), join(custom, "desktop", "agent-bridge-desktop.exe"));
    await msi("/fa", first, "custom-repair");
    assert.equal(await target(), join(custom, "desktop", "agent-bridge-desktop.exe"));
    await msi("/i", next, "custom-upgrade"); installed = next;
    assert.equal(await target(), join(custom, "desktop", "agent-bridge-desktop.exe"));
    await msi("/x", next, "custom-uninstall"); installed = undefined;
    assert.equal(existsSync(join(custom, "desktop", "agent-bridge-desktop.exe")), false);
    check(false, false);
  } finally {
    if (installed) await msi("/x", installed, "cleanup");
    for (const shortcut of [...shortcuts, ...oldShortcuts]) await rm(shortcut, { force: true });
    console.log("Windows 快捷方式隔离验收日志：" + root);
  }
});

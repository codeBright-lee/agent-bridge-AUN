import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { qwenInstalledVersion, readQwenInstalledVersion } from "../src-ts/plugins/qwenwork/installed-version";
import * as installedVersion from "../src-ts/plugins/qwenwork/installed-version";
import * as desktopLaunch from "../src-ts/plugins/desktop-launch";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";

for (const build of ["26111801", "26111906"]) test(`千问安装版本保留真实构建号 ${build}`, () => {
  assert.equal(qwenInstalledVersion({ productVersion: "2.1.0.0", fileVersion: `2.1.0.${build}`, directory: `2.1.0-${build}` }), `2.1.0-${build}`);
});

test("千问安装元数据不一致或缺少构建证据时不猜测版本", () => {
  const metadata = { productVersion: "2.1.0.0", fileVersion: "2.1.0.26111801", directory: "2.1.0-26111801" };
  for (const replacement of [{ fileVersion: "2.1.0.26111906" }, { productVersion: "2.0.2.0" }, { directory: "2.1.0-26111906" }, { directory: "QwenWorkCN" }, { fileVersion: undefined }]) {
    assert.equal(qwenInstalledVersion({ ...metadata, ...replacement }), undefined);
  }
  assert.equal(qwenInstalledVersion({ productVersion: "2.0.2-26111211", fileVersion: "2.0.2.26111211", directory: "QwenWorkCN" }), "2.0.2-26111211");
  assert.equal(qwenInstalledVersion({ productVersion: "2.0.2-26111211", fileVersion: "2.0.2.26111211", directory: "1.2.5" }), undefined);
  assert.equal(qwenInstalledVersion({ productVersion: "1.2.5.0", fileVersion: "1.2.5.0", directory: "1.2.5" }), "1.2.5");
});

test("千问版本读取只读文件元数据并保留带引号的文件路径", async () => {
  const executable = "千问'安装/QwenWorkCN.exe";
  let calls = 0;
  const run = async (file: string, args: string[], options: { timeout: number; windowsHide: boolean }) => {
    calls++;
    assert.equal(file, "powershell.exe");
    assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(args[3], "base64").toString("utf16le");
    assert.ok(script.includes(`Get-Item -LiteralPath '${resolve(executable).replace(/'/g, "''")}'`));
    assert.ok(script.includes("$item.VersionInfo.FileVersion"));
    assert.deepEqual(options, { timeout: 10_000, windowsHide: true });
    return { stdout: JSON.stringify({ productVersion: "2.1.0.0", fileVersion: "2.1.0.26111801", directory: "2.1.0-26111801" }) };
  };
  assert.equal(await readQwenInstalledVersion(executable, "win32", run), "2.1.0-26111801");
  assert.equal(await readQwenInstalledVersion(executable, "linux", run), undefined);
  assert.equal(calls, 1);
  assert.equal(await readQwenInstalledVersion(executable, "win32", async () => ({ stdout: "null" })), undefined);
});

test("千问发布扫描使用完整安装构建号且不轮询 CDP", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.mock.method(desktopLaunch, "findWindowsExecutable", async () => "C:\\QwenWorkCN.exe");
  t.mock.method(installedVersion, "readQwenInstalledVersion", async () => "2.1.0-26111801");
  const plugin = new QwenworkPlugin() as any;
  plugin.context = { config: { desktopVersion: "2.1.0.0" } };
  plugin.client = { desktopIdentity: async () => { assert.fail("定时扫描不得轮询 CDP"); } };
  plugin.runningLayoutIdentity = { pluginId: "qwenwork", desktopVersion: "2.1.0-26111801", platform: "win32", channel: "stable", language: "zh-CN" };
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const versions = await plugin.desktopLayoutAdapter.versions();
    assert.deepEqual(versions.installed, versions.running);
    plugin.runningLayoutIdentity = undefined;
    assert.deepEqual(await plugin.desktopLayoutAdapter.versions(), { installed: versions.installed });
  } finally { Object.defineProperty(process, "platform", platform); }
});

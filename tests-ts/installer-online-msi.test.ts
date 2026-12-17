import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { paths, restoreMsiUpgrade } from "../installer/node/common";

test("桌面 MSI 完成页可上一步只读回看初始化记录", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  assert.match(wxs, /<CustomAction Id="ViewInstallationHistory"[^>]*--installation-history[^>]*Return="ignore"/);
  const finished = wxs.match(/<Dialog Id="FinishedDlg"[\s\S]*?<\/Dialog>/)?.[0] ?? "";
  assert.match(finished, /<Control Id="Back"[^>]*Text="上一步"[^>]*HideCondition="REMOVE OR BRIDGE_ACTION=&quot;modify&quot;"/);
  assert.match(finished, /<Publish Event="DoAction" Value="ViewInstallationHistory"/);
});

const load = () => (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-installer.mjs")).href);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function upgradeAction() {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  const action = wxs.match(/<CustomAction Id="PreserveBridgePayload"[^>]*ExeCommand="([^"]*)"[^>]*\/>/);
  assert.ok(action, "旧 MSI 移除后台前必须保留可回滚载荷");
  assert.match(action[0], /Return="check"/);
  assert.doesNotMatch(action[0], /Execute="deferred"/);
  const command = action[1].replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const script = command.match(/^run-hidden "\[BRIDGE_ACTION_ROOT\]runtime\\node\.exe" -e "([^"]+)" "\[BRIDGE_ACTION_ROOT\]\." "\[INSTALLFOLDER\]\."$/);
  assert.ok(script, "必须通过无窗口宿主调用旧版 Node.js，并避免安装目录尾反斜杠影响引号");
  assert.doesNotMatch(script[1], /[\[\]]/, "备份脚本不能把 JS 方括号当作 MSI 属性展开");
  return (install: string, destination = install) => promisify(execFile)(process.execPath, ["-e", script[1], install, destination]);
}

async function fixture() {
  assert.ok(process.env.TMPDIR);
  const directory = await mkdtemp(join(process.env.TMPDIR, "online-msi-"));
  const project = join(directory, "project"), runtime = join(directory, "runtime"), staging = join(directory, "payload");
  const native = join(directory, "windows-host.exe");
  for (const folder of ["installer", "dist/installer/node/nested"]) await mkdir(join(project, folder), { recursive: true });
  await mkdir(join(runtime, "node_modules", "npm", "bin"), { recursive: true });
  await writeFile(join(runtime, "node.exe"), "官方 Node.js 测试文件");
  await writeFile(join(runtime, "node_modules", "npm", "bin", "npm-cli.js"), "npm 测试文件");
  await writeFile(join(project, "dist", "installer", "node", "entry.js"), "安装入口");
  await writeFile(join(project, "dist", "installer", "node", "nested", "extra.js"), "其它安装脚本");
  await writeFile(join(project, "dist", "installer", "node", "entry.js.map"), "构建调试文件");
  await writeFile(join(project, "installer", "uninstall.ps1"), "卸载入口");
  await writeFile(join(project, "installer", "WindowsHost.cpp"), "原生程序源码");
  await writeFile(native, "原生程序测试文件");
  await writeFile(native + ".json", JSON.stringify({ sourceSha256: digest("原生程序源码"), binarySha256: digest("原生程序测试文件") }));
  const options = { "source-commit": "a".repeat(40), "installer-version": "1.0.113", "native-helper": native };
  return { directory, project, runtime, staging, native, options, close: () => rm(directory, { recursive: true, force: true }) };
}

async function portableFixture() {
  const f = await fixture(), execute = promisify(execFile), desktop = join(f.directory, "desktop"), portable = join(f.directory, "portable"), mobile = join(f.directory, "mobile");
  const scripts = join(f.project, "scripts"); await mkdir(scripts);
  for (const name of ["build-installer.mjs", "build-desktop.mjs", "build-desktop-portable.mjs", "build-desktop-mobile.mjs"]) await cp(join("scripts", name), join(scripts, name));
  const lock = { protocolVersion: 1, rid: "win-x64", sourceCommit: "b".repeat(40), serverFiles: { "bin.mjs": digest("export {};"), "claude-history-worker.mjs": digest("export {};") }, runtime: { files: { "node.exe": digest("手机运行时") } }, sourceFiles: { LICENSE: digest("许可"), "apps/server/dist/client/third-party-licenses.json": digest("{}") }, roots: {}, packages: {} };
  await writeFile(join(scripts, "desktop-mobile.lock.json"), JSON.stringify(lock));
  const mobileFiles: Record<string, string> = { "server/bin.mjs": "export {};", "server/claude-history-worker.mjs": "export {};", "runtime/node.exe": "手机运行时", "licenses/T3-LICENSE": "许可", "licenses/third-party-licenses.json": "{}" };
  for (const [name, value] of Object.entries(mobileFiles)) { await mkdir(join(mobile, name, ".."), { recursive: true }); await writeFile(join(mobile, name), value); }
  await writeFile(join(mobile, "provenance.json"), JSON.stringify({ protocolVersion: 1, rid: lock.rid, sourceCommit: lock.sourceCommit, manifestSha256: digest(JSON.stringify(lock)), files: Object.fromEntries(Object.entries(mobileFiles).map(([name, value]) => [name, digest(value)])) }));
  await mkdir(join(f.project, "installer/node")); await mkdir(join(f.project, "desktop/AgentBridge.Desktop"), { recursive: true });
  await writeFile(join(f.project, "desktop/AgentBridge.Desktop/Program.cs"), "桌面源码");
  const desktopProject = "<Project><Version>1.0.113</Version></Project>";
  await writeFile(join(f.project, "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj"), desktopProject);
  await writeFile(join(f.project, "package.json"), '{"version":"1.0.113"}'); await writeFile(join(f.project, ".gitignore"), "dist/\n");
  for (const name of ["entry", "desktop"]) {
    await writeFile(join(f.project, "installer/node", name + ".ts"), "export {};");
    await writeFile(join(f.project, "dist/installer/node", name + ".js"), "module.exports={ws:require('ws'),qrcode:require('qrcode')};");
  }
  await writeFile(join(f.project, "dist/installer/node/nested/extra.js"), "module.exports={};");
  const dependencies = join(f.directory, "dependencies");
  for (const name of ["ws", "qrcode"]) {
    await mkdir(join(dependencies, name), { recursive: true });
    await writeFile(join(dependencies, name, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "index.js" }));
    await writeFile(join(dependencies, name, "index.js"), "module.exports={loaded:true};");
  }
  await execute("git", ["init", "--quiet"], { cwd: f.project }); await execute("git", ["add", "."], { cwd: f.project });
  await execute("git", ["-c", "user.name=MSI测试", "-c", "user.email=msi@example.invalid", "commit", "--quiet", "-m", "建立完整载荷测试"], { cwd: f.project });
  f.options["source-commit"] = (await execute("git", ["rev-parse", "HEAD"], { cwd: f.project })).stdout.trim();
  await mkdir(desktop);
  const names = ["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json", "agent-bridge-desktop.runtimeconfig.json", "hostfxr.dll", "hostpolicy.dll", "coreclr.dll", "System.Private.CoreLib.dll", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll"];
  for (const name of names) await writeFile(join(desktop, name), name);
  await writeFile(join(desktop, "desktop-build.json"), JSON.stringify({ version: "1.0.113", protocolVersion: 1, rid: "win-x64", sourceCommit: f.options["source-commit"], sourceFiles: { "desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj": digest(desktopProject), "desktop/AgentBridge.Desktop/Program.cs": digest("桌面源码") }, files: Object.fromEntries(names.map(name => [name, digest(name)])) }));
  const importer = new Function("url", "return import(url)") as (url: string) => Promise<any>;
  const builder = await importer(pathToFileURL(join(scripts, "build-desktop-portable.mjs")).href);
  await builder.prepareDesktopPortable(f.project, { desktop, runtime: f.runtime, dependencies, mobile, output: portable, "native-helper": f.native, "source-commit": f.options["source-commit"] });
  const installer = await importer(pathToFileURL(join(scripts, "build-installer.mjs")).href);
  return { ...f, portable, installer, execute };
}

async function offlinePayload(install: string) {
  const backend = join(install, "app", "node_modules", "agent-bridge-aun");
  const bundle = { version: "1.0.107", sourceCommit: "a".repeat(40) };
  await mkdir(join(backend, "dist", "src-ts"), { recursive: true });
  await writeFile(join(backend, "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: bundle.version }));
  await writeFile(join(backend, "dist", "src-ts", "cli.js"), "旧后台入口");
  await writeFile(join(install, "bundle.json"), JSON.stringify(bundle));
  return bundle;
}

test("在线 MSI 构建入口可独立验证输入，不要求后台 tgz", async () => {
  const { validateInstallerOptions } = await load();
  const options = { "source-commit": "a".repeat(40), "installer-version": "1.0.113", "native-helper": "windows-host.exe" };
  assert.doesNotThrow(() => validateInstallerOptions(options));
  for (const name of ["source-commit", "installer-version", "native-helper"] as const) {
    assert.throws(() => validateInstallerOptions({ ...options, [name]: "" }), /source-commit.*installer-version.*native-helper/);
  }
  assert.throws(() => validateInstallerOptions({ ...options, "source-commit": "不完整提交" }), /source-commit/);
  assert.throws(() => validateInstallerOptions({ ...options, "installer-version": "1.0" }), /installer-version/);
});

test("在线 MSI 只准备运行时、编译安装脚本、辅助程序、卸载入口和来源清单", async () => {
  const { prepareOnlinePayload, payloadFragment } = await load();
  const f = await fixture();
  try {
    const metadata = await prepareOnlinePayload(f.project, f.runtime, f.staging, f.options);
    assert.deepEqual((await readdir(f.staging)).sort(), ["install-source.json", "node", "runtime", "uninstall.ps1", "windows-host.exe"]);
    assert.equal(await readFile(join(f.staging, "node", "nested", "extra.js"), "utf8"), "其它安装脚本");
    assert.deepEqual((await readdir(join(f.staging, "node"))).sort(), ["entry.js", "nested"]);
    assert.equal(await readFile(join(f.staging, "runtime", "node_modules", "npm", "bin", "npm-cli.js"), "utf8"), "npm 测试文件");
    assert.equal(await readFile(join(f.staging, "uninstall.ps1"), "utf8"), "卸载入口");
    assert.deepEqual(metadata, {
      packaging: "msi-online", installerVersion: "1.0.113", sourceCommit: "a".repeat(40),
      nodeVersion: "22.16.0", nodeArchiveSha256: "21c2d9735c80b8f86dab19305aa6a9f6f59bbc808f68de3eef09d5832e3bfbbd",
      nativeSourceSha256: digest("原生程序源码"), nativeSha256: digest("原生程序测试文件"),
    });
    assert.deepEqual(JSON.parse(await readFile(join(f.staging, "install-source.json"), "utf8")), metadata);
    const { fragment, files } = await payloadFragment(f.staging);
    assert.equal(files, 7);
    assert.equal((fragment.match(/<RegistryValue /g) ?? []).length, files, "每个文件都由 MSI 的独立组件维护");
    assert.match(fragment, /Guid="1f366dce-c437-af99-32c8-7a6ed0aa6aab"/, "新目录使用新的 Node 组件标识");
    assert.match(fragment, /uninstall\.ps1/);
    assert.match(fragment, /install-source\.json/);
    assert.doesNotMatch(fragment, /bundle\.json|app\/node_modules|entry\.js\.map/);
  } finally { await f.close(); }
});

test("在线 MSI 拒绝原生辅助程序与源码或校验标记不一致", async () => {
  const { prepareOnlinePayload } = await load();
  const f = await fixture();
  try {
    await writeFile(join(f.project, "installer", "WindowsHost.cpp"), "更新后的源码");
    await assert.rejects(prepareOnlinePayload(f.project, f.runtime, f.staging, f.options), /本次源码不一致/);
    await writeFile(join(f.project, "installer", "WindowsHost.cpp"), "原生程序源码");
    await writeFile(f.native, "未同步标记的程序");
    await assert.rejects(prepareOnlinePayload(f.project, f.runtime, f.staging, f.options), /文件校验失败/);
  } finally { await f.close(); }
});

test("MSI 在线维护保留升级标识、可见向导和文件释放顺序", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  assert.match(wxs, /UpgradeCode="28B171A4-6783-4AE7-ABCB-5A88BB740C83"/);
  assert.match(wxs, /Id="Launcher" Guid="C285FE6B-7D66-4913-91D0-A7BE182B1CD0"/);
  assert.match(wxs, /<CustomAction Id="LaunchWizard"[^>]*--launch setup/);
  assert.match(wxs, /<Custom Action="ReleaseBridgeFiles" Before="PreserveBridgePayload"/);
  assert.match(wxs, /<Custom Action="PreserveBridgePayload" Before="InstallValidate" Condition="WIX_UPGRADE_DETECTED"/);
  assert.match(wxs, /<Custom Action="CleanupBridge" Before="RemoveFiles"/);
  assert.match(wxs, /<Dialog Id="InstallWelcomeDlg"/);
  assert.match(wxs, /下载后台.*初始化身份.*桌面 Agent/);
  assert.match(wxs, /Name="ProductCode" Type="string" Value="\[ProductCode\]"/);
  assert.match(wxs, /Name="InstallLocation" Type="string" Value="\[INSTALLFOLDER\]"/);
  assert.ok(wxs.includes('<SetProperty Id="ARPINSTALLLOCATION" Value="[INSTALLFOLDER]" After="CostFinalize"'), "安装路径属性必须在 MSI 解析目录后设置");
});

test("MSI 提供安装目录选择并在完成页之前等待独立初始化，静默安装也执行初始化", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  assert.match(wxs, /Type="PathEdit"[^>]*Property="INSTALLFOLDER"/);
  assert.match(wxs, /Type="DirectoryList"[^>]*Property="INSTALLFOLDER"/);
  assert.match(wxs, /Event="SetTargetPath" Value="INSTALLFOLDER"/);
  assert.match(wxs, /Text="[^\"]*\[INSTALLFOLDER\]desktop\\agent-bridge-desktop.exe/);
  assert.match(wxs, /RegistrySearch[^>]*Key="Software\\agent-bridge-aun"[^>]*Name="InstallLocation"/);
  assert.match(wxs, /<CustomAction Id="LaunchWizard"[^>]*--install[^>]*Return="check"/);
  assert.match(wxs, /<Custom Action="InitializeSilent" After="InstallFinalize"/);
  assert.doesNotMatch(wxs, /请在桌面程序中完成/);
});

test("升级显示可修改目录，并独立保留旧目录供备份与释放文件", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  const upgrade = wxs.match(/<Dialog Id="UpgradeWelcomeDlg"[\s\S]*?<\/Dialog>/)![0];
  assert.match(upgrade, /Type="PathEdit"[^>]*Property="INSTALLFOLDER"/);
  assert.match(upgrade, /Event="SetTargetPath" Value="INSTALLFOLDER"/);
  assert.match(wxs, /Property Id="BRIDGE_EXISTING_ROOT" Secure="yes"/);
  assert.doesNotMatch(wxs, /<Property Id="INSTALLFOLDER"[^>]*>\s*<RegistrySearch/, "注册表搜索不能覆盖用户选择的新目录");
  assert.match(wxs, /<SetProperty Id="INSTALLFOLDER" Value="\[BRIDGE_EXISTING_ROOT\]"[^>]*Condition="NOT INSTALLFOLDER AND BRIDGE_EXISTING_ROOT"/);
  assert.match(wxs, /Id="UseExistingBridgeRoot" Directory="BRIDGE_ACTION_ROOT" Value="\[BRIDGE_EXISTING_ROOT\]"/);
  assert.match(wxs, /Action="UseExistingBridgeRoot" Before="UseLegacyBridgeRoot"/);
});

test("MSI 的 Node 维护动作由包内无控制台宿主执行，升级前不依赖已安装的辅助程序", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  const actions = [...wxs.matchAll(/<CustomAction\s[^>]*ExeCommand="([^"]*)"[^>]*\/>/g)]
    .filter(action => action[1].includes("runtime\\node.exe"));
  assert.equal(actions.length, 10);
  for (const action of actions) {
    assert.match(action[0], /BinaryRef="WindowsHost"/, "MSI 应从自身提取宿主，避免修复或升级时入口缺失");
    assert.ok(action[1].startsWith("run-hidden &quot;"), "MSI 不应直接创建 Node 控制台");
  }
  assert.match(wxs, /<Binary Id="WindowsHost" SourceFile="\$\(var\.NativeHelperPath\)"/);
});

test("旧程序根的升级备份交给新目录恢复，不在新目录启动尚未安装的Node", async () => {
  const preserve = await upgradeAction();
  const f = await fixture(), old = join(f.directory, "mu-agent-bridge"), target = join(f.directory, "agent-bridge-aun");
  try {
    await offlinePayload(old);
    await preserve(old, target);
    assert.ok(await readFile(join(target, ".msi-upgrade", "app", "node_modules", "agent-bridge-aun", "package.json")));
    assert.ok(await readFile(join(old, "bundle.json")), "备份不删除旧根文件");
    const wxs = await readFile("installer/Product.wxs", "utf8");
    assert.match(wxs, /RegistrySearch[^>]*Key="Software\\mu-agent-bridge"[^>]*Name="InstallLocation"/);
    assert.match(wxs, /Id="ReleaseBridgeFiles" BinaryRef="WindowsHost"/);
    assert.match(wxs, /Action="UseLegacyBridgeRoot" Before="CloseDesktop"/);
  } finally { await f.close(); }
});

test("旧 MSI 升级备份可在失败后复用，保留原文件且不覆盖完整备份", async () => {
  const preserve = await upgradeAction();
  const f = await fixture(), install = join(f.directory, "旧安装 目录");
  try {
    const bundle = await offlinePayload(install);
    await mkdir(join(install, "app", "nested"), { recursive: true });
    await writeFile(join(install, "app", "nested", "package.json"), "旧后台及依赖");
    await writeFile(join(install, "maintenance.log"), "维护记录");
    await preserve(install);
    assert.deepEqual((await readdir(join(install, ".msi-upgrade"))).sort(), ["app", "bundle.json"]);
    assert.equal(await readFile(join(install, ".msi-upgrade", "app", "nested", "package.json"), "utf8"), "旧后台及依赖");
    assert.deepEqual(JSON.parse(await readFile(join(install, ".msi-upgrade", "bundle.json"), "utf8")), bundle);
    assert.equal(await readFile(join(install, "app", "nested", "package.json"), "utf8"), "旧后台及依赖");
    await writeFile(join(install, "app", "nested", "package.json"), "当前文件已变化");
    await preserve(install);
    assert.equal(await readFile(join(install, ".msi-upgrade", "app", "nested", "package.json"), "utf8"), "旧后台及依赖");
    assert.equal(await readFile(join(install, "app", "nested", "package.json"), "utf8"), "当前文件已变化");
    await rm(join(install, "app"), { recursive: true });
    await rm(join(install, "bundle.json"));
    await preserve(install);
    assert.deepEqual(JSON.parse(await readFile(join(install, ".msi-upgrade", "bundle.json"), "utf8")), bundle);
  } finally { await f.close(); }
});

test("已有升级备份无效或与当前后台来源不同则保留并拒绝升级", async () => {
  const preserve = await upgradeAction();
  const f = await fixture(), install = join(f.directory, "核对旧备份");
  try {
    const bundle = await offlinePayload(install);
    await preserve(install);
    for (const changed of [{ ...bundle, version: "1.0.108" }, { ...bundle, sourceCommit: "b".repeat(40) }]) {
      await writeFile(join(install, "bundle.json"), JSON.stringify(changed));
      await writeFile(join(install, "app", "node_modules", "agent-bridge-aun", "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: changed.version }));
      await assert.rejects(preserve(install), /备份与当前后台不一致/);
      assert.deepEqual(JSON.parse(await readFile(join(install, ".msi-upgrade", "bundle.json"), "utf8")), bundle);
    }
    await writeFile(join(install, "bundle.json"), JSON.stringify(bundle));
    const backend = join(install, ".msi-upgrade", "app", "node_modules", "agent-bridge-aun");
    for (const changed of [{ name: "other-package", version: bundle.version }, { name: "agent-bridge-aun", version: "1.0.108" }]) {
      await writeFile(join(backend, "package.json"), JSON.stringify(changed));
      await assert.rejects(preserve(install), /升级备份不完整/);
    }
    await writeFile(join(backend, "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: bundle.version }));
    await rm(join(backend, "dist", "src-ts", "cli.js"));
    await assert.rejects(preserve(install));
    assert.equal(await readFile(join(install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "utf8"), "旧后台入口");
    assert.ok((await readdir(install)).includes(".msi-upgrade"));
  } finally { await f.close(); }
});

test("后台自动升级后旧安装清单不阻止 MSI 备份和恢复，且不改写原载荷", async () => {
  const preserve = await upgradeAction();
  const f = await fixture(), install = join(f.directory, "自动升级过的安装");
  try {
    const original = await offlinePayload(install);
    const metadata = { name: "agent-bridge-aun", version: "1.0.113" };
    await writeFile(join(install, "app", "node_modules", "agent-bridge-aun", "package.json"), JSON.stringify(metadata));
    const expected = { ...original, version: metadata.version };
    await preserve(install);
    assert.deepEqual(JSON.parse(await readFile(join(install, ".msi-upgrade", "bundle.json"), "utf8")), expected);
    assert.deepEqual(JSON.parse(await readFile(join(install, "bundle.json"), "utf8")), original);
    await preserve(install);
    await rm(join(install, "app"), { recursive: true });
    await rm(join(install, "bundle.json"));
    assert.equal(await restoreMsiUpgrade(paths(install)), true);
    assert.deepEqual(JSON.parse(await readFile(join(install, "bundle.json"), "utf8")), expected);
    assert.deepEqual(JSON.parse(await readFile(join(install, "app", "node_modules", "agent-bridge-aun", "package.json"), "utf8")), metadata);
  } finally { await f.close(); }
});

test("升级缺少旧后台或清单时跳过备份", async () => {
  const preserve = await upgradeAction();
  const f = await fixture();
  try {
    for (const missing of ["app", "bundle.json"]) {
      const install = join(f.directory, "缺少" + missing);
      await mkdir(install, { recursive: true });
      if (missing !== "app") await mkdir(join(install, "app"));
      if (missing !== "bundle.json") await writeFile(join(install, "bundle.json"), "旧来源清单");
      await preserve(install);
      await assert.rejects(readFile(join(install, ".msi-upgrade", "bundle.json")), { code: "ENOENT" });
    }
  } finally { await f.close(); }
});

test("升级备份复制失败会清除本次不完整备份，保留原载荷以便重试", async () => {
  const preserve = await upgradeAction();
  const f = await fixture(), install = join(f.directory, "待重试安装");
  try {
    const bundle = await offlinePayload(install);
    await rm(join(install, "bundle.json"));
    await mkdir(join(install, "bundle.json"));
    await assert.rejects(preserve(install));
    assert.equal(await readFile(join(install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), "utf8"), "旧后台入口");
    assert.ok(!(await readdir(install)).includes(".msi-upgrade"));
    await rm(join(install, "bundle.json"), { recursive: true });
    await writeFile(join(install, "bundle.json"), JSON.stringify(bundle));
    await preserve(install);
    assert.deepEqual(JSON.parse(await readFile(join(install, ".msi-upgrade", "bundle.json"), "utf8")), bundle);
  } finally { await f.close(); }
});

test("MSI 拒绝只提供裸桌面且没有依赖和共享服务端的载荷", async () => {
  const { prepareOnlinePayload } = await load(), f = await fixture();
  try { await assert.rejects(prepareOnlinePayload(f.project, f.runtime, f.staging, { ...f.options, desktop: f.directory }), /desktop-portable|完整便携/); }
  finally { await f.close(); }
});

test("MSI 使用完整便携载荷并真实加载维护模块，保留自己的运行时、来源和卸载脚本", async () => {
  const f = await portableFixture();
  try {
    await writeFile(join(f.runtime, "node.exe"), "MSI 专用运行时");
    const metadata = await f.installer.prepareOnlinePayload(f.project, f.runtime, f.staging, { ...f.options, "desktop-portable": f.portable });
    assert.equal(await readFile(join(f.staging, "runtime/node.exe"), "utf8"), "MSI 专用运行时");
    assert.equal(await readFile(join(f.staging, "uninstall.ps1"), "utf8"), "卸载入口");
    assert.equal(metadata.packaging, "msi-online"); assert.equal(metadata.desktop.sourceCommit, f.options["source-commit"]);
    assert.equal(JSON.parse(await readFile(join(f.staging, "install-source.json"), "utf8")).packaging, "msi-online");
    for (const name of ["desktop/agent-bridge-desktop.exe", "node_modules/ws/index.js", "node_modules/qrcode/index.js", "mobile/provenance.json", "mobile/server/bin.mjs", "windows-host.exe.json"]) assert.ok((await readFile(join(f.staging, name))).length, name);
    const result = await f.execute(process.execPath, ["-e", "const d=require('./node/desktop.js');if(!d.ws.loaded||!d.qrcode.loaded)process.exit(1);"], { cwd: f.staging });
    assert.equal(result.stderr, "");
  } finally { await f.close(); }
});

test("MSI 完整载荷拒绝缺手机、错误来源和不可加载依赖", async () => {
  for (const invalid of ["mobile", "source", "dependency"]) {
    const f = await portableFixture();
    try {
      const path = join(f.portable, "portable-build.json"), manifest = JSON.parse(await readFile(path, "utf8"));
      if (invalid === "mobile") { await rm(join(f.portable, "mobile"), { recursive: true }); delete manifest.mobile; for (const name of Object.keys(manifest.files)) if (name.startsWith("mobile/")) delete manifest.files[name]; }
      if (invalid === "source") manifest.sourceCommit = "f".repeat(40);
      if (invalid === "dependency") { const content = "require('./缺少配套');"; await writeFile(join(f.portable, "node_modules/ws/index.js"), content); manifest.files["node_modules/ws/index.js"] = digest(content); }
      await writeFile(path, JSON.stringify(manifest));
      await assert.rejects(f.installer.prepareOnlinePayload(f.project, f.runtime, f.staging, { ...f.options, "desktop-portable": f.portable }), /手机|源码|提交|无法加载/);
    } finally { await f.close(); }
  }
});

test("桌面登录入口仅在真正卸载清理，大版本升级保留用户设置", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  assert.doesNotMatch(wxs, /<RemoveRegistryValue[^>]*Name="AgentBridge\.Desktop"/);
  assert.match(wxs, /<CustomAction Id="RemoveDesktopLogin"[^>]*--remove-login-start/);
  assert.match(wxs, /<Custom Action="RemoveDesktopLogin"[^>]*Condition="REMOVE=&quot;ALL&quot; AND NOT UPGRADINGPRODUCTCODE"/);
});

test("MSI 两种快捷方式独立默认勾选并支持静默关闭，卸载清理和升级去除旧入口", async () => {
  const wxs = await readFile("installer/Product.wxs", "utf8");
  for (const [option, component, folder] of [["STARTMENU", "StartMenuShortcut", "ProgramMenuFolder"], ["DESKTOP", "DesktopShortcut", "DesktopFolder"]]) {
    assert.match(wxs, new RegExp(`<Property Id="BRIDGE_CREATE_${option}" Value="1" Secure="yes"`));
    assert.equal((wxs.match(new RegExp(` Property="BRIDGE_CREATE_${option}"`, "g")) ?? []).length, 1, "同一 MSI CheckBox 属性只能定义一次，其它页面引用已有属性");
    assert.match(wxs, new RegExp(`<Component Id="${component}"[^>]*Condition="BRIDGE_CREATE_${option}=&quot;1&quot;"`));
    assert.match(wxs, new RegExp(`<Shortcut Id="${component}" Directory="${folder}" Name="Agent Bridge 桌面" Target="\\[INSTALLFOLDER\\]desktop\\\\agent-bridge-desktop.exe"`));
    for (const dialog of ["InstallWelcomeDlg", "UpgradeWelcomeDlg"]) {
      const body = wxs.match(new RegExp(`<Dialog Id="${dialog}"[\\s\\S]*?<\\/Dialog>`))![0];
      assert.match(body, new RegExp(`Type="CheckBox"[^>]*(?:Property|CheckBoxPropertyRef)="BRIDGE_CREATE_${option}"`));
    }
    assert.match(wxs, new RegExp(`<ComponentRef Id="${component}"`));
  }
  assert.match(wxs, /<RemoveFile [^>]*Name="Agent Bridge 管理器.lnk"[^>]*Directory="ProgramMenuFolder"[^>]*On="both"/);
  assert.match(wxs, /<RemoveFile [^>]*Name="Agent Bridge 管理器.lnk"[^>]*Directory="DesktopFolder"[^>]*On="both"/);
  for (const folder of ["ProgramMenuFolder", "DesktopFolder"]) assert.match(wxs, new RegExp(`<RemoveFile [^>]*Name="Agent Bridge 桌面管理器.lnk"[^>]*Directory="${folder}"[^>]*On="both"`));
  assert.doesNotMatch(wxs, /AgentBridge\.Desktop\.exe/);
  const wrapper = await readFile("scripts/build-installer.ps1", "utf8");
  assert.match(wrapper, /\$DesktopPath/); assert.match(wrapper, /'--desktop', \$DesktopPath/);
  assert.match(wrapper, /\$WixPath/); assert.match(wrapper, /'--wix', \$WixPath/);
  assert.match(wrapper, /'--desktop-portable', \$DesktopPortablePath/);
});


test("MSI 版本不得与内含桌面版本不一致", async () => {
  const f = await portableFixture();
  try {
    await assert.rejects(f.installer.prepareOnlinePayload(f.project, f.runtime, f.staging, { ...f.options, "installer-version": "1.0.127", "desktop-portable": f.portable }), /版本/);
  } finally { await f.close(); }
});

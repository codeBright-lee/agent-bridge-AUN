import assert from "node:assert/strict";
import test from "node:test";
import { parseAbaUpdateOptions } from "../installer/node/update";
import { isNpmExecPackage } from "../installer/node/common";

test("aba update 接受完整更新、预检、单项重试与单项跳过参数", () => {
  assert.deepEqual(parseAbaUpdateOptions([]), { preview: false, json: false });
  assert.deepEqual(parseAbaUpdateOptions(["--preview", "--json"]), { preview: true, json: true });
  assert.deepEqual(parseAbaUpdateOptions(["--retry", "workbuddy"]), { preview: false, json: false, retry: "workbuddy" });
  assert.deepEqual(parseAbaUpdateOptions(["--skip", "aun"]), { preview: false, json: false, skip: "aun" });
});

test("aba update 拒绝冲突、重复和不安全的单项参数", () => {
  assert.throws(() => parseAbaUpdateOptions(["--retry", "workbuddy", "--skip", "doubao"]), /不能同时指定/);
  assert.throws(() => parseAbaUpdateOptions(["--retry", "../workbuddy"]), /组件 ID 无效/);
  assert.throws(() => parseAbaUpdateOptions(["--retry", "workbuddy", "--retry", "doubao"]), /不能重复指定/);
  assert.throws(() => parseAbaUpdateOptions(["--preview", "--retry", "workbuddy"]), /预检不能与/);
  assert.throws(() => parseAbaUpdateOptions(["--unknown"]), /不支持的更新参数/);
});

test("可识别 npm exec 临时包路径，避免把缓存目录当作正式后台", () => {
  assert.equal(isNpmExecPackage("C:\\Users\\xbox\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\agent-bridge-aun"), true);
  assert.equal(isNpmExecPackage("C:\\Users\\xbox\\AppData\\Roaming\\npm\\node_modules\\agent-bridge-aun"), false);
  assert.equal(isNpmExecPackage("/tmp/npm-cache/_npx/abc/node_modules/agent-bridge-aun"), true);
});

test("按 paths.json 选择自定义正式安装，并拒绝指向其它包的入口", async t => {
  const { mkdtemp, mkdir, rm, realpath, writeFile } = await import("node:fs/promises");
  const { join, dirname, resolve } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { paths, saveJson } = await import("../installer/node/common");
  const { findUpdateInstall } = await import("../installer/node/update");
  const home = await realpath(await mkdtemp(join(tmpdir(), "aba-update-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { USERPROFILE: home, LOCALAPPDATA: join(home, "Local") };
  const defaultContext = paths(join(home, "默认目录"), env);
  assert.equal(await findUpdateInstall(defaultContext), undefined);
  const actual = paths(join(home, "用户选择的目录"), env);
  for (const file of [actual.node, actual.cli, actual.host]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "");
  }
  await saveJson(resolve(actual.cli, "../../../package.json"), { name: "agent-bridge-aun", version: "1.0.1" });
  await saveJson(join(actual.install, "bundle.json"), { packaging: "script", version: "1.0.1" });
  const registration = join(defaultContext.user, "paths.json");
  await saveJson(registration, { node: actual.node, cli: actual.cli });
  assert.equal((await findUpdateInstall(defaultContext))?.install, actual.install);
  await saveJson(join(actual.install, "bundle.json"), { packaging: "msi-online", version: "1.0.1" });
  await saveJson(join(actual.install, "install-source.json"), { packaging: "desktop-portable" });
  await assert.rejects(findUpdateInstall(defaultContext, async () => false), /旧版 MSI/);
  assert.equal((await findUpdateInstall(defaultContext, async root => root === actual.install))?.install, actual.install);
  await saveJson(registration, { node: actual.node, cli: defaultContext.cli });
  await assert.rejects(findUpdateInstall(defaultContext), /不属于同一正式安装/);
});

test("统一更新尊重插件信任和策略，单个插件失败后继续下一个", async () => {
  const { updatePlugins } = await import("../installer/node/npm-install");
  const { BridgeApi } = await import("../installer/node/common");
  const api = new BridgeApi(26107);
  const calls: string[] = [];
  const ids = ["external", "workbuddy", "doubao"];
  let mode = "auto-install";
  let workbuddyAutoUpdate = true;
  api.request = async (path, method) => {
    if (path === "/api/versions/check") return { versions: ids.map(id => ({ packageName: "agent-bridge-" + id, state: "update-available", latestVersion: "1.1.0" })) } as any;
    if (path === "/api/update-policy") return { mode } as any;
    if (path === "/api/plugins") return { plugins: ids.map(id => ({ id, packageName: "agent-bridge-" + id, version: "1.0.0", status: "ready", managed: true, trusted: id !== "external", autoUpdate: id !== "workbuddy" || workbuddyAutoUpdate })) } as any;
    if (path.startsWith("/api/logs")) return { logs: [] } as any;
    assert.equal(method, "POST");
    calls.push(path);
    if (path.includes("workbuddy")) throw new Error("该插件暂时无法启动");
    return {} as any;
  };
  const steps: Array<{ id: string; status: string }> = [];
  const progress = { status() {}, progress(step: { id: string; status: string }) { steps.push(step); } };
  const failures = await updatePlugins(api, progress, undefined, { respectUpdatePolicy: true });
  assert.equal(failures.length, 1);
  assert.deepEqual(calls, ["/api/plugins/workbuddy/update", "/api/plugins/doubao/update"]);
  assert.ok(steps.some(step => step.id === "plugin-update:external" && step.status === "skipped"));
  assert.ok(steps.some(step => step.id === "plugin-update:doubao" && step.status === "done"));
  workbuddyAutoUpdate = false;
  for (mode of ["auto-install", "manual", "download-only"]) {
    calls.length = 0;
    await updatePlugins(api, progress, "workbuddy", { respectUpdatePolicy: true });
    assert.deepEqual(calls, ["/api/plugins/workbuddy/update"]);
    calls.length = 0;
    assert.equal((await updatePlugins(api, progress, "external", { respectUpdatePolicy: true })).length, 1);
    assert.equal(steps.at(-1)?.status, "failed");
    assert.deepEqual(calls, []);
  }
});

test("桌面 npm 载荷修改后拒绝启动", async t => {
  const { createHash } = await import("node:crypto");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { verifyDesktopPayload } = await import("../installer/node/desktop-package");
  const root = await mkdtemp(join(tmpdir(), "aba-desktop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const framework = { name: "Microsoft.NETCore.App", version: "10.0.0" };
  const files: Record<string, string> = {};
  for (const file of ["agent-bridge-desktop.exe", "agent-bridge-desktop.dll", "agent-bridge-desktop.deps.json",
    "agent-bridge-desktop.runtimeconfig.json", "Avalonia.Controls.dll", "Avalonia.Base.dll", "libSkiaSharp.dll"]) {
    const content = file.endsWith("runtimeconfig.json") ? JSON.stringify({ runtimeOptions: { framework } }) : file;
    await writeFile(join(root, file), content);
    files[file] = createHash("sha256").update(content).digest("hex");
  }
  await writeFile(join(root, "desktop-build.json"), JSON.stringify({
    protocolVersion: 1, version: "1.0.187", rid: "win-x64", sourceCommit: "a".repeat(40),
    runtime: { framework: framework.name, minimumVersion: framework.version }, files,
  }));
  assert.equal(await verifyDesktopPayload(root, "1.0.187"), "1.0.187");
  await writeFile(join(root, "agent-bridge-desktop.exe"), "不同内容");
  await assert.rejects(verifyDesktopPayload(root, "1.0.187"), /桌面包文件与清单不符/);
});

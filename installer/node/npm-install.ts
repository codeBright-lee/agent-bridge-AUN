import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { AutomaticSetup } from "./automatic";
import { aidPattern, Api, isValidOnboardingProgress, Journal, paths, Paths, readJson, run, saveJson } from "./common";
import { ConsoleWizard } from "./console";
import { WindowsBridge } from "./windows";

const help = "用法：node scripts/install.cjs --owner <Owner-AID> [--preview] [--no-autostart] [--allow-workbuddy-restart]\n需要 Windows x64、Node.js 22.16 或更高版本及 npm；后台与插件直接从 npm 下载。";
export function npmInstallOptions(argv: string[]) {
  const result = { ownerAid: "", preview: false, noAutostart: false, allowWorkbuddyRestart: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--owner") result.ownerAid = argv[++i] ?? "";
    else if (argv[i] === "--preview") result.preview = true;
    else if (argv[i] === "--no-autostart") result.noAutostart = true;
    else if (argv[i] === "--allow-workbuddy-restart") result.allowWorkbuddyRestart = true;
    else if (["--help", "-h"].includes(argv[i])) result.help = true;
    else throw new Error(`不支持的参数：${argv[i]}。\n${help}`);
  }
  if (result.ownerAid && !aidPattern.test(result.ownerAid) || !result.ownerAid && !result.preview && !result.help) throw new Error("请通过 --owner 提供有效的 Owner AID，不能自动猜测归属。");
  return result;
}

export async function checkNpmInstall(context: Paths, source: string, ownerAid: string) {
  const previous = await readJson<any>(join(context.state, "installer-onboarding.json"), undefined);
  if (previous !== undefined && !isValidOnboardingProgress(previous)) throw new Error("自动安装进度文件无效，已保留原文件并停止。");
  if (ownerAid && previous?.ownerAid && ownerAid !== previous.ownerAid) throw new Error("输入的 Owner 与原安装进度不同，未停止后台或转移归属。");
  const metadata = await readJson<any>(join(source, "install-source.json"));
  const actual = createHash("sha256").update(await readFile(join(source, "windows-host.exe"))).digest("hex");
  if (!/^\d+\.\d+\.\d+$/.test(metadata.installerVersion ?? "") || !/^[a-f0-9]{40}$/.test(metadata.sourceCommit ?? "") || metadata.nativeSha256 !== actual) throw new Error("技能工具的来源清单或完整性校验失败。");
  return metadata;
}

export async function prepareNpmPackage(context: Paths, npm: (argv: string[]) => Promise<string>) {
  await mkdir(context.install, { recursive: true });
  const directory = await mkdtemp(join(context.install, ".npm-download-"));
  try {
    const app = join(directory, "app");
    await saveJson(join(app, "package.json"), { name: "bridge-npm-install", version: "1.0.0", private: true });
    await npm(["install", "--prefix", app, "agent-bridge-aun@latest", "--registry=https://registry.npmjs.org", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--engine-strict", "--install-strategy=nested"]);
    const root = join(app, "node_modules", "agent-bridge-aun");
    const metadata = await readJson<any>(join(root, "package.json"));
    if (metadata.name !== "agent-bridge-aun" || !/^\d+\.\d+\.\d+$/.test(metadata.version ?? "")) throw new Error("下载的后台包名称或正式版本无效。");
    await readFile(join(root, "dist", "src-ts", "cli.js"));
    const ids = await readdir(join(root, "plugins"));
    if (ids.length !== 3 || !["aun", "manager", "abweb"].every(id => ids.includes(id))) throw new Error("后台包不符合 AUN、管理员与 ABWeb 三插件清单。");
    for (const id of ids) {
      const pluginRoot = join(root, "plugins", id);
      const manifest = await readJson<any>(join(pluginRoot, "plugin.json"));
      const pkg = await readJson<any>(join(pluginRoot, "package.json"));
      if (manifest.id !== id || manifest.version !== pkg.version) throw new Error(`插件 ${id} 的包与清单不一致。`);
      for (const file of [manifest.entry, manifest.configSchema]) {
        if (typeof file !== "string" || !resolve(pluginRoot, file).startsWith(resolve(pluginRoot) + "/") && !resolve(pluginRoot, file).startsWith(resolve(pluginRoot) + "\\")) throw new Error(`插件 ${id} 的入口或 schema 路径无效。`);
        await readFile(join(pluginRoot, file));
      }
    }
    return { directory, version: metadata.version as string };
  } catch (error) { await rm(directory, { recursive: true, force: true, maxRetries: 3 }); throw error; }
}

export async function switchNpmPayload(context: Paths, payload: string, worker: Pick<WindowsBridge, "stop" | "install">, registerAutostart: boolean): Promise<Api> {
  const backup = await mkdtemp(join(context.install, ".npm-rollback-"));
  const moved: string[] = [], installed: string[] = [];
  const hadApp = existsSync(join(context.install, "app"));
  let keepBackup = false;
  try {
    await worker.stop(false, registerAutostart);
    for (const name of ["app", "runtime", "node", "windows-host.exe", "bundle.json"]) {
      if (existsSync(join(context.install, name))) { await rename(join(context.install, name), join(backup, name)); moved.push(name); }
      await rename(join(payload, name), join(context.install, name)); installed.push(name);
    }
    return await worker.install(registerAutostart);
  } catch (error) {
    if (!moved.length && !installed.length) throw error;
    try {
      await worker.stop(false, registerAutostart);
      for (const name of installed.reverse()) await rm(join(context.install, name), { recursive: true, force: true, maxRetries: 3 });
      for (const name of moved.reverse()) await rename(join(backup, name), join(context.install, name));
    } catch (rollbackError) {
      keepBackup = true;
      throw new Error(`后台切换失败且回滚未完成，原载荷保存在 ${backup}。`, { cause: new AggregateError([error, rollbackError]) });
    }
    if (hadApp) await worker.install(registerAutostart);
    throw new Error("新后台切换失败，已恢复原载荷和启动入口。", { cause: error });
  } finally { if (!keepBackup) await rm(backup, { recursive: true, force: true, maxRetries: 3 }); }
}

async function npmCli(): Promise<string> {
  for (const directory of [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]) {
    const file = join(directory, "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(file)) return file;
  }
  throw new Error("未找到 npm。请先安装官方 Node.js LTS（包含 npm），再重试同一 Skill。");
}

export async function updatePlugins(api: Api, wizard: Pick<ConsoleWizard, "status">): Promise<string[]> {
  const { versions } = await api.request<any>("/api/versions/check", "POST");
  const { plugins } = await api.request<any>("/api/plugins");
  const failures: string[] = [];
  for (const version of versions) {
    const plugin = plugins.find((item: any) => item.packageName === version.packageName);
    if (!plugin) continue;
    if (!["ready", "degraded"].includes(plugin.status)) {
      wizard.status(`插件 ${plugin.id} 原本未就绪，本次保留现状，继续其它插件和办公关联。`);
      continue;
    }
    if (version.state === "error") { failures.push(`${plugin.id}：无法确认 npm 版本：${version.error}`); wizard.status(`插件 ${plugin.id} 版本检查失败，本次继续安装其它桌面 Agent。`); continue; }
    if (version.state !== "update-available") continue;
    wizard.status(`从 npm 更新插件 ${plugin.id} 至 ${version.latestVersion}。`);
    try { await api.request(`/api/plugins/${plugin.id}/update`, "POST", { packageName: version.packageName, version: version.latestVersion }, 600_000); }
    catch (error) { failures.push(`${plugin.id}：${error instanceof Error ? error.message : String(error)}`); wizard.status(`插件 ${plugin.id} 更新失败，本次继续安装其它桌面 Agent。`); }
  }
  return failures;
}

export async function npmInstallMain(source: string, argv = process.argv.slice(2)): Promise<void> {
  const options = npmInstallOptions(argv);
  if (options.help) { console.log(help); return; }
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("该技能目前支持 Windows x64。");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || major === 22 && minor < 16) throw new Error("需要 Node.js 22.16 或更高版本。");
  const context = paths(join(process.env.LOCALAPPDATA ?? "", "mu-agent-bridge"));
  const metadata = await checkNpmInstall(context, source, options.ownerAid);
  const npm = await npmCli();
  console.log(`Node.js ${process.version}；npm ${(await run(process.execPath, [npm, "--version"])).trim()}；工具完整性通过。`);
  if (options.preview) { console.log("预检通过，未下载软件、停止后台或修改身份。"); return; }
  const log = new Journal(context), wizard = new ConsoleWizard(log, options.ownerAid, options.allowWorkbuddyRestart);
  process.once("SIGINT", () => wizard.controller.abort(new Error("安装已中断，已有配置和身份进度保留。")));
  wizard.status("正在从 npm 下载最新后台和生产依赖；此时保留原安装。");
  let download: Awaited<ReturnType<typeof prepareNpmPackage>> | undefined;
  try {
    download = await prepareNpmPackage(context, argv => run(process.execPath, [npm, ...argv], 15 * 60_000));
    await mkdir(join(download.directory, "runtime"), { recursive: true });
    await cp(process.execPath, join(download.directory, "runtime", "node.exe"));
    await cp(resolve(npm, "..", ".."), join(download.directory, "runtime", "node_modules", "npm"), { recursive: true });
    for (const name of ["npm.cmd", "npm", "npx.cmd", "npx"]) {
      const file = join(resolve(npm, "..", "..", "..", ".."), name);
      if (existsSync(file)) await cp(file, join(download.directory, "runtime", name));
    }
    await cp(join(source, "node"), join(download.directory, "node"), { recursive: true });
    await cp(join(source, "windows-host.exe"), join(download.directory, "windows-host.exe"));
    await saveJson(join(download.directory, "bundle.json"), { ...metadata, version: download.version, nodeVersion: process.versions.node, packaging: "script", downloadSource: "npm" });
    wizard.status(`后台 ${download.version} 下载并校验完成，正在切换安装。`);
    const worker = new WindowsBridge({ ...context, host: join(source, "windows-host.exe") }, log, wizard.signal);
    const api = await switchNpmPayload(context, download.directory, worker, !options.noAutostart);
    const pluginFailures = await updatePlugins(api, wizard);
    const result = await new AutomaticSetup(api, context, log, wizard, (id, configured) => worker.findExecutable(id, configured)).run();
    result.failures = [...pluginFailures, ...(result.failures ?? [])];
    if (pluginFailures.length) result.completed = false;
    await saveJson(join(context.state, "installer-onboarding.json"), result);
    console.log(JSON.stringify({ type: "result", ...result, daemonVersion: download.version, logPath: log.file }));
    process.exitCode = result.completed ? 0 : 2;
  } catch (error) { log.error(error); throw error; }
  finally { if (download) await rm(download.directory, { recursive: true, force: true, maxRetries: 3 }); }
}

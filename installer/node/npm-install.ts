import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { inspect } from "node:util";
import { AutomaticSetup, type SetupOptions, type SetupStep, type Wizard } from "./automatic";
import { aidPattern, Api, cleanupRetiredNpmPayloads, isNpmExecPackage, isValidOnboardingProgress, Journal, officeIds, paths, Paths, pause, readJson, requestPluginPackage, restoreMsiUpgrade, run, saveJson } from "./common";
import { ConsoleWizard } from "./console";
import { WindowsBridge } from "./windows";
import { ensureDefaultPlugins, restoreBoundPlugins } from "./plugin-packages";
import { independentInstall } from "./independent";
import { acquireCoreUpdateLock } from "./core-update-lock";
import { DesktopTasks } from "./desktop-tasks";

const help = "用法：aba install [--aid <管理员AID>] [--owner <Owner-AID>] [--create <客户端=AID>] [--bind <客户端=AID>] [--skip <客户端>] [--preview] [--no-autostart] [--no-desktop-restart]\n全新安装默认生成管理员 AID 并以自身作为 Owner；已有安装沿用原身份和归属。默认允许重启需要建立调试连接的办公客户端，请先保存工作。需要 Windows x64、Node.js 22.16 或更高版本及 npm；后台与插件直接从 npm 下载。";
export function npmInstallOptions(argv: string[]) {
  const result: SetupOptions & { preview: boolean; noAutostart: boolean; help: boolean } = { agents: {}, preview: false, noAutostart: false, noDesktopRestart: false, help: false };
  const value = (index: number, label: string) => {
    if (!argv[index] || argv[index].startsWith("--")) throw new Error(`${label} 后必须提供有效参数。`);
    return argv[index];
  };
  for (let i = 0; i < argv.length; i++) {
    if (["--owner", "--aid"].includes(argv[i])) {
      const option = argv[i], aid = value(++i, option === "--owner" ? "Owner" : "管理员 AID");
      if (!aidPattern.test(aid)) throw new Error(`${option === "--owner" ? "Owner" : "管理员"} AID 格式无效。`);
      const key = option === "--owner" ? "ownerAid" : "bridgeAid";
      if (result[key] !== undefined) throw new Error(`${option} 不能重复指定。`);
      result[key] = aid;
    }
    else if (["--create", "--bind", "--skip"].includes(argv[i])) {
      const option = argv[i], input = value(++i, option), parts = input.split("="), id = parts[0], aid = parts[1];
      if (!officeIds.includes(id) || id === "dsh-chrome" || (option === "--skip" ? parts.length !== 1 : parts.length !== 2 || !aidPattern.test(aid))) throw new Error(`桌面 Agent 选择无效：${input}。`);
      if (result.agents![id]) throw new Error(`客户端 ${id} 的选择重复。`);
      result.agents![id] = option === "--skip" ? { mode: "skip" } : { mode: option === "--bind" ? "bind" : "create", aid };
    }
    else if (argv[i] === "--preview") result.preview = true;
    else if (argv[i] === "--no-autostart") result.noAutostart = true;
    else if (argv[i] === "--no-desktop-restart") result.noDesktopRestart = true;
    else if (["--allow-workbuddy-restart", "--allow-desktop-restart"].includes(argv[i])) result.noDesktopRestart = false;
    else if (["--help", "-h"].includes(argv[i])) result.help = true;
    else throw new Error(`不支持的参数：${argv[i]}。\n${help}`);
  }
  return result;
}

export async function checkSetupProgress(context: Paths, options: SetupOptions) {
  const previous = await readJson<any>(join(context.state, "installer-onboarding.json"), undefined);
  if (previous !== undefined && !isValidOnboardingProgress(previous)) throw new Error("自动安装进度文件无效，已保留原文件并停止。");
  const { ownerAid, bridgeAid } = options;
  if (ownerAid && previous?.ownerAid && ownerAid !== previous.ownerAid) throw new Error("输入的 Owner 与原安装进度不同，未停止后台或转移归属。");
  if (bridgeAid && previous?.bridgeAid && bridgeAid !== previous.bridgeAid) throw new Error("输入的管理员 AID 与原安装进度不同，未停止后台或转移归属。");
  for (const [id, choice] of Object.entries(options.agents ?? {})) {
    const existing = previous?.agents[id];
    const mode = existing?.mode ?? (existing?.status === "skipped" ? "skip" : "create");
    if (existing && (mode !== choice.mode || choice.aid && existing.aid !== choice.aid)) throw new Error(`客户端 ${id} 的选择与原进度不同，未停止后台或改绑。`);
  }
  return previous;
}

export async function checkNpmInstall(context: Paths, source: string, ownerAid?: string, bridgeAid?: string) {
  await checkSetupProgress(context, { ownerAid, bridgeAid });
  const installedSource = await readJson<any>(join(context.install, "install-source.json"), {});
  const bundle = await readJson<any>(join(context.install, "bundle.json"), undefined);
  if (bundle && !bundle.packaging && installedSource.packaging !== "msi-online") throw new Error("检测到旧版 MSI 安装，请先双击新版 MSI 升级；脚本不会覆盖由 Windows Installer 管理的运行时。");
  if (bundle?.packaging === "msi-online" && installedSource.packaging !== "msi-online") throw new Error("MSI 安装来源待修复，请使用 aba update 维护受管组件，或通过 MSI 修复安装。");
  const metadata = await readJson<any>(join(source, "install-source.json"));
  const actual = createHash("sha256").update(await readFile(join(source, "windows-host.exe"))).digest("hex");
  if (!/^\d+\.\d+\.\d+$/.test(metadata.installerVersion ?? "") || !/^[a-f0-9]{40}$/.test(metadata.sourceCommit ?? "") || metadata.nativeSha256 !== actual) throw new Error("技能工具的来源清单或完整性校验失败。");
  return metadata;
}

export async function prepareNpmPackage(context: Paths, npm: (argv: string[]) => Promise<string>, progress?: Pick<ConsoleWizard, "status">, launcher?: string) {
  await mkdir(context.install, { recursive: true });
  const directory = await mkdtemp(join(context.install, ".npm-download-"));
  try {
    const app = join(directory, "app");
    await saveJson(join(app, "package.json"), { name: "bridge-npm-install", version: "1.0.0", private: true });
    const expected = launcher ? await readJson(join(launcher, "package.json")) : undefined;
    if (expected && (expected.name !== "agent-bridge-aun" || !/^\d+\.\d+\.\d+$/.test(expected.version ?? ""))) throw new Error("npm 安装入口包身份无效。");
    const argv = ["install", "--prefix", app, launcher ?? "agent-bridge-aun@latest", ...(launcher ? ["--install-links"] : []), "--registry=https://registry.npmjs.org", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--engine-strict", "--install-strategy=nested"];
    progress?.status(`执行下载命令：npm ${argv.map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(" ")}`);
    await npm(argv);
    const root = join(app, "node_modules", "agent-bridge-aun");
    const metadata = await readJson<any>(join(root, "package.json"));
    if (metadata.name !== "agent-bridge-aun" || !/^\d+\.\d+\.\d+$/.test(metadata.version ?? "") || (expected && metadata.version !== expected.version)) throw new Error("下载的后台包名称或正式版本无效。");
    await readFile(join(root, "dist", "src-ts", "cli.js"));
    const plugins = await readdir(join(root, "plugins")).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    if (plugins.length) throw new Error("后台包不得携带插件副本，请使用独立插件包。");
    return { directory, version: metadata.version as string };
  } catch (error) { await rm(directory, { recursive: true, force: true, maxRetries: 3 }); throw error; }
}

async function movePayload(source: string, target: string): Promise<void> {
  // shortcut: 仅重试 30 秒的文件占用，真机仍超时再接入 Windows Restart Manager。
  for (let attempt = 0; ; attempt++) {
    try { await rename(source, target); return; }
    catch (error) {
      if (attempt >= 119 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await pause(250);
    }
  }
}

async function removeAppPayload(target: string): Promise<void> {
  try { await rm(target, { recursive: true, force: true }); }
  catch (error) {
    if (!["EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") || !(await lstat(target)).isDirectory()) throw error;
    // 沿用核心升级的处理：保留客户端占用的工作目录，清除其中全部旧发布文件。
    for (const name of await readdir(target)) await removeAppPayload(join(target, name));
  }
}

export async function switchNpmPayload(context: Paths, payload: string, worker: Pick<WindowsBridge, "stop" | "start" | "install">, registerAutostart: boolean, recovery = worker, validate?: (api: Api) => Promise<void>): Promise<Api> {
  const backup = await mkdtemp(join(context.install, ".npm-rollback-"));
  const moved: string[] = [], installed: string[] = [];
  const hadApp = existsSync(join(context.install, "app"));
  const source = await readJson<any>(join(context.install, "install-source.json"), {});
  const files = source.packaging === "msi-online" ? ["app", "bundle.json"] : ["app", "runtime", "node", "windows-host.exe", "bundle.json"];
  let keepBackup = false;
  try {
    await worker.stop(false, registerAutostart);
    for (const name of files) {
      if (name === "app") {
        if (hadApp) { await cp(join(context.install, name), join(backup, name), { recursive: true, verbatimSymlinks: true }); moved.push(name); }
        installed.push(name);
        await removeAppPayload(join(context.install, name));
        await cp(join(payload, name), join(context.install, name), { recursive: true, verbatimSymlinks: true });
        continue;
      }
      if (existsSync(join(context.install, name))) { await movePayload(join(context.install, name), join(backup, name)); moved.push(name); }
      await movePayload(join(payload, name), join(context.install, name)); installed.push(name);
    }
    const api = await worker.install(registerAutostart);
    await validate?.(api);
    return api;
  } catch (error) {
    if (!moved.length && !installed.length) {
      if (hadApp) {
        try { await recovery.start(); }
        catch (recoveryError) { throw new Error("后台切换尚未移动载荷，但原后台恢复启动失败。", { cause: new AggregateError([error, recoveryError]) }); }
      }
      throw error;
    }
    try {
      await recovery.stop(false, registerAutostart);
      for (const name of installed.reverse()) {
        if (name === "app") await removeAppPayload(join(context.install, name));
        else await rm(join(context.install, name), { recursive: true, force: true, maxRetries: 3 });
      }
      for (const name of moved.reverse()) {
        if (name === "app") await cp(join(backup, name), join(context.install, name), { recursive: true, verbatimSymlinks: true });
        else await movePayload(join(backup, name), join(context.install, name));
      }
    } catch (rollbackError) {
      keepBackup = true;
      throw new Error(`后台切换失败且回滚未完成，原载荷保存在 ${backup}。`, { cause: new AggregateError([error, rollbackError]) });
    }
    if (hadApp) await recovery.start();
    throw new Error("新后台切换失败，已恢复原载荷和启动入口。", { cause: error });
  } finally {
    if (!keepBackup) {
      // 旧宿主可能仍在等待安装任务；只有已完成切换或恢复的备份才交给保活入口清理。
      const retired = join(context.install, basename(backup).replace(".npm-rollback-", ".npm-cleanup-"));
      await rename(backup, retired);
      if ((await cleanupRetiredNpmPayloads(context)).includes(retired)) new Journal(context).write(`旧安装文件仍在使用，将在任务退出后由保活入口自动清理：${retired}`);
    }
  }
}

export async function resumeNpmBackend(context: Paths, worker: Pick<WindowsBridge, "address" | "install">, registerAutostart: boolean): Promise<void> {
  if (existsSync(context.cli) && existsSync(join(context.install, "bundle.json")) && !await worker.address()) await worker.install(registerAutostart);
}

export async function npmCli(): Promise<string> {
  for (const directory of [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]) {
    const file = join(directory, "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(file)) return file;
  }
  throw new Error("未找到 npm。请先安装官方 Node.js LTS（包含 npm），再重试同一 Skill。");
}

export async function updatePlugins(api: Api, wizard: Pick<ConsoleWizard, "status"> & Partial<Pick<Wizard, "progress">>, onlyId?: string,
  options: { respectUpdatePolicy?: boolean } = {}): Promise<string[]> {
  const { versions } = await api.request<any>("/api/versions/check", "POST");
  const { plugins } = await api.request<any>("/api/plugins");
  const policy = options.respectUpdatePolicy && !onlyId ? await api.request<any>("/api/update-policy") : { mode: "auto-install" };
  const failures: string[] = [];
  const selectedPlugin = onlyId ? plugins.find((item: any) => item.id === onlyId) : undefined;
  if (onlyId && !selectedPlugin) {
    const detail = "后台中未找到该插件，无法重试更新。";
    wizard.progress?.({ id: `plugin-update:${onlyId}`, label: onlyId, status: "failed", detail, error: "插件未安装或已卸载。" });
    return [`${onlyId}：${detail}`];
  }
  const candidates = onlyId ? [selectedPlugin!] : plugins;
  for (const plugin of candidates) {
    const version = versions.find((item: any) => item.packageName === plugin.packageName);
    const retryId = `plugin-update:${plugin.id}`;
    const report = (status: SetupStep["status"], detail: string, error?: string) => wizard.progress?.({
      id: retryId, label: `${plugin.displayName ?? plugin.id} 插件更新`, status, detail, error,
      ...(options.respectUpdatePolicy ? { currentVersion: plugin.version, targetVersion: version?.latestVersion } : {}),
    });
    if (options.respectUpdatePolicy) {
      const reason = plugin.managed !== true ? "此插件没有独立 npm 托管记录。"
        : !plugin.trusted ? "插件来源尚未受信任。"
        : policy.mode === "manual" ? "当前插件策略为手动更新。"
        : !onlyId && policy.mode === "auto-install" && plugin.autoUpdate !== true ? "此插件未开启自动更新。" : undefined;
      if (reason) {
        if (onlyId) failures.push(`${plugin.id}：${reason}`);
        report(onlyId ? "failed" : "skipped", reason);
        continue;
      }
    }
    if (!version) {
      if (onlyId || options.respectUpdatePolicy) { const detail = "版本检查结果中没有该插件，无法确认 npm latest。"; failures.push(`${plugin.id}：${detail}`); report("failed", detail, detail); }
      continue;
    }
    if (!options.respectUpdatePolicy && !onlyId && !["ready", "degraded"].includes(plugin.status)) {
      wizard.status(`插件 ${plugin.id} 原本未就绪，本次保留现状，继续其它插件和办公关联。`);
      continue;
    }
    if (version.state === "error") {
      const detail = `无法确认 npm 版本：${version.error}`;
      failures.push(`${plugin.id}：${detail}`); report("failed", "插件版本检查失败，其它项目继续安装。", detail);

      wizard.status(`插件 ${plugin.id} 版本检查失败，本次继续安装其它桌面 Agent。`); continue;
    }
    if (version.state !== "update-available") {
      if (version.state !== "latest") {
        const detail = version.state === "unpublished" ? "npm 尚未发布该插件，无法确认可安装版本。" : `无法确认 npm 版本状态：${version.state}`;
        failures.push(`${plugin.id}：${detail}`); report("failed", detail, detail);
      } else if (onlyId || options.respectUpdatePolicy) report("done", `${version.packageName} 当前版本不低于 npm latest。`);
      continue;
    }
    if (options.respectUpdatePolicy && policy.mode === "download-only") {
        try {
          await requestPluginPackage(api, wizard, `/api/plugins/${plugin.id}/download`, { packageName: version.packageName, version: version.latestVersion });
          report("done", `已下载 ${version.packageName}@${version.latestVersion}，按当前策略等待手动安装。`);
        } catch (error) {
          const detail = inspect(error, { depth: 4, colors: false });
          failures.push(`${plugin.id}：${detail}`); report("failed", "插件下载失败，其它项目继续更新。", detail);
        }
        continue;
    }
    wizard.status(`npm latest 查询结果：${version.packageName}@${version.latestVersion}；正在更新插件 ${plugin.id}。`);
    report("running", `正在从 npm 更新 ${version.packageName}@${version.latestVersion}。`);
    try {
      await requestPluginPackage(api, wizard, `/api/plugins/${plugin.id}/update`, { packageName: version.packageName, version: version.latestVersion });
      report("done", `已更新到 ${version.packageName}@${version.latestVersion}。`);
    } catch (error) {
      const detail = inspect(error, { depth: 4, colors: false });
      failures.push(`${plugin.id}：${detail}`); report("failed", "插件更新失败，其它项目继续安装。", detail);

      wizard.status(`插件 ${plugin.id} 更新失败，本次继续安装其它桌面 Agent。`);
    }
  }
  return failures;
}

// GUI 和脚本共用在线安装；MSI 拥有的运行时与工具始终由 Windows Installer 维护。
export async function installNpmBackend(context: Paths, source: string, options: ReturnType<typeof npmInstallOptions>, log: Journal, wizard: Wizard) {
  await checkSetupProgress(context, options);
  const metadata = await checkNpmInstall(context, source, options.ownerAid, options.bridgeAid);
  const recovery = new WindowsBridge(context, log, undefined, join(source, "windows-host.exe"));
  await restoreMsiUpgrade(context);
  wizard.progress({ id: "backend", label: "1. 安装准备", status: "running", detail: "正在从 npm 下载后台和生产依赖，原安装保留。" });
  wizard.status("正在从 npm 下载后台和生产依赖。首次安装需要联网，请等待下载完成。");
  let download: Awaited<ReturnType<typeof prepareNpmPackage>> | undefined;
  let switching = false;
  try {
    const npm = await npmCli();
    wizard.status(`npm 执行入口："${process.execPath}" "${npm}"`);
    wizard.signal.throwIfAborted();
    const launcher = resolve(source, "../..");
    download = await prepareNpmPackage(context, argv => new Promise<string>((resolveCommand, reject) => {
      const child = spawn(process.execPath, [npm, ...argv], { windowsHide: true, signal: wizard.signal, timeout: 15 * 60_000, env: { ...process.env, PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter) }, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      const collect = (chunk: Buffer) => { const line = chunk.toString("utf8"); output = (output + line).slice(-100_000); log.write(line.trimEnd()); };
      child.stdout.on("data", collect); child.stderr.on("data", collect);
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolveCommand(output) : reject(new Error(`npm 下载失败，退出码 ${code}：${output}`)));
    }), wizard, isNpmExecPackage(launcher) ? launcher : undefined);
    wizard.signal.throwIfAborted();
    const current = await readJson<any>(resolve(context.cli, "..", "..", "..", "package.json"), undefined);
    if (current?.name === "agent-bridge-aun") {
      const before = String(current.version).split(".").map(Number), after = download.version.split(".").map(Number);
      const difference = after.map((n, i) => n - before[i]).find(n => n !== 0);
      if (difference !== undefined && difference < 0) throw new Error(`npm 版本 ${download.version} 低于本机 ${current.version}，已保留原后台，拒绝降级。`);
    }
    const installedSource = await readJson<any>(join(context.install, "install-source.json"), {});
    const msi = installedSource.packaging === "msi-online";
    if (!msi) {
      await mkdir(join(download.directory, "runtime"), { recursive: true });
      await cp(process.execPath, join(download.directory, "runtime", "node.exe"));
      await cp(resolve(npm, "..", ".."), join(download.directory, "runtime", "node_modules", "npm"), { recursive: true });
      for (const name of ["npm.cmd", "npm", "npx.cmd", "npx"]) {
        const file = join(resolve(npm, "..", "..", "..", ".."), name);
        if (existsSync(file)) await cp(file, join(download.directory, "runtime", name));
      }
      await cp(join(source, "node"), join(download.directory, "node"), { recursive: true });
      await cp(join(source, "windows-host.exe"), join(download.directory, "windows-host.exe"));
    }
    await saveJson(join(download.directory, "bundle.json"), { ...metadata, version: download.version, nodeVersion: process.versions.node, packaging: msi ? "msi-online" : "script", downloadSource: "npm" });
    wizard.status(`后台 ${download.version} 下载并校验完成，正在启动并核验健康状态。`);
    const worker = new WindowsBridge(context, log, wizard.signal, join(source, "windows-host.exe"));
    switching = true;
    const api = await switchNpmPayload(context, download.directory, worker, !options.noAutostart, recovery, async api => {
      await ensureDefaultPlugins(api, wizard);
      await restoreBoundPlugins(api, wizard, options.noDesktopRestart);
    });
    wizard.progress({ id: "backend", label: "1. 安装准备", status: "done", detail: `后台 ${download.version} 已启动并通过健康检查。` });
    const pluginFailures = await updatePlugins(api, wizard);
    return { api, worker, pluginFailures, version: download.version };
  } catch (error) {
    if (!switching) {
      try { await resumeNpmBackend(context, recovery, !options.noAutostart); }
      catch (resumeError) { throw new AggregateError([error, resumeError], "在线安装失败，原后台恢复启动也失败；原文件和身份进度已保留。"); }
    }
    throw error;
  } finally { if (download) await rm(download.directory, { recursive: true, force: true, maxRetries: 3 }); }
}

export async function npmInstallMain(source: string, argv = process.argv.slice(2)): Promise<void> {
  const options = npmInstallOptions(argv);
  if (options.help) { console.log(help); return; }
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("该安装脚本目前支持 Windows x64。");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || major === 22 && minor < 16) throw new Error("需要 Node.js 22.16 或更高版本。");
  const context = paths(join(process.env.LOCALAPPDATA ?? "", "agent-bridge-aun"));
  await checkSetupProgress(context, options);
  await checkNpmInstall(context, source, options.ownerAid, options.bridgeAid);
  const npm = await npmCli();
  console.log(`Node.js ${process.version}；npm ${(await run(process.execPath, [npm, "--version"])).trim()}；工具完整性通过。`);
  if (options.preview) { console.log("预检通过，未下载软件、停止后台或修改身份。"); return; }
  if (await independentInstall(context, source)) return;
  const log = new Journal(context), wizard = new ConsoleWizard(log, options.ownerAid, !options.noDesktopRestart);
  process.once("SIGINT", () => wizard.controller.abort(new Error("安装已中断，已有配置和身份进度保留。")));
  try {
    await new DesktopTasks({ ...context, host: join(source, "windows-host.exe") }, log).exclusive(async () => {
      const release = await acquireCoreUpdateLock(join(context.user, "core-update.lock"));
      try {
        const { api, worker, pluginFailures, version } = await installNpmBackend(context, source, options, log, wizard);
        const result = await new AutomaticSetup(api, context, log, wizard, (id, configured) => worker.findExecutable(id, configured), options).run();
        let desktop: { status: string; detail: string };
        try { desktop = { status: "done", detail: await (await import("./desktop-package")).maintainDesktop(context, wizard) }; }
        catch (error) { desktop = { status: "failed", detail: log.error(error) }; }
        result.failures = [...pluginFailures, ...(result.failures ?? []), ...(desktop.status === "failed" ? [desktop.detail] : [])];
        result.completed = result.failures.length === 0;
        await saveJson(join(context.state, "installer-onboarding.json"), result);
        console.log(JSON.stringify({ type: "result", ...result, desktop, daemonVersion: version, logPath: log.file }));
        process.exitCode = result.completed ? 0 : 2;
      } finally { await release(); }
    });
  } catch (error) { log.error(error); throw error; }
}

export async function npmUninstallMain(source: string, argv = process.argv.slice(2)): Promise<void> {
  if (argv.length === 1 && argv[0] === "--help") {
    console.log("用法：aba uninstall [--preview] [--remove-data=1] [--remove-bindings=1]\n默认保留配置、会话和 AID 私钥；--preview 只读预览，--remove-data=1 明确清除本工程数据及创建的本地密钥。MSI 程序文件由 Windows Installer 卸载。");
    return;
  }
  const options: Record<string, string> = { "--preview": "-Preview", "--remove-data=1": "-RemoveUserData", "--remove-bindings=1": "-RemoveBindings" };
  for (const value of argv) if (!Object.hasOwn(options, value)) throw new Error(`不支持的卸载参数：${value}`);
  if (process.platform !== "win32" || !process.env.WINDIR) throw new Error("该卸载入口目前支持 Windows。");
  // 复用已验证的卸载扫描与 MSI 委托，保持程序归属和用户数据的清理边界。
  const child = spawn(join(process.env.WINDIR, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(source, "uninstall.ps1"), "-NodeExecutable", process.execPath, ...argv.map(value => options[value])],
    { windowsHide: true, stdio: "inherit" });
  process.exitCode = await new Promise<number>((done, reject) => { child.once("error", reject); child.once("close", code => done(code ?? 1)); });
}

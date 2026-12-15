import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { AutomaticSetup } from "../installer/node/automatic";
import { Api, BridgeApi, Journal, paths, readJson, run, saveJson } from "../installer/node/common";
import { ConsoleWizard } from "../installer/node/console";
import { prepareNpmPackage, switchNpmPayload, updatePlugins } from "../installer/node/npm-install";
import { WindowsBridge } from "../installer/node/windows";

const enabled = process.env.MAB_ONLINE_INSTALLER_TEST === "1" && process.platform === "win32" && !!process.env.MAB_INSTALLER_NATIVE_HELPER;

test("Windows 在线安装真实 npm 后台、健康回滚与 WorkBuddy AUN 新建续装重绑", { skip: !enabled, timeout: 900_000 }, async t => {
  assert.ok(process.env.TMPDIR, "真机验收必须指定会话 TMPDIR");
  assert.ok(process.env.MAB_WORKBUDDY_EXE && existsSync(process.env.MAB_WORKBUDDY_EXE), "请通过 MAB_WORKBUDDY_EXE 指定已运行的 WorkBuddy，验收不启动或重启桌面");
  const workbuddy = process.env.MAB_WORKBUDDY_EXE;
  const cdp = await fetch("http://127.0.0.1:9229/json", { signal: AbortSignal.timeout(10_000) });
  assert.ok(cdp.ok && Array.isArray(await cdp.json()), "WorkBuddy CDP 9229 未就绪，验收不会重启桌面");
  const root = await mkdtemp(join(process.env.TMPDIR, "installer-online-windows-"));
  t.diagnostic(`真机验收目录与身份日志保留：${root}`);
  const env = { USERPROFILE: join(root, "profile"), LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming"), AGENT_BRIDGE_STATE_DIR: join(root, "profile", ".agent-bridge", "state"), TMPDIR: join(root, "temporary"), AUN_HOME: join(root, "profile", ".agent-bridge", "aun"), WORKBUDDY_CDP_PORT: "9229", AGENT_BRIDGE_WORKBUDDY_CDP_PORT: "9229" };
  const previous = Object.fromEntries([...Object.keys(env), "EVOLCORE_HOME"].map(key => [key, process.env[key]]));
  const context = paths(join(env.LOCALAPPDATA, "agent-bridge-aun"), env);
  const helper = resolve(process.env.MAB_INSTALLER_NATIVE_HELPER!);
  context.host = helper;
  const nativeSha256 = createHash("sha256").update(await readFile(helper)).digest("hex");
  const source = await readJson<{ commit: string }>("dist/src-ts/build-source.json");
  assert.match(source.commit, /^[a-f0-9]{40}$/);
  const candidate = process.env.MAB_AUN_CANDIDATE ? resolve(process.env.MAB_AUN_CANDIDATE) : undefined;
  let candidateVersion: string | null = null;
  if (candidate) {
    const metadata = await readJson<any>(join(candidate, "package.json")), manifest = await readJson<any>(join(candidate, "plugin.json"));
    assert.equal(metadata.name, "agent-bridge-auncore", "候选包必须是 AUN Core");
    assert.equal(manifest.id, "aun"); assert.match(metadata.version, /^\d+\.\d+\.\d+$/); assert.equal(manifest.version, metadata.version, "候选包与插件清单版本不一致");
    candidateVersion = metadata.version;
  }
  const npm = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)].map(directory => join(directory, "node_modules", "npm", "bin", "npm-cli.js")).find(file => existsSync(file));
  assert.ok(npm, "需要当前 Node.js 对应的官方 npm-cli.js");
  const runtime = resolve(npm, "..", "..", "..", "..");
  assert.ok(existsSync(join(runtime, "npm.cmd")), "官方运行环境缺少 npm.cmd");
  class FixtureBridge extends WindowsBridge {
    async processes() { return (await super.processes()).filter(item => resolve(item.cli).toLowerCase() === resolve(context.cli).toLowerCase()); }
    async taskXml() { return undefined; }
    async registerTask() { throw new Error("隔离验收不得登记系统任务"); }
    async addPath() { throw new Error("隔离验收不得修改系统 PATH"); }
    async install() { return this.start(); }
  }
  const log = new Journal(context), worker = new FixtureBridge(context, log, t.signal);
  Object.assign(process.env, env); delete process.env.EVOLCORE_HOME;
  try {
    await mkdir(context.temp, { recursive: true });
    await saveJson(join(context.state, "update-policy.json"), { mode: "manual" });
    const verifyAun = async (api: Api) => {
      const aun = (await api.request<any>("/api/plugins")).plugins.find((plugin: any) => plugin.id === "aun");
      assert.ok(aun, "真实后台没有加载 AUN 插件");
      if (candidateVersion) assert.equal(aun.version, candidateVersion, "实际 AUN 插件与候选版本不一致");
      const message = `真实后台 AUN 版本：${aun.version}；候选版本：${candidateVersion ?? "未覆盖，使用 registry 载荷"}`;
      log.write(message); t.diagnostic(message);
    };
    const prepare = async (installerVersion: string) => {
      const download = await prepareNpmPackage(context, argv => run(process.execPath, [npm, ...argv], 15 * 60_000));
      if (candidate) {
        const aun = join(download.directory, "app", "node_modules", "agent-bridge-aun", "plugins", "aun");
        await rm(aun, { recursive: true });
        await cp(candidate, aun, { recursive: true });
      }
      await mkdir(join(download.directory, "runtime"), { recursive: true });
      await cp(process.execPath, join(download.directory, "runtime", "node.exe"));
      await cp(resolve(npm, "..", ".."), join(download.directory, "runtime", "node_modules", "npm"), { recursive: true });
      for (const name of ["npm.cmd", "npm", "npx.cmd", "npx"]) if (existsSync(join(runtime, name))) await cp(join(runtime, name), join(download.directory, "runtime", name));
      await cp("dist/installer/node", join(download.directory, "node"), { recursive: true });
      await cp(helper, join(download.directory, "windows-host.exe"));
      await saveJson(join(download.directory, "bundle.json"), { version: download.version, installerVersion, sourceCommit: source.commit, nativeSha256, nodeVersion: process.versions.node, packaging: "script", downloadSource: "npm" });
      return download;
    };
    const first = await prepare("1.0.112");
    await verifyAun(await switchNpmPayload(context, first.directory, worker, false));
    assert.ok(await worker.address(), "真实 registry 后台未通过健康检查");
    const original = await readFile(join(context.install, "bundle.json"), "utf8");
    const replacement = await prepare("1.0.113");
    let attempts = 0;
    class FailedHealthBridge extends FixtureBridge {
      async install() {
        if (++attempts === 1) throw new Error("真机验收模拟新版健康检查失败");
        return super.install();
      }
    }
    await assert.rejects(switchNpmPayload(context, replacement.directory, new FailedHealthBridge(context, log, t.signal), false), /已恢复原载荷/);
    assert.equal(attempts, 2, "健康检查失败后没有真实重启原后台");
    assert.equal(await readFile(join(context.install, "bundle.json"), "utf8"), original);
    const address = await worker.address(); assert.ok(address, "回滚后原后台未恢复健康");
    const live = new BridgeApi(address.port, t.signal);
    assert.deepEqual(await updatePlugins(live, { status: value => t.diagnostic(value) }), [], "在线安装的基础插件更新未完成");
    await verifyAun(live);
    const requests: string[] = [], commands: string[][] = [];
    const api: Api = {
      async request<T = any>(path: string, method?: string, body?: unknown, timeout?: number): Promise<T> {
        requests.push(path); assert.ok(!path.includes("restart-desktop"), "验收禁止重启真实桌面");
        const result = await live.request<any>(path, method, body, timeout);
        return (path === "/api/agents/availability" ? { ...result, agents: result.agents.filter((agent: any) => agent.id === "workbuddy") } : result) as T;
      },
      async command<T = any>(argv: string[]): Promise<T> { commands.push([...argv]); return live.command<T>(argv); },
    };
    await api.request("/api/plugins/install", "POST", { packageName: "agent-bridge-workbuddy" }, 600_000);
    await api.request("/api/plugins/workbuddy/config", "PATCH", { executablePath: workbuddy, transport: "cdp", cdpPort: 9229, autoStart: false, dailyPoints: false });
    await api.request("/api/plugins/workbuddy/start", "POST");
    const health = await api.request<any>("/api/plugins/workbuddy/health");
    assert.equal(health.status, "ready"); assert.equal(health.details?.transport, "cdp");
    const wizard = new ConsoleWizard(log, undefined, false, value => t.diagnostic(value));
    t.signal.addEventListener("abort", () => wizard.controller.abort(t.signal.reason), { once: true });
    const find = async (id: string) => id === "workbuddy" ? workbuddy : undefined;
    const created = await new AutomaticSetup(api, context, log, wizard, find).run();
    assert.equal(created.completed, true, JSON.stringify(created.failures));
    assert.equal(created.ownerAid, created.bridgeAid, "全新管理员没有默认以自身为 Owner");
    const desktop = created.agents.workbuddy;
    assert.equal(desktop?.status, "bound"); assert.equal(desktop.mode, "create"); assert.ok(desktop.aid);
    assert.ok(desktop.messageTest?.requestId, "绑定后没有发送真实消息测试");
    assert.equal(desktop.messageTest.reply, desktop.messageTest.token, "WorkBuddy 没有返回正确测试回复");
    t.diagnostic(`真实桌面测试回复：${desktop.messageTest.reply}；请求 ${desktop.messageTest.requestId}`);
    const aid = desktop.aid;
    const ownership = async (value: string, owner: string) => {
      const data = (await api.command<any>(["ownership", value])).data;
      assert.equal(data.declaredOwner, owner); assert.equal(data.ownership.status, "consensus"); assert.equal(data.ownership.owner_aid, owner);
    };
    await ownership(created.bridgeAid, created.bridgeAid); await ownership(aid, created.bridgeAid);
    const identities = await api.request<any>("/api/plugins/aun/identities");
    const repeated = await new AutomaticSetup(api, context, log, wizard, find).run();
    assert.equal(repeated.completed, true, JSON.stringify(repeated.failures));
    assert.equal(repeated.bridgeAid, created.bridgeAid); assert.equal(repeated.agents.workbuddy.aid, aid); assert.equal(repeated.agents.workbuddy.status, "preserved");
    assert.equal((await api.request<any>("/api/plugins/aun/identities")).bindingTimes[aid], identities.bindingTimes[aid], "续装重复写入原绑定");
    assert.equal(commands.filter(argv => argv[0] === "message" && argv[1] === "send").length, 1, "续装重复发送已通过的测试");
    assert.equal((await api.request<any>("/api/plugins/aun/unbind", "POST", { aid })).ok, true);
    assert.equal((await api.request<any>("/api/plugins/aun/identities")).bindings[aid], undefined);
    const progress = await readJson<any>(join(context.state, "installer-onboarding.json"));
    delete progress.agents.workbuddy;
    await saveJson(join(context.state, "installer-onboarding.json"), progress);
    const rebound = await new AutomaticSetup(api, context, log, wizard, find, { agents: { workbuddy: { mode: "bind", aid } } }).run();
    assert.equal(rebound.completed, true, JSON.stringify(rebound.failures));
    assert.equal(rebound.bridgeAid, created.bridgeAid); assert.equal(rebound.ownerAid, created.ownerAid); assert.equal(rebound.agents.workbuddy.aid, aid); assert.equal(rebound.agents.workbuddy.mode, "bind");
    await ownership(aid, created.bridgeAid);
    assert.equal((await api.request<any>("/api/plugins/aun/identities")).bindings[aid], "workbuddy");
    assert.equal(commands.filter(argv => argv[0] === "create" && argv[1] === aid).length, 1, "续装或绑定已有身份重复创建桌面 AID");
    assert.equal(rebound.agents.workbuddy.messageTest?.reply, rebound.agents.workbuddy.messageTest?.token);
    assert.equal(requests.some(path => path.includes("restart-desktop")), false);
    await saveJson(join(root, "验收结果.json"), { version: first.version, candidateVersion, rollback: true, bridgeAid: created.bridgeAid, ownerAid: created.ownerAid, workbuddyAid: aid, created: true, preserved: true, rebound: true, messageTest: desktop.messageTest, reboundMessageTest: rebound.agents.workbuddy.messageTest, log: log.file });
  } finally {
    try { await worker.stop(false, false); }
    finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  }
});

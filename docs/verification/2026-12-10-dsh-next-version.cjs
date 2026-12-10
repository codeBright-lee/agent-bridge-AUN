// 用法：node 本脚本 <候选包目录> <预期桌面版本> <源码提交> [CDP端口]
// 只读验收安装发现、版本比较及可选的运行页面，不启动桌面、不发送任务。
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs/promises");

(async () => {
  const [directory, expectedVersion, sourceCommit, port] = process.argv.slice(2);
  assert.ok(directory && expectedVersion && /^[a-f0-9]{40}$/.test(sourceCommit || ""), "必须指定候选包目录、预期桌面版本和源码提交");
  const root = path.resolve(directory);
  const { findWindowsExecutable, readWindowsExecutableVersion } = require(path.join(root, "dist/src-ts/plugins/desktop-launch.js"));
  const { DshPlugin } = require(root);
  const { DshCdpClient } = require(path.join(root, "dist/src-ts/plugins/dsh/cdp-client.js"));
  const executable = await findWindowsExecutable("DeepSeek Harness.exe");
  assert.ok(executable, "未自动发现 DSH 安装");
  const installedVersion = await readWindowsExecutableVersion(executable);
  assert.equal(installedVersion, expectedVersion, "安装版本必须保留真实发布后缀");
  const report = { hostname: os.hostname(), sourceCommit, mocked: false, executable, installedVersion };
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-next-version-"));
  const client = new DshCdpClient({ port: Number(port || 9226), connectionTimeoutMs: 5000 });
  const plugin = new DshPlugin({ client });
  try {
    await plugin.activate({ config: { autoStart: false }, dataDir, desktopStartup: "connect-only" });
    if (port) {
      assert.equal((await plugin.health()).status, "ready", "真实桌面 CDP 必须可连接");
      const inspection = await plugin.desktopLayoutAdapter.inspect();
      assert.equal(inspection.state, "idle", "真实桌面必须满足只读采集条件");
      assert.equal(inspection.identity.desktopVersion, expectedVersion, "运行页面版本必须与安装版本相同");
      report.runningIdentity = inspection.identity;
      const profile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity: inspection.identity, revision: 1, min_plugin_version: "0.0.0", controls: inspection.controls };
      const probe = await plugin.desktopLayoutAdapter.probe(profile, "chat");
      assert.equal(probe.ok, true, probe.reason);
      report.layoutProbe = probe;
    }
    const versions = await plugin.desktopLayoutAdapter.versions();
    assert.equal(versions.installed?.desktopVersion, expectedVersion, "兼容检测适配器必须返回正确安装版本");
    report.versions = versions;
    report.runningChecked = Boolean(port);
  } finally {
    await plugin.deactivate("reload", { preserveDesktop: true });
    await fs.rm(dataDir, { recursive: true, force: true });
  }
  console.log(JSON.stringify(report, null, 2));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });

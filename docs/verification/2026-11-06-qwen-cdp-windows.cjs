// 千问 CDP 真机验收：仅操作本次指定的千问实例，保留逐步证据。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { join, dirname } = require("node:path");
const action = process.argv[2] || "snapshot";
const version = "1.0.35";
const name = "agent-bridge-qwenwork";
const state = join(process.env.APPDATA, "agent-bridge/state");
const evidence = join(process.env.USERPROFILE, `qwen-cdp-${version}-${action}.json`);
const base = "http://127.0.0.1:26107";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ps = script => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" + script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
const api = async (path, body) => {
  const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) });
  const value = await response.json();
  assert.ok(response.ok, `${path} ${response.status} ${JSON.stringify(value)}`);
  return value;
};
const plugin = async () => (await api("/api/plugins")).plugins.find(item => item.id === "qwenwork");
const processes = () => {
  const value = JSON.parse(ps("@(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'QwenWorkCN.exe' } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate) | ConvertTo-Json -Compress") || "[]");
  return Array.isArray(value) ? value : [value];
};
const mains = list => list.filter(item => !/--type=|browser-extension-relay-worker/i.test(item.CommandLine || ""));
const snapshot = async () => ({ at: new Date().toISOString(), plugin: await plugin(), health: await api("/api/plugins/qwenwork/health"), processes: processes() });
async function digest(directory) {
  const files = [];
  async function walk(current, relative = "") {
    for (const item of await fs.readdir(current, { withFileTypes: true })) {
      const path = relative ? `${relative}/${item.name}` : item.name;
      if (item.isDirectory()) await walk(join(current, item.name), path);
      else { assert.ok(item.isFile()); files.push([path, createHash("sha256").update(await fs.readFile(join(current, item.name))).digest("hex")]); }
    }
  }
  await walk(directory);
  files.sort(([a], [b]) => a.localeCompare(b, "en"));
  return { files: files.length, sha256: createHash("sha256").update(JSON.stringify(files)).digest("hex") };
}
async function idle(record) {
  const { QwenCdpClient } = require(join(record.path, "dist/src-ts/plugins/qwenwork/cdp-client.js"));
  const client = new QwenCdpClient({ port: 9228 });
  try {
    await client.connect();
    const value = await client.evaluate('({input:document.querySelector("[contenteditable=true]")?.innerText,generating:!!document.querySelector("button[aria-label=停止],button[aria-label=停止生成]"),login:document.body.innerText.includes("欢迎使用千问办公")&&document.body.innerText.includes("登录/注册")})');
    if (["ordinary", "startup"].includes(action) && value.input === undefined && value.login && !value.generating) return value;
    assert.equal(value.input, "", "存在未发送草稿，停止验收");
    assert.equal(value.generating, false, "桌面正在生成，停止验收");
    return value;
  } finally { client.close(); }
}
async function ready() {
  for (let index = 0; index < 180; index++) {
    const record = await plugin();
    const health = await api("/api/plugins/qwenwork/health");
    if (record.status === "ready" && health.status === "ready") return snapshot();
    await sleep(500);
  }
  throw new Error("90 秒内未恢复就绪");
}
(async () => {
  const result = { action, version, startedAt: new Date().toISOString(), steps: [], ok: false };
  const save = async (step, value) => { result.steps.push({ step, value }); await fs.writeFile(evidence, JSON.stringify(result, null, 2)); console.log(JSON.stringify({ step, value })); };
  try {
    const before = await snapshot();
    await save("before", before);
    if (action === "install" || action === "registry") {
      const archive = join(process.env.USERPROFILE, `${name}-${version}.tgz`);
      const integrity = "sha512-" + createHash("sha512").update(await fs.readFile(archive)).digest("base64");
      const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
      const prefix = action === "install" ? join(state, "downloads", name, version) : join(process.env.USERPROFILE, `qwen-registry-${version}`);
      execFileSync(process.execPath, [npm, "install", "--prefix", prefix, "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", ...(action === "install" ? ["--offline", archive] : [`${name}@${version}`, "--registry=https://registry.npmjs.org"])], { windowsHide: true, timeout: 120_000 });
      const expected = await digest(join(prefix, "node_modules", name));
      const instance = require(join(prefix, "node_modules", name)).default();
      assert.equal(instance.manifest.version, version);
      if (before.health.status === "ready") await save("idle", await idle(before.plugin));
      await save("update", await api("/api/plugins/qwenwork/update", { packageName: name, version }));
      const after = await ready();
      assert.equal(after.plugin.version, version);
      assert.deepEqual(await digest(after.plugin.path), expected);
      await save("package", { integrity, installedDigest: expected });
      await save("after", after);
    } else if (action === "new") {
      await save("idle", await idle(before.plugin));
      const { QwenCdpClient } = require(join(before.plugin.path, "dist/src-ts/plugins/qwenwork/cdp-client.js"));
      const client = new QwenCdpClient({ port: 9228 });
      try {
        await client.connect();
        const urlBefore = await client.evaluate("location.href");
        await client.createSession(undefined, true, true);
        const fresh = await client.evaluate('({url:location.href,blank:!!document.querySelector(".new-task-model-selector"),messages:document.querySelectorAll("[data-message-id]").length})');
        assert.equal(fresh.blank, true); assert.equal(fresh.messages, 0);
        await client.createSession();
        await save("new", { urlBefore, ...fresh, repeated: true });
      } finally { client.close(); }
    } else if (action === "startup") {
      await save("idle", await idle(before.plugin));
      await api("/api/plugins/qwenwork/stop", {});
      const load = require(before.plugin.path);
      const { terminateWindowsDesktop } = require(join(before.plugin.path, "dist/src-ts/plugins/desktop-launch.js"));
      await save("terminated", await terminateWindowsDesktop(mains(before.processes)[0].ExecutablePath));
      const client = load.default({ httpPort: 0, healthIntervalMs: 30_000 });
      const config = { executablePath: mains(before.processes)[0].ExecutablePath, httpPort: 0, startupTimeoutMs: 1 };
      try {
        await client.activate({ dataDir: join(process.env.USERPROFILE, "qwen-startup-verification"), config, logger: { info: message => console.log(message), error: message => console.log(message) } });
        const initial = await client.health();
        assert.notEqual(initial.status, "ready", "应先复现启动超时");
        // 注入的一毫秒超时只用于首次失败，下一轮恢复使用实际启动等待时间。
        config.startupTimeoutMs = 30_000;
        await save("initial-timeout", initial);
        for (let index = 0; index < 180 && (await client.health()).status !== "ready"; index++) await sleep(500);
        assert.equal((await client.health()).status, "ready");
        await save("timer-recovered", await client.health());
      } finally { await client.deactivate("stop"); await api("/api/plugins/qwenwork/start", {}); }
      await save("after", await ready());
    } else if (["reload", "crash", "ordinary"].includes(action)) {
      await save("idle", await idle(before.plugin));
      assert.equal(mains(before.processes).length, 1, "应仅有一个千问主进程");
      const previous = mains(before.processes)[0];
      if (action === "reload") await api("/api/plugins/qwenwork/reload", {});
      else {
        if (action === "ordinary") await api("/api/plugins/qwenwork/stop", {});
        const { terminateWindowsDesktop } = require(join(before.plugin.path, "dist/src-ts/plugins/desktop-launch.js"));
        await save("terminated", await terminateWindowsDesktop(previous.ExecutablePath));
        if (action === "ordinary") {
          // SSH 位于会话 0；使用交互令牌复现用户在桌面普通启动的实例。
          ps(`$name='MAB-Qwen-CDP-${Date.now()}';$principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited;try{Register-ScheduledTask -TaskName $name -Action (New-ScheduledTaskAction -Execute '${previous.ExecutablePath.replaceAll("'", "''")}') -Principal $principal -Force | Out-Null;Start-ScheduledTask -TaskName $name;Start-Sleep -Seconds 2}finally{Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue}`);
          for (let index = 0; index < 40 && !mains(processes()).length; index++) await sleep(250);
          await sleep(10_000);
          const ordinary = mains(processes());
          assert.equal(ordinary.length, 1);
          assert.doesNotMatch(ordinary[0].CommandLine, /--remote-debugging/);
          await save("ordinary", ordinary);
          await api("/api/plugins/qwenwork/start", {});
        }
      }
      const after = await ready();
      const current = mains(after.processes);
      assert.equal(current.length, 1);
      assert.notEqual(current[0].ProcessId, previous.ProcessId);
      assert.match(current[0].CommandLine, /--remote-debugging-port=9228/);
      assert.ok((await fetch("http://127.0.0.1:9228/json/version")).ok);
      await save("after", after);
    } else assert.equal(action, "snapshot");
    result.ok = true;
  } catch (error) { result.error = error.stack; console.error(error.stack); process.exitCode = 1; }
  finally { result.finishedAt = new Date().toISOString(); await fs.writeFile(evidence, JSON.stringify(result, null, 2)); console.log(JSON.stringify({ evidence, ok: result.ok })); }
})();

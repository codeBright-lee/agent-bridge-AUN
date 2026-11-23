import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);

test("发布预检按真实 npm 包名选择原目录并实际加载入口", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-publish-name-"));
  const bin = join(root, "bin");
  const packageRoot = join(root, "packages", "personal-assistant");
  try {
    const ids = ["hermes", "qwenwork", "abweb", "dsh", "dsh-chrome", "doubao", "aun", "workbuddy", "zcode", "feishu", "feishu-desktop", "chatgpt", "codex-cli", "codex-tunnel", "claude-cli", "cc-tunnel", "personal-assistant", "manager"];
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "mu-agent-bridge", version: "1.0.0" }));
    for (const id of ids) {
      const directory = join(root, "packages", id); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "package.json"), JSON.stringify({ name: id === "personal-assistant" ? "agent-bridge-pa" : `agent-bridge-${id}`, version: "1.0.0", main: "index.js", agentBridge: { id, plugin: "./plugin.json" } }));
      await writeFile(join(directory, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js" }));
      await writeFile(join(directory, "index.js"), `module.exports=class { manifest={id:${JSON.stringify(id)},version:'1.0.0'}; };`);
    }
    await mkdir(bin);
    await writeFile(join(bin, "npm"), `#!${process.execPath}\nif(process.argv[2]==='pack')process.stdout.write(JSON.stringify([{files:['index.js','plugin.json','config.schema.json'].map(path=>({path}))}]));`);
    await chmod(join(bin, "npm"), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const script = join(process.cwd(), "scripts", "publish-packages.mjs");
    const result = await execFileAsync(process.execPath, [script, "--only=agent-bridge-pa"], { cwd: root, env });
    assert.match(result.stdout, /agent-bridge-pa@1.0.0：打包预检通过/);
    const hermes = await execFileAsync(process.execPath, [script, "--only=agent-bridge-hermes"], { cwd: root, env });
    assert.match(hermes.stdout, /agent-bridge-hermes@1.0.0：打包预检通过/);
    const codexTunnel = await execFileAsync(process.execPath, [script, "--only=agent-bridge-codex-tunnel"], { cwd: root, env });
    assert.match(codexTunnel.stdout, /agent-bridge-codex-tunnel@1.0.0：打包预检通过/);
    const ccTunnel = await execFileAsync(process.execPath, [script, "--only=agent-bridge-cc-tunnel"], { cwd: root, env });
    assert.match(ccTunnel.stdout, /agent-bridge-cc-tunnel@1.0.0：打包预检通过/);
    await assert.rejects(execFileAsync(process.execPath, [script, "--only=agent-bridge-personal-assistant"], { cwd: root, env }), /未知发布包/);
    await writeFile(join(packageRoot, "index.js"), "throw new Error('入口加载失败');");
    await assert.rejects(execFileAsync(process.execPath, [script, "--only=agent-bridge-pa"], { cwd: root, env }), /入口加载失败/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

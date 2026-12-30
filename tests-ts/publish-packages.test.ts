import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "agent-bridge-aun", version: "1.0.0" }));
    for (const id of ids) {
      const directory = join(root, "packages", id); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "package.json"), JSON.stringify({ name: id === "personal-assistant" ? "agent-bridge-pa" : id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`, version: "1.0.0", main: "index.js", agentBridge: { id, plugin: "./plugin.json" } }));
      await writeFile(join(directory, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js" }));
      await writeFile(join(directory, "config.schema.json"), "{}");
      await writeFile(join(directory, "index.js"), `module.exports=class { manifest={id:${JSON.stringify(id)},version:'1.0.0'}; };`);
    }
    await mkdir(join(root, "dist", "src-ts"), { recursive: true });
    await writeFile(join(root, "dist", "src-ts", "cli.js"), "");
    for (const file of ["agent-bridge-install/SKILL.md", "agent-bridge-install/scripts/install.cjs", "agent-bridge-install/scripts/node/npm-install.js", "agent-bridge-install/scripts/node/plugin-packages.js", "agent-bridge-install/scripts/plugins.cjs", "agent-bridge-install/scripts/windows-host.exe", "agent-bridge-install/scripts/install-source.json", "agent-bridge-migrate/SKILL.md", "agent-bridge-migrate/scripts/migrate.cjs"]) {
      const target = join(root, "dist/skills", file);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, "测试技能文件");
    }
    for (const file of ["node/entry.js", "node/npm-install.js", "node/update.js", "node/desktop-package.js", "node/core-update-lock.js", "windows-host.exe", "install-source.json", "uninstall.ps1"]) {
      const target = join(root, "dist/installer", file);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, "测试维护文件");
    }
    const sourceFile = "dist/src-ts/build-source.json";
    const commit = "a".repeat(40);
    const source = { commit, dirty: false };
    await writeFile(join(root, sourceFile), JSON.stringify(source));
    for (const installer of ["dist/installer", "dist/skills/agent-bridge-install/scripts", "dist/agent-bridge-install"]) {
      const helper = "测试 Windows 辅助程序";
      await mkdir(join(root, installer), { recursive: true });
      await writeFile(join(root, installer, "windows-host.exe"), helper);
      await writeFile(join(root, installer, "install-source.json"), JSON.stringify({
        installerVersion: "1.0.114", sourceCommit: commit, nativeSha256: createHash("sha256").update(helper).digest("hex"),
      }));
    }
    for (const [directory, name] of [["legacy-bridge", "mu-agent-bridge"], ["legacy-daemon", "mu-agent-daemon"]]) {
      const legacy = join(root, "dist/packages", directory);
      await mkdir(join(legacy, "dist/src-ts"), { recursive: true });
      await writeFile(join(legacy, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
      await writeFile(join(legacy, "dist/src-ts/cli.js"), "");
      await cp(join(root, sourceFile), join(legacy, sourceFile));
      await cp(join(root, "dist/skills"), join(legacy, "dist/skills"), { recursive: true });
      await cp(join(root, "dist/installer"), join(legacy, "dist/installer"), { recursive: true });
    }
    await mkdir(bin);
    await writeFile(join(bin, "npm"), `#!${process.execPath}\nif(process.argv[2]==='pack'){const {readdirSync}=require('node:fs');const files=readdirSync('.',{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>({path:require('node:path').relative('.',require('node:path').join(f.parentPath,f.name))}));process.stdout.write(JSON.stringify([{files}]))}`);
    await chmod(join(bin, "npm"), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const script = join(process.cwd(), "scripts", "publish-packages.mjs");
    await writeFile(join(root, sourceFile), JSON.stringify({ commit: "unknown", dirty: true }));
    await assert.rejects(execFileAsync(process.execPath, [script, "--only=agent-bridge-aun"], { cwd: root, env }), /构建来源/);
    await writeFile(join(root, sourceFile), JSON.stringify(source));
    const primarySource = join(root, "dist/installer/install-source.json");
    await writeFile(primarySource, JSON.stringify({ sourceCommit: "unknown", installerVersion: "1.0.114" }));
    await assert.rejects(execFileAsync(process.execPath, [script, "--only=agent-bridge-aun", "--check-built"], { cwd: root, env }), /来源清单或完整性/);
    await cp(join(root, "dist/agent-bridge-install/install-source.json"), primarySource);
    for (const name of ["agent-bridge-aun", "agent-bridge-auncore", "mu-agent-bridge", "mu-agent-daemon"]) {
      const selected = await execFileAsync(process.execPath, [script, `--only=${name}`], { cwd: root, env });
      assert.equal(selected.stdout.split("打包预检通过").length - 1, 1, selected.stdout);
      assert.ok(selected.stdout.includes(`${name}@1.0.0：打包预检通过`));
    }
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

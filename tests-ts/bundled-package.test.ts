import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const ids = ["abweb", "aun", "chatgpt", "claude-cli", "codex-cli", "doubao", "dsh", "feishu", "personal-assistant", "qwenwork", "workbuddy"];

test("独立包和默认插件的运行时依赖可加载且代码版本一致", async () => {
  const load = createRequire(__filename);
  for (const id of ids) {
    for (const root of ["packages", "plugins"]) {
      const directory = join(process.cwd(), root, id);
      const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")) as { entry: string; version: string };
      assert.doesNotThrow(() => load(join(directory, manifest.entry)), `${root}/${id} 的运行时依赖必须完整`);
      const instance = new (load(join(directory, manifest.entry)).default)();
      assert.equal(instance.manifest.version, manifest.version, `${root}/${id} 的运行时代码版本必须与包声明一致`);
    }
  }
});

test("核心插件目录包含全部默认插件及其可加载入口", async () => {
  const packageJson = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")) as { files?: string[] };
  assert.ok(packageJson.files?.includes("plugins/"));
  for (const id of ids) {
    const directory = join(process.cwd(), "plugins", id);
    const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")) as { id: string; entry: string };
    assert.equal(manifest.id, id);
    const packageManifest = JSON.parse(await readFile(join(process.cwd(), "packages", id, "plugin.json"), "utf8"));
    assert.deepEqual(manifest, packageManifest);
    const schema = JSON.parse(await readFile(join(directory, "config.schema.json"), "utf8"));
    const packageSchema = JSON.parse(await readFile(join(process.cwd(), "packages", id, "config.schema.json"), "utf8"));
    assert.deepEqual(packageSchema, schema, `${id} 独立包与内置插件的配置声明必须一致`);
    await access(join(directory, manifest.entry));
    const meta = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    assert.equal(meta.name, `agent-bridge-${id}`);
    assert.equal(meta.version, packageManifest.version);
  }
});

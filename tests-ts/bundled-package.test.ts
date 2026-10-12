import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const ids = ["abweb", "aun", "chatgpt", "doubao", "dsh", "feishu", "qwenwork", "workbuddy"];

test("核心插件目录包含全部默认插件及其可加载入口", async () => {
  const packageJson = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")) as { files?: string[] };
  assert.ok(packageJson.files?.includes("plugins/"));
  for (const id of ids) {
    const directory = join(process.cwd(), "plugins", id);
    const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")) as { id: string; entry: string };
    assert.equal(manifest.id, id);
    const packageManifest = JSON.parse(await readFile(join(process.cwd(), "packages", id, "plugin.json"), "utf8"));
    assert.deepEqual(manifest, packageManifest);
    await access(join(directory, "config.schema.json"));
    await access(join(directory, manifest.entry));
    await assert.rejects(access(join(directory, "package.json")));
  }
});

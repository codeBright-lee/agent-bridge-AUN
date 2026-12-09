import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendBoundedOutput } from "../src-ts/bounded-output";

test("后台输出始终限制两份文件总量，升级时清除超限旧日志", async () => {
  const root = await mkdtemp(join(tmpdir(), "aba-output-limit-")), file = join(root, "daemon.log");
  try {
    await writeFile(file, "旧".repeat(2000)); await writeFile(`${file}.1`, "旧".repeat(2000));
    for (let i = 0; i < 30; i++) {
      appendBoundedOutput(file, Buffer.from(`${i} 最新日志\n`.repeat(10)), 1000);
      const total = (await Promise.all((await readdir(root)).map(name => stat(join(root, name))))).reduce((sum, info) => sum + info.size, 0);
      assert.ok(total <= 1000);
    }
    assert.match(await readFile(file, "utf8"), /29 最新日志/);
    appendBoundedOutput(file, Buffer.from("超长".repeat(5000)), 1000);
    assert.ok((await stat(file)).size <= 500);
  } finally { await rm(root, { recursive: true, force: true }); }
});

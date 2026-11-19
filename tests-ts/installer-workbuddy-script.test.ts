import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);
const builder = join(process.cwd(), "scripts", "build-workbuddy-install-script.mjs");

test("WorkBuddy 安装脚本绑定 MSI 版本和摘要，预览不会调用安装程序", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mab-workbuddy-script-"));
  try {
    const msi = join(directory, "1.0.105-Bridge安装维护.msi");
    const output = join(directory, "generated.ps1");
    const contents = Buffer.from("msi fixture bytes");
    const sha256 = createHash("sha256").update(contents).digest("hex");
    await writeFile(msi, contents);
    await execute(process.execPath, [builder, "--msi", msi, "--output", output]);
    const script = await readFile(output, "utf8");
    assert.ok(script.startsWith("\uFEFF"));
    assert.match(script, /\$expectedVersion = '1\.0\.105'/);
    assert.ok(script.includes(`$expectedSha256 = '${sha256}'`));
    assert.match(script, /if \(\$Preview\)[\s\S]*?exit 0/);
    assert.match(script, /Start-Process -FilePath \$msiexec[\s\S]*?-Wait/);
    assert.doesNotMatch(script, /__MSI_/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("WorkBuddy 安装脚本生成器拒绝非本工程命名的 MSI", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mab-workbuddy-script-invalid-"));
  try {
    const msi = join(directory, "installer.msi");
    await writeFile(msi, "msi fixture bytes");
    await assert.rejects(execute(process.execPath, [builder, "--msi", msi, "--output", join(directory, "out.ps1")]), /MSI 文件名须为/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

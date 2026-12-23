import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

test("Windows 版本核验将 Provider 日志转成纯文本且限制读取数量", { skip: process.platform !== "win32" }, async () => {
  const result = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "tests/windows-desktop-version-audit.test.ps1"], { timeout: 30_000, windowsHide: true });
  assert.match(result.stdout, /序列化500次通过/);
});

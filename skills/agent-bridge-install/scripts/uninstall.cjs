#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");

try {
  const argv = process.argv.slice(2);
  const options = { "--preview": "-Preview", "--remove-data=1": "-RemoveUserData", "--remove-bindings=1": "-RemoveBindings" };
  if (argv.length === 1 && argv[0] === "--help") {
    console.log("用法：node scripts/uninstall.cjs [--preview] [--remove-data=1] [--remove-bindings=1]\n默认保留配置、会话和 AID 私钥；--preview 只读预览，--remove-data=1 明确清除本工程数据及创建的本地密钥。MSI 程序文件由 Windows Installer 卸载。");
  } else {
    for (const value of argv) if (!Object.hasOwn(options, value)) throw new Error(`不支持的卸载参数：${value}`);
    if (process.platform !== "win32" || !process.env.WINDIR) throw new Error("该卸载入口目前支持 Windows。");
    const result = spawnSync(join(process.env.WINDIR, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(__dirname, "uninstall.ps1"), ...argv.map(value => options[value])], { stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
} catch (error) {
  console.error(`卸载未完成：${error.message}`);
  process.exitCode = 1;
}

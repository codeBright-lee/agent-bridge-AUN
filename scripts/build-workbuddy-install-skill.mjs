import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) throw new Error("用法：node scripts/build-workbuddy-install-skill.mjs <输出文本文件>");
const file = resolve(output);
await mkdir(dirname(file), { recursive: true });
try {
  await writeFile(file, await readFile(new URL("../skills/agent-bridge-install/SKILL.md", import.meta.url)), { flag: "wx" });
} catch (error) {
  if (error.code === "EEXIST") throw new Error("输出文件已存在，不覆盖已有交付物。");
  throw error;
}
console.log(`安装 Skill 已生成，请将全文交给具备终端执行权限的 Windows 桌面 Agent：${file}`);

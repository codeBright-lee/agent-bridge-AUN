import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const script = resolve("skills/agent-bridge-migrate/scripts/migrate.cjs");

test("迁移 Skill 遇到旧后台能力不足时只读失败，不运行旧迁移命令", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-skill-old-"));
  try {
    await mkdir(join(home, ".agent-bridge"));
    const cli = join(home, "cli.cjs");
    await writeFile(cli, "require('node:fs').writeFileSync(__filename+'.called','错误调用');");
    await writeFile(join(home, ".agent-bridge/paths.json"), JSON.stringify({ node: process.execPath, cli }));
    await assert.rejects(promisify(execFile)(process.execPath, [script, "--preview"], { env: { ...process.env, HOME: home, USERPROFILE: home } }), /先升级后台/);
    await assert.rejects(readFile(`${cli}.called`), { code: "ENOENT" });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("迁移 Skill 预检只调用检查动作，不停止后台或创建日志备份", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-skill-preview-"));
  try {
    await mkdir(join(home, ".agent-bridge"));
    const cli = join(home, "cli.cjs");
    await writeFile(cli, `// args[0] === "migrate" && args[1] === "--check"\nif (process.argv[2] !== 'migrate' || process.argv[3] !== '--check') throw Error('错误调用'); const fs=require('node:fs');fs.writeFileSync(__filename+'.called',JSON.stringify(process.argv.slice(2)));console.log(JSON.stringify({supported:true,retryIntervalMs:300000,stateDirectory:'旧目录',targetStateDirectory:'新目录',cleanup:{removed:[],deferred:['占用目录'],candidates:['占用目录']}}));`);
    await writeFile(join(home, ".agent-bridge/paths.json"), JSON.stringify({ node: process.execPath, cli }));
    const { stdout } = await promisify(execFile)(process.execPath, [script, "--preview"], { env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.deepEqual(JSON.parse(await readFile(`${cli}.called`, "utf8")), ["migrate", "--check"]);
    assert.match(stdout, /占用目录/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("迁移 Skill 不把普通失败误报为等待重试", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-skill-failed-"));
  try {
    await mkdir(join(home, ".agent-bridge"));
    const cli = join(home, "cli.cjs");
    await writeFile(cli, `// args[0] === "migrate" && args[1] === "--check"\nif(process.argv[3]==='--check'){console.log('{}');}else{console.error('安装未成功：权限不足');process.exitCode=1;}`);
    await writeFile(join(home, ".agent-bridge/paths.json"), JSON.stringify({ node: process.execPath, cli }));
    await assert.rejects(promisify(execFile)(process.execPath, [script], { env: { ...process.env, HOME: home, USERPROFILE: home } }), (error: any) => error.code === 1);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("清理暂缓后 AUN 迁移冲突仍保留硬失败退出码", async () => {
  const home = await mkdtemp(join(tmpdir(), "aba-skill-conflict-"));
  try {
    await mkdir(join(home, ".agent-bridge"));
    const cli = join(home, "cli.cjs");
    await writeFile(cli, `// args[0] === "migrate" && args[1] === "--check"\nif(process.argv[3]==='--check'){console.log('{}');}else{console.error('旧桌面目录清理暂缓；新旧 AUN 身份目录冲突');process.exitCode=1;}`);
    await writeFile(join(home, ".agent-bridge/paths.json"), JSON.stringify({ node: process.execPath, cli }));
    await assert.rejects(promisify(execFile)(process.execPath, [script], { env: { ...process.env, HOME: home, USERPROFILE: home } }), (error: any) => error.code === 1);
  } finally { await rm(home, { recursive: true, force: true }); }
});

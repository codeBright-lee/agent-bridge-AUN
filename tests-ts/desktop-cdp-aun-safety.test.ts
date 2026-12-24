import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("CDP 真机验收只允许显式独立身份通过联网前检查", async t => {
  const root = await mkdtemp(join(tmpdir(), "cdp-aun-safety-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(process.cwd(), "tests-ts/desktop-cdp-aun.cjs");
  const code = await readFile(script, "utf8");
  const evol = join(root, "evolcore"), isolated = join(root, "isolated");
  const self = "cdp-verify.agentid.cn", peer = "zcode246.agentid.cn";
  await mkdir(join(evol, "agents", self), { recursive: true });
  await mkdir(isolated);
  const sharedLink = join(root, "shared-link");
  await symlink(evol, sharedLink, "junction");
  const cases = [
    { name: "旧命令没有独立身份时停止", args: [], pattern: /独立.*身份/ },
    { name: "禁止借用正式 devproj 身份", args: ["devproj.agentid.cn", isolated], pattern: /devproj.*正式身份/ },
    { name: "禁止借用 EvolCore 的身份目录", args: ["cdp-other.agentid.cn", evol], pattern: /独立.*目录/ },
    { name: "目录链接不能绕过共享身份检查", args: ["cdp-other.agentid.cn", sharedLink], pattern: /独立.*目录/ },
    { name: "禁止相对身份目录", args: ["cdp-other.agentid.cn", "relative"], pattern: /绝对路径/ },
    { name: "禁止向自身发验收消息", args: [peer, isolated], pattern: /自身/ },
    { name: "禁止使用已经托管的身份", args: [self, isolated], pattern: /已托管/ },
    { name: "独立身份可以进入 SDK 加载阶段", args: ["cdp-other.agentid.cn", isolated], pattern: /SDK 加载边界/, loads: 1 },
  ];
  await writeFile(join(evol, "agents", self, "config.json"), "{}");
  for (const item of cases) await t.test(item.name, async () => {
    let sdkLoads = 0, failure = "";
    const proc = { argv: [process.execPath, script, peer, join(root, "report.json"), ...item.args], env: { EVOLCORE_HOME: evol }, exitCode: 0 };
    await new Promise<void>((resolve, reject) => {
      runInNewContext(code, {
        require: (id: string) => id.endsWith("sdk-loader.js")
          ? { loadAunSdkPackage: async () => { sdkLoads++; throw new Error("SDK 加载边界"); } }
          : require(id),
        process: { ...proc, cwd: () => process.cwd() },
        console: { error: (message: string) => { failure = message; resolve(); }, log: () => reject(new Error("危险参数不应开始验收")) },
      }, { filename: script });
    });
    assert.match(failure, item.pattern);
    assert.equal(sdkLoads, item.loads ?? 0, "只有独立身份才能进入 SDK 加载阶段");
  });
});

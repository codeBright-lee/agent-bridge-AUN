import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createTaskAbility, createTaskAliases } from "../src-ts/plugins/agent-task-ability";
import { PluginManager } from "../src-ts/plugin-manager";

// 只验证普通授权行为，不构造攻击性输入。
test("真实管理员入口绕过通用总结和会话命令，透传附件且请求结束后撤销能力", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-ingress-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const global = globalThis as any;
  try {
    const task = createTaskAbility(async () => { throw Error("列目录不得执行能力处理器"); });
    global.managerAbilities = [task, ...createTaskAliases(task, ["image"])];
    const fixtures = [
      ["aun", "channel", ["channel"], `module.exports={manifest:require('./plugin.json'),activate:async c=>{globalThis.managerIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready',details:{bindings:{'desktop.agentid.cn':'hermes','manager.agentid.cn':'manager'}}})};`],
      ["hermes", "agent", ["chat"], `module.exports={manifest:require('./plugin.json'),attachmentInput:true,get abilities(){return globalThis.managerAbilities},activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async r=>{globalThis.managerDesktopRequest=r;if(r.task==='增量'){await r.onMessage?.('重复',{delta:true});await r.onMessage?.('重复',{delta:true});return {text:'重复重复尾部',sessionId:'桌面会话'}}await r.onMessage?.('中间');return {text:r.task,sessionId:'桌面会话',attachments:r.attachments}}};`],
      ["manager", "agent", ["chat", "management"], `const {ManagerPlugin}=require(${JSON.stringify(resolve("dist/src-ts/plugins/manager"))});module.exports=new ManagerPlugin();`],
    ] as const;
    for (const [id, type, capabilities, code] of fixtures) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0-test.20261114.1", entry: "index.js", apiVersion: "1", capabilities }));
      await writeFile(join(dir, "index.js"), code);
    }
    await manager.discover();
    await manager.saveConfig("manager", { aid: "manager.agentid.cn", allowedPeers: ["owner.agentid.cn"], allowedAgents: [] });
    for (const id of ["hermes", "manager", "aun"]) await manager.start(id);
    let summaryCalls = 0;
    const original = manager.sessionManagement.command.bind(manager.sessionManagement);
    manager.sessionManagement.command = async (text, context) => { if (!text.startsWith("/sessions list")) { summaryCalls++; throw Error("不得走通用总结"); } return original(text, context); };
    const send = async (text: string, extra = {}) => {
      const replies: string[] = []; const attachments: unknown[] = [];
      await global.managerIngress.publish({ channel: "aun", recipientId: "manager.agentid.cn", peerId: "owner.agentid.cn", agentPlugin: "manager", text, reply: async (text: string) => { replies.push(text); }, replyAttachments: async (items: unknown, text: string) => { attachments.push(items); replies.push(text); }, ...extra });
      return { replies, attachments };
    };
    const help = JSON.parse((await send("/abhelp")).replies[0]);
    for (const text of ["给我生成一张图片", "找你下面的agent去生成啊", "今日工作总结", "/sessions summary --from abc", "/session switch 1", "/new", "/help", "/abcall workbuddy"]) {
      const { error, ...fallback } = JSON.parse((await send(text)).replies[0]);
      assert.match(error, /不支持/);
      assert.deepEqual(fallback, help);
      assert.ok(fallback.examples.some((entry: any) => entry.command.startsWith("/abcall workbuddy ")));
      assert.equal(global.managerDesktopRequest, undefined);
    }
    assert.equal(summaryCalls, 0);
    const list = async () => JSON.parse((await send("/ablist --json")).replies[0]).agents[0];
    const declared = await list();
    assert.equal(declared.abilityStatus, "known");
    assert.deepEqual(declared.abilities, global.managerAbilities.map(({ definition: { path, name, summary } }: any) => ({ path, name, summary })));
    assert.equal(global.managerDesktopRequest, undefined);
    global.managerAbilities = [];
    assert.deepEqual((await list()).abilities, []);
    assert.equal((await list()).abilityStatus, "known");
    global.managerAbilities = [{}];
    assert.equal((await list()).abilityStatus, "error");
    assert.deepEqual((await list()).abilities, []);
    await manager.stop("hermes");
    assert.equal((await list()).abilityStatus, "unavailable");
    assert.equal((await list()).callable, false);
    await manager.start("hermes");
    global.managerAbilities = [task, ...createTaskAliases(task, ["image"])];
    assert.match((await send("/ablist")).replies[0], /hermes.*生成图片/);
    const picture = [{ kind: "image", filename: "参考.png", contentType: "image/png", data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5X8AAAAASUVORK5CYII=", "base64") }];
    const explicit = await send("/abcall hermes --ability agent/image/generate 请画灯塔", { attachments: picture });
    assert.equal(global.managerDesktopRequest.task, "请画灯塔");
    assert.deepEqual(explicit.attachments, [picture]);
    const previous = global.managerDesktopRequest;
    global.managerAbilities = [];
    assert.match(JSON.parse((await send("/abcall hermes --ability agent/image/generate 请画灯塔")).replies[0]).error, /未声明/);
    assert.equal(global.managerDesktopRequest, previous);
    global.managerAbilities = [task, ...createTaskAliases(task, ["image"])];
    assert.deepEqual((await send('/abcall hermes 增量')).replies, ['重复', '重复', '尾部']);
    const missingImage = await send('/abcall hermes --ability agent/image/generate 增量');
    assert.deepEqual(missingImage.replies.slice(0, 2), ['重复', '重复']);
    assert.match(missingImage.replies[2], /^尾部[\s\S]*未返回实际图片/);
    assert.deepEqual(missingImage.attachments, []);
    const attachments = [{ kind: "file", filename: "说明.txt", contentType: "text/plain", data: new Uint8Array([97]) }];
    const body = "原文\n  第二行  ";
    const response = await send(`/abcall hermes ${body}`, { attachments });
    assert.deepEqual(response.replies, ["中间", body]);
    assert.deepEqual(response.attachments, [attachments]);
    assert.equal(global.managerDesktopRequest.task, body);
    assert.deepEqual(global.managerDesktopRequest.attachments, attachments);
    assert.equal(global.managerDesktopRequest.management, undefined);
    assert.ok(global.managerDesktopRequest.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse((await send("/ablist --json")).replies[0]).agents.map((item: any) => item.id), ["hermes"]);
    await assert.rejects(manager.handle("manager", { task: "/ablist", management: {} as never }), /无效或已撤销/);
  } finally {
    for (const id of ["aun", "manager", "hermes"]) await manager.stop(id).catch(() => {});
    await manager.logs.flush(); await rm(root, { recursive: true, force: true });
    delete global.managerIngress; delete global.managerDesktopRequest; delete global.managerAbilities;
  }
});

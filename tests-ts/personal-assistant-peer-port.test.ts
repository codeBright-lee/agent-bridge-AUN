import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PluginManager } from "../src-ts/plugin-manager";
import type { AunPeerMessagingPort } from "../src-ts/plugins/aun/peer-messaging";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pa-peer-port-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  const contexts = new Map<string, { aunPeerMessaging: AunPeerMessagingPort }>();
  const global = globalThis as unknown as { peerPortContexts: typeof contexts; peerPortAction?: (input: unknown) => Promise<unknown> };
  global.peerPortContexts = contexts;
  const ids = ["aun", "personal-assistant", "probe"];
  for (const id of ids) {
    const dir = join(root, id); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: id === "aun" ? "channel" : "agent", capabilities: id === "aun" ? ["channel"] : ["chat"], entry: "index.js", apiVersion: "1" }));
    const peerPort = id === "aun" ? ",aunPeerMessaging:{send:async input=>globalThis.peerPortAction(input),query:async input=>globalThis.peerPortAction(input)}" : "";
    await writeFile(join(dir, "index.js"), `module.exports={activate:async context=>globalThis.peerPortContexts.set(${JSON.stringify(id)},context),deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'})${peerPort}};`);
  }
  await manager.discover();
  await manager.saveConfig("personal-assistant", { selfAid: "self.agentid.cn" });
  for (const id of ids) await manager.start(id);
  return { manager, contexts, global, cleanup: async () => { for (const id of ids.reverse()) if (manager.get(id)?.instance) await manager.stop(id); delete (globalThis as any).peerPortContexts; delete (globalThis as any).peerPortAction; await rm(root, { recursive: true, force: true }); } };
}

test("消息端口仅限个人助理配置的selfAid，其他插件不能代发", async () => {
  const f = await fixture();
  try {
    let sends = 0;
    f.global.peerPortAction = async input => { sends++; return input; };
    const request = { selfAid: "self.agentid.cn", peerAid: "peer.agentid.cn", payload: { type: "text", text: "检查状态" } };
    await f.contexts.get("personal-assistant")!.aunPeerMessaging.send(request);
    await assert.rejects(f.contexts.get("personal-assistant")!.aunPeerMessaging.send({ ...request, selfAid: "other.agentid.cn" }), /selfAid/);
    await assert.rejects(f.contexts.get("probe")!.aunPeerMessaging.send(request), /仅个人助理/);
    assert.equal(sends, 1);
  } finally { await f.cleanup(); }
});

test("附件端口沿用 PA 身份和实例边界，不向其他插件开放", async () => {
  const f = await fixture();
  try {
    let reads = 0;
    f.global.peerPortAction = async input => { reads++; return input; };
    const request = { selfAid: "self.agentid.cn", peerAid: "peer.agentid.cn", requestId: "c-file", attachmentOutput: true };
    const port = f.contexts.get("personal-assistant")!.aunPeerMessaging as any;
    assert.deepEqual(await port.query(request), request);
    await assert.rejects(port.query({ ...request, selfAid: "other.agentid.cn" }), /selfAid/);
    await assert.rejects((f.contexts.get("probe")!.aunPeerMessaging as any).query(request), /仅个人助理/);
    await f.manager.reload("personal-assistant");
    await assert.rejects(port.query(request), /停止|失效/);
    assert.equal(reads, 1);
  } finally { await f.cleanup(); }
});

test("PA与AUN任一实例重载后旧消息端口失效，在途旧响应不能返回", async () => {
  for (const target of ["personal-assistant", "aun"]) {
    const f = await fixture();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    try {
      f.global.peerPortAction = async () => { entered(); await gate; return {}; };
      const port = f.contexts.get("personal-assistant")!.aunPeerMessaging;
      const pending = port.query({ selfAid: "self.agentid.cn", peerAid: "peer.agentid.cn", requestId: "c-one" });
      const rejected = assert.rejects(pending, /停止|失效|中止|取消|abort/i);
      await started;
      await f.manager.reload(target);
      release(); await rejected;
      if (target === "personal-assistant") await assert.rejects(port.query({ selfAid: "self.agentid.cn", peerAid: "peer.agentid.cn", requestId: "c-one" }), /停止|失效/);
    } finally { release(); await f.cleanup(); }
  }
});

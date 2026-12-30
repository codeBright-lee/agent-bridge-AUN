import assert from "node:assert/strict";
import test from "node:test";
import { runtimeMenuQuery } from "../src-ts/plugins/aun/runtime-menu";
import { AunPlugin } from "../src-ts/plugins/aun";
import { topicPeerKey, topicPeer } from "../src-ts/plugins/aun/thread-types";

const snapshot = { status: "running", connected: true, activePeers: 2, activeSessions: 3, model: "由桌面客户端管理（未上报具体模型）", effort: "由客户端管理（未上报推理强度）", source: "client" };

test("Codex 原生模型不可用时返回明确错误，不冒充空目录", () => {
  assert.throws(() => runtimeMenuQuery("model", { scope: "agent", view: "page" }, "a.agentid.cn", "owner.agentid.cn", "codex", snapshot), { code: "AGENT_UNAVAILABLE" });
});

test("AUN 关系键使用 URL 编码，非法编码返回协议错误而不是 URIError", () => {
  const peer = "owner.agentid.cn";
  assert.equal(topicPeerKey(peer), `aun#${encodeURIComponent(peer)}`);
  assert.equal(topicPeer(topicPeerKey(peer)), peer);
  assert.throws(() => topicPeer("aun#%E0%A4%A"), { code: "INVALID_ARGUMENT" });
});

test("AUN 运行信息 Menu 返回 App 可展示的状态、活跃对端、模型和推理强度", () => {
  const agent: any = runtimeMenuQuery("agent", { aid: "a.agentid.cn", scope: "agent" }, "a.agentid.cn", "owner.agentid.cn", "workbuddy", snapshot);
  assert.equal(agent.status, "running");
  assert.equal(agent.sessions.active_peers, 2);
  assert.equal(agent.config.baseagents.workbuddy.model, snapshot.model);
  const model: any = runtimeMenuQuery("model", { scope: "agent", self: "a.agentid.cn", baseagent: "workbuddy" }, "a.agentid.cn", "owner.agentid.cn", "workbuddy", snapshot);
  assert.equal(model.model, snapshot.model);
  assert.equal(model.writable, false);
  const effort: any = runtimeMenuQuery("effort", { scope: "relation", self: "a.agentid.cn", baseagent: "workbuddy", peerKey: "aun#owner.agentid.cn" }, "a.agentid.cn", "owner.agentid.cn", "workbuddy", snapshot);
  assert.equal(effort.effort, snapshot.effort);
  const mode: any = runtimeMenuQuery("chatmode", { scope: "relation", field: "private", peerKey: "owner.agentid.cn" }, "a.agentid.cn", "owner.agentid.cn", "workbuddy", snapshot);
  assert.equal(mode.mode, "interactive");
});

test("AUN 运行信息 Menu 拒绝修改和第三方关系读取", () => {
  assert.throws(() => runtimeMenuQuery("model", { scope: "agent", self: "a.agentid.cn", baseagent: "other" }, "a.agentid.cn", "owner.agentid.cn", "workbuddy", snapshot));
  assert.throws(() => runtimeMenuQuery("role", { view: "target", target: { kind: "private", peerAid: "other.agentid.cn" } }, "a.agentid.cn", "owner.agentid.cn", "workbuddy", snapshot));
});

test("AUN 模型投影只输出关联插件的安全字段，桌面配置不冒充实际模型", async () => {
  const plugin = new AunPlugin() as any;
  plugin.bindings = { "a.agentid.cn": "personal-assistant" };
  plugin.context = { pluginStatus: () => "ready" };
  plugin.controlPayload = async () => ({ model: "example-model", endpoint: "https://private.invalid", apiKey: "不能对外返回的配置", modelProvider: "openai" });
  const pa = await plugin.runtimeMenuSnapshot("a.agentid.cn");
  assert.equal(pa.model, "example-model");
  assert.equal(pa.source, "agent");
  assert.doesNotMatch(JSON.stringify(pa), /private.invalid|不能对外返回/);
  plugin.bindings["a.agentid.cn"] = "workbuddy";
  const desktop = await plugin.runtimeMenuSnapshot("a.agentid.cn");
  assert.match(desktop.model, /桌面客户端管理/);
  assert.doesNotMatch(desktop.model, /example-model/);
});

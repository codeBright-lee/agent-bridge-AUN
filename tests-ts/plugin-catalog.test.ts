import assert from "node:assert/strict";
import test from "node:test";
import { searchPluginCatalog } from "../src-ts/plugin-catalog";
import { validateManifest } from "../src-ts/plugin-manifest";

test("远程目录只返回声明平台类型的插件包", async () => {
  const get = async (url: string) => {
    if (url.includes("/-/v1/search")) return { objects: [
      { package: { name: "agent-bridge-workbuddy", version: "1.2.0", description: "办公 Agent" } },
      { package: { name: "agent-bridge-aun", version: "1.0.0", description: "AUN 通道" } },
      { package: { name: "agent-bridge-fake", version: "1.0.0" } },
    ] };
    const name = decodeURIComponent(url.split("/").pop()!);
    return { "dist-tags": { latest: name === "agent-bridge-workbuddy" ? "1.2.0" : "1.0.0" }, versions: { [name === "agent-bridge-workbuddy" ? "1.2.0" : "1.0.0"]: { agentBridge: name === "agent-bridge-fake" ? undefined : { plugin: "./plugin.json", type: name === "agent-bridge-aun" ? "channel" : "agent" } } } };
  };
  assert.deepEqual((await searchPluginCatalog("", get)).map(({ name, type }) => [name, type]), [
    ["agent-bridge-workbuddy", "agent"], ["agent-bridge-aun", "channel"],
  ]);
  assert.deepEqual((await searchPluginCatalog("aun", get)).map(({ name }) => name), ["agent-bridge-aun"]);
});

test("插件清单类型从能力兼容识别，冲突类型拒绝", () => {
  const base = { id: "sample", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] };
  assert.equal(validateManifest(base).type, "agent");
  assert.equal(validateManifest({ ...base, capabilities: ["channel", "channel.receive", "channel.send"], type: "channel" }).type, "channel");
  assert.throws(() => validateManifest({ ...base, type: "channel" }), /类型|type/);
});

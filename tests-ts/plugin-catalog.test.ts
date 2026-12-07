import assert from "node:assert/strict";
import test from "node:test";
import { searchPluginCatalog } from "../src-ts/plugin-catalog";
import * as catalog from "../src-ts/plugin-catalog";
import { validateManifest } from "../src-ts/plugin-manifest";

test("提供者目录分页获取全部插件并核对实际发布者", async () => {
  const pages: number[] = [];
  const get = async (url: string) => {
    if (url.includes("/-/v1/search")) {
      const params = new URL(url).searchParams;
      assert.equal(params.get("text"), "maintainer:m2lihui");
      const from = Number(params.get("from") ?? 0); pages.push(from);
      return { total: 3, objects: (from === 0 ? ["one", "other"] : ["two"]).map(id => ({ package: { name: "agent-bridge-" + id } })) };
    }
    const name = url.split("/").pop()!;
    return { "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { _npmUser: { name: name.endsWith("other") ? "other" : "m2lihui" }, agentBridge: { plugin: "./plugin.json", type: "agent" } } } };
  };
  const items = await (catalog as any).searchProviderPluginCatalog("m2lihui", get);
  assert.deepEqual(items.map((item: any) => item.id), ["one", "two"]);
  assert.deepEqual(pages, [0, 2]);
});

test("远程目录只返回声明平台类型的插件包", async () => {
  const get = async (url: string) => {
    if (url.includes("/-/v1/search")) return { objects: [
      { package: { name: "agent-bridge-workbuddy", version: "1.2.0", description: "办公 Agent" } },
      { package: { name: "agent-bridge-auncore", version: "1.0.0", description: "AUN 通道" } },
      { package: { name: "agent-bridge-aun", version: "1.0.104", description: "总包" } },
      { package: { name: "agent-bridge-fake", version: "1.0.0" } },
    ] };
    const name = decodeURIComponent(url.split("/").pop()!);
    return { "dist-tags": { latest: name === "agent-bridge-workbuddy" ? "1.2.0" : "1.0.0" }, versions: { [name === "agent-bridge-workbuddy" ? "1.2.0" : "1.0.0"]: { agentBridge: ["agent-bridge-fake", "agent-bridge-aun"].includes(name) ? undefined : { id: name === "agent-bridge-auncore" ? "aun" : "workbuddy", plugin: "./plugin.json", type: name === "agent-bridge-auncore" ? "channel" : "agent" } } } };
  };
  assert.deepEqual((await searchPluginCatalog("", get)).map(({ name, id, type }) => [name, id, type]), [
    ["agent-bridge-workbuddy", "workbuddy", "agent"], ["agent-bridge-auncore", "aun", "channel"],
  ]);
  assert.deepEqual((await searchPluginCatalog("aun", get)).map(({ name }) => name), ["agent-bridge-auncore"]);
});

test("远程目录优先返回显式插件 ID 并过滤无效声明", async () => {
  const declarations = new Map<string, unknown>([["agent-bridge-pa", "personal-assistant"], ["agent-bridge-empty", ""], ["agent-bridge-null", null], ["agent-bridge-number", 12], ["agent-bridge-invalid", "../pa"]]);
  const get = async (url: string) => {
    if (url.includes("/-/v1/search")) return { objects: [...declarations.keys()].map(name => ({ package: { name } })) };
    const name = decodeURIComponent(url.split("/").pop()!);
    return { "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { agentBridge: { id: declarations.get(name), plugin: "./plugin.json", type: "agent" } } } };
  };
  assert.deepEqual(await searchPluginCatalog("", get), [{ name: "agent-bridge-pa", id: "personal-assistant", version: "1.0.0", description: "", type: "agent" }]);
});

test("插件清单类型从能力兼容识别，冲突类型拒绝", () => {
  const base = { id: "sample", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] };
  assert.equal(validateManifest(base).type, "agent");
  assert.equal(validateManifest({ ...base, capabilities: ["channel", "channel.receive", "channel.send"], type: "channel" }).type, "channel");
  assert.throws(() => validateManifest({ ...base, type: "channel" }), /类型|type/);
});

test("Channel 管理页只能声明本插件的同源路径", () => {
  const base = { id: "sample", version: "1.0.0", type: "channel", entry: "index.js", apiVersion: "1", capabilities: ["channel"] };
  assert.equal(validateManifest({ ...base, managementPage: "/abweb/channels/sample" }).managementPage, "/abweb/channels/sample");
  for (const managementPage of ["https://other.invalid/page", "/abweb/channels/other", "/abweb/channels/sample?token=1", "/abweb/channels/sample/../other"]) {
    assert.throws(() => validateManifest({ ...base, managementPage }), /管理页面/);
  }
  assert.throws(() => validateManifest({ ...base, type: "agent", capabilities: ["chat"], managementPage: "/abweb/channels/sample" }), /管理页面/);
});

test("registry 尚保留旧 AUN 插件元数据时也不再列出总包名", async () => {
  const get = async (url: string) => url.includes("/-/v1/search")
    ? { total: 2, objects: ["agent-bridge-aun", "agent-bridge-auncore"].map(name => ({ package: { name } })) }
    : { "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { _npmUser: { name: "m2lihui" }, agentBridge: { id: "aun", plugin: "./plugin.json", type: "channel" } } } };
  assert.deepEqual((await searchPluginCatalog("", get)).map(item => item.name), ["agent-bridge-auncore"]);
  assert.deepEqual((await catalog.searchProviderPluginCatalog("m2lihui", get)).map(item => item.name), ["agent-bridge-auncore"]);
});

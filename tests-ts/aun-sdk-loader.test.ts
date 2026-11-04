import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadAunSdkPackage } from "../src-ts/plugins/aun/sdk-loader";

test("SDK 同路径热升级后加载新依赖图，不复用旧 ESM 客户端", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-sdk-cache-"));
  const write = async (version: string, methods: string) => {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "@agentunion/fastaun", type: "module", version, main: "dist/index.js" }));
    await writeFile(join(root, "dist", "index.js"), `export const VERSION=${JSON.stringify(version)}; export { AUNClient } from './client.js';`);
    await writeFile(join(root, "dist", "client.js"), `export class AUNClient { ${methods} }`);
  };
  try {
    await mkdir(join(root, "dist"));
    await write("0.5.25", "");
    const old = await loadAunSdkPackage(root);
    assert.equal(typeof old.AUNClient.prototype.checkOwnershipConsensus, "undefined");
    await write("0.5.31", "checkOwnershipConsensus() {} bindLocalSubaid() {}");
    const current = await loadAunSdkPackage(root);
    assert.equal(typeof current.AUNClient.prototype.checkOwnershipConsensus, "function");
    assert.equal(typeof current.AUNClient.prototype.bindLocalSubaid, "function");
    assert.equal(await loadAunSdkPackage(root), current);
  } finally { await rm(root, { recursive: true, force: true }); }
});

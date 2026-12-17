import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ControlServer } from "../src-ts/control-server";

test("布局候选管理接口受认证保护，并保留未找到、过期和缺证据状态", async () => {
  const manager = { desktopLayouts: {
    registerVerification: async (id: string) => {
      if (id !== "ok") throw Object.assign(new Error(id), { statusCode: id === "missing" ? 404 : id === "changed" ? 409 : 422 });
      return "verified-1";
    },
  } } as any;
  const server = new ControlServer({ manager });
  const remote: any = { statusCode: 0, setHeader() {}, end() {} };
  await (server as any).handle({ method: "POST", url: "/api/desktop-layouts/candidates/ok/verification", headers: {}, socket: { remoteAddress: "192.168.31.2" } }, remote);
  assert.equal(remote.statusCode, 401);
  const address = await server.start(), base = `http://${address.host}:${address.port}`;
  try {
    for (const [id, status] of [["missing", 404], ["changed", 409], ["evidence", 422], ["ok", 200]] as const) {
      const response = await fetch(`${base}/api/desktop-layouts/candidates/${id}/verification`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(response.status, status);
      if (id === "ok") assert.equal((await response.json()).verificationRecordId, "verified-1");
    }
  } finally { await server.stop(); }
});

test("管理页使用统一布局设置和结果弹窗，登记操作读取真实宿主证据", async () => {
  const html = await readFile("src-ts/plugins/abweb/public/index.html", "utf8"), script = await readFile("src-ts/plugins/abweb/public/app.ts", "utf8");
  for (const id of ["layout-publisher", "layout-owner", "layout-publisher-enabled", "layout-status", "layout-records"]) assert.ok(html.includes(`id="${id}"`));
  assert.ok(html.includes("本地布局自动适配默认开启，无需配置"));
  assert.ok(html.includes("不影响本地自动适配"));
  assert.ok(script.includes("_expectedRevision: layoutState?.revision"));
  assert.ok(script.includes("candidate.evidence?.at(-1)"));
  assert.ok(script.includes("result.verificationRecordId"));
});

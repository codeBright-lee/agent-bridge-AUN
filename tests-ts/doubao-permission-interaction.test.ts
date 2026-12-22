import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { PathLike } from "node:fs";
import fsPromises = require("node:fs/promises");
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";

test("豆包视频读权限申请保留原任务选择，不把授权题目当作完成", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "doubao-permission-workspace-"));
  const outside = await mkdtemp(join(tmpdir(), "doubao-permission-video-"));
  t.after(async () => { await rm(workspace, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  const videoPath = join(outside, "video.mp4");
  await writeFile(videoPath, "已生成但尚无读取权限的视频");
  const interaction = { interactionId: "permission.sandbox_auth", revision: "revision-one", sessionId: "123",
    prompt: "允许访问视频所在目录吗？", options: [{ optionId: "allow", label: "仅允许这次", kind: "allow_once" as const },
      { optionId: "reject", label: "拒绝", kind: "reject_once" as const }] };
  const results = [
    { ok: true, reply: "视频已生成", conversationId: "123", artifacts: [{ kind: "video", filename: "video.mp4", path: videoPath, workspace }] },
    { ok: true, reply: interaction.prompt, conversationId: "123", waitingForInput: true, interactionId: interaction.interactionId, interaction },
  ];
  const realpath = fsPromises.realpath;
  t.mock.method(fsPromises, "realpath", async (path: PathLike) => {
    if (String(path) === videoPath) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return realpath(path);
  });
  const client = new DoubaoCdpClient({ timeoutMs: 5000 });
  t.mock.method(client, "connect", async () => undefined);
  t.mock.method(client, "connected", () => true);
  const submissions: string[] = [];
  t.mock.method(client as unknown as { evaluate(expression: string): Promise<unknown> }, "evaluate", async (expression: string) => {
    if (expression.includes("sandboxEnvironmentController")) { submissions.push(expression); return "started"; }
    if (expression === "window.__mab_doubao_result") return JSON.stringify(results[submissions.length - 1]);
    assert.fail("意外的 CDP 求值");
  });
  const result = await client.complete("生成视频", undefined, undefined, undefined, undefined, undefined, { mode: "task-bound" });
  assert.deepEqual(result.interaction, interaction, "目录授权选择必须经 AUN 返回原请求");
  assert.equal(client.pendingInteractionSessionId(), "123");
  assert.equal(submissions.length, 2, "只申请权限，不能替用户批准或重复生成视频");
  assert.ok(submissions[1].includes("task-bound"));
  assert.ok(submissions[1].includes("不要重新生成"));
});

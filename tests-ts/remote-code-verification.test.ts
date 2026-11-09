import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const load = () => (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/verify-remote-code.mjs")).href);
const marker = "REMOTE_CODE_TEST";
const evidence = { marker, cwd: "/tmp/mab-remote-code-123", file: "/tmp/mab-remote-code-123/sum_demo.py", stdout: "42" };
const receipt = (data: unknown = evidence) => ({ status: "completed", response: { ok: true, execution_state: "completed" }, result: { text: JSON.stringify(data) } });

test("远程代码验收只接受最终结构化成功，待确认和普通正文不能替代结果", async () => {
  const { verifyCodeResult } = await load();
  for (const result of [
    { status: "pending", response: { execution_state: "pending_confirmation" }, result: { text: JSON.stringify(evidence) } },
    { ...receipt(), response: { ok: false, execution_state: "completed" } },
    { status: "completed", result: { text: "我已完成，输出是 42" } },
  ]) assert.throws(() => verifyCodeResult(result, marker), /最终|结构化|成功/);
});

test("远程代码验收检查随机标记、实际目录、文件位置和运行输出", async () => {
  const { verifyCodeResult } = await load();
  for (const override of [
    { marker: "OTHER" }, { cwd: "relative" }, { file: "/tmp/elsewhere/sum_demo.py" }, { stdout: "41" },
  ]) assert.throws(() => verifyCodeResult(receipt({ ...evidence, ...override }), marker), /标记|目录|文件|输出/);
  assert.deepEqual(verifyCodeResult(receipt(), marker), evidence);
  assert.deepEqual(verifyCodeResult({ ...receipt(), result: { text: "执行结果：\n```json\n" + JSON.stringify(evidence) + "\n```" } }, marker), evidence);
  assert.deepEqual(verifyCodeResult({ ...receipt(), result: { text: "json\n" + JSON.stringify(evidence) } }, marker), evidence);
});

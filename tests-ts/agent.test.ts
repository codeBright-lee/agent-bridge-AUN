import assert from "node:assert/strict";
import test from "node:test";
import { abortable } from "../src-ts/agent";

test("取消只结束调用方等待，不会停止仍在运行的桌面操作", async () => {
  const controller = new AbortController();
  let finish!: () => void;
  let operationFinished = false;
  const operation = new Promise<string>(resolve => { finish = () => { operationFinished = true; resolve("迟到结果"); }; });
  const waiting = abortable(operation, controller.signal);
  controller.abort(new Error("请求已取消"));
  await assert.rejects(waiting, /请求已取消/);
  assert.equal(operationFinished, false);
  finish();
  assert.equal(await operation, "迟到结果");
  assert.equal(operationFinished, true);
});

test("预取消仍观察已经启动的操作拒绝", async () => {
  const controller = new AbortController();
  controller.abort(new Error("预取消"));
  await assert.rejects(abortable(Promise.reject(new Error("底层迟到失败")), controller.signal), /预取消/);
  await new Promise(resolve => setImmediate(resolve));
});

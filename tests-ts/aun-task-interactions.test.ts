import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunTaskInteractions } from "../src-ts/plugins/aun/task-interactions";

const scope = { selfAid: "wb.agentid.cn", peerAid: "manager.agentid.cn", threadId: "thread-one", requestId: "task-one", association: "binding-one" };
const snapshot = { interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", prompt: "确认？", options: [{ optionId: "native-option", label: "确认", kind: "allow_once" as const }] };
const response = { requestId: scope.requestId, interactionId: snapshot.interactionId, revision: snapshot.revision, sessionId: snapshot.sessionId, optionId: "native-option", responseId: "response-one" };

test("AUN 待确认队列只接收原请求快照一次，重启后的已消费响应不执行", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-interactions-"));
  try {
    const service = new AunTaskInteractions(root);
    const pending = service.wait(scope, snapshot, new AbortController().signal);
    await assert.rejects(service.respond({ ...scope, peerAid: "other.agentid.cn" }, response), /待确认|不一致/);
    await assert.rejects(service.respond(scope, { ...response, requestId: "other-task" }), /待确认|不一致/);
    await assert.rejects(service.respond(scope, { ...response, revision: "old" }), /快照|不一致/);
    assert.equal(await service.respond(scope, response), "accepted");
    assert.deepEqual(await pending.result, response);
    assert.equal(await service.respond(scope, response), "consumed");
    await assert.rejects(service.respond(scope, { ...response, responseId: "other-response" }), /消费|处理/);
    const restarted = new AunTaskInteractions(root);
    assert.equal(await restarted.respond(scope, response), "consumed");
    await assert.rejects(restarted.respond(scope, { ...response, interactionId: "unknown" }), /待确认|未知/);
    pending.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 原任务取消或插件停止后旧确认不能释放新任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-interactions-"));
  try {
    const service = new AunTaskInteractions(root), controller = new AbortController();
    const first = service.wait(scope, snapshot, controller.signal);
    controller.abort(new Error("任务已取消"));
    await assert.rejects(first.result, /取消/);
    await assert.rejects(service.respond(scope, response), /未知|待确认/);
    const next = service.wait(scope, { ...snapshot, interactionId: "interaction-two" }, new AbortController().signal);
    service.closeAll();
    await assert.rejects(next.result, /停止/);
    await assert.rejects(service.respond(scope, { ...response, interactionId: "interaction-two" }), /未知|待确认/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 允许待确认表单把用户输入绑定到原任务选项", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-interactions-input-"));
  try {
    const inputSnapshot = { interactionId: "interaction-input", revision: "revision-input", sessionId: "native-one", prompt: "如何处理红色批注？", options: [
      { optionId: "keep-red", label: "按原样处理" },
      { optionId: "custom", label: "让用户可以输入", input: true },
    ] } as any;
    const service = new AunTaskInteractions(root);
    const pending = service.wait(scope, inputSnapshot, new AbortController().signal);
    const response = { requestId: scope.requestId, interactionId: inputSnapshot.interactionId, revision: inputSnapshot.revision,
      sessionId: inputSnapshot.sessionId, optionId: "custom", responseId: "response-input", text: "保留红字并按原段落打印" } as any;
    await assert.rejects(service.respond(scope, { ...response, input: "另一段内容" }), /字段/);
    assert.equal(await service.respond(scope, response), "accepted");
    const { text, ...responseFields } = response;
    assert.deepEqual(await pending.result, { ...responseFields, input: text });
    assert.equal(await new AunTaskInteractions(root).respond(scope, response), "consumed");
  } finally { await rm(root, { recursive: true, force: true }); }
});

import { assertIndependentAunStore } from "../dist/src-ts/plugins/aun/identity-paths.js";
// 真实 Peer → AUN Ability → DSH；只在目标新建临时目录中验证写代码与运行。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function verifyCodeResult(receipt, marker) {
  assert.ok(receipt?.status === "completed" && receipt.response?.ok === true && receipt.response.execution_state === "completed", "尚未收到最终结构化成功结果");
  const text = receipt.result?.text;
  assert.equal(typeof text, "string", "最终结果缺少文字证据");
  const json = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/)?.[1] ?? text.trim().replace(/^json\s*\n/, "");
  let evidence;
  try { evidence = JSON.parse(json); } catch { throw new Error("最终结果不是结构化 JSON 证据"); }
  assert.equal(evidence?.marker, marker, "结果随机标记不匹配");
  assert.ok(typeof evidence.cwd === "string" && posix.isAbsolute(evidence.cwd) && posix.normalize(evidence.cwd) === evidence.cwd, "工作目录必须是实际绝对路径");
  assert.equal(posix.basename(evidence.cwd).startsWith("mab-remote-code-"), true, "工作目录不是本次新建临时目录");
  assert.equal(evidence.file, posix.join(evidence.cwd, "sum_demo.py"), "代码文件必须位于该工作目录");
  assert.equal(evidence.stdout?.trim(), "42", "代码运行输出不符");
  return evidence;
}

async function main() {
  const target = process.argv[2] ?? "dsh-linux.agentid.cn";
  if (target === "--help") {
    console.log("用法：AUN_TEST_AID=已有Peer AUN_TEST_PATH=密钥库路径 AUN_TEST_SEED=密钥库口令 node scripts/verify-remote-code.mjs [dsh-linux.agentid.cn]\n先 npm run build；目标需发布 agent/task/run，并由 Owner 按通知批准本次调用。请求和回包保存在输出的本机临时目录；脚本不会自动批准或重发。代码结果为对端报告证据，验收还需核对实际工具执行。");
    return;
  }
  const { AUN_TEST_AID: selfAid, AUN_TEST_PATH: aunPath, AUN_TEST_SEED: seed } = process.env;
  assert.match(target, /^[A-Za-z0-9][A-Za-z0-9._-]+\.[A-Za-z0-9.-]+$/, "目标 AID 无效");
  assert.ok(selfAid && aunPath && seed, "请设置 AUN_TEST_AID、AUN_TEST_PATH 和 AUN_TEST_SEED，使用已有测试身份");
  assert.notEqual(selfAid, target, "测试必须使用独立 Peer AID");
  const require = createRequire(import.meta.url);
  const { RemoteAbilityClient } = require("../dist/src-ts/plugins/personal-assistant/remote-ability.js");
  const { AunPeerMessagingStore } = require("../dist/src-ts/plugins/aun/peer-messaging.js");
  const { AIDStore, AUNClient } = await import("@agentunion/fastaun");
  const directory = await mkdtemp(join(tmpdir(), "mab-ability-evidence-"));
  const marker = "REMOTE_CODE_" + randomUUID();
  const task = `执行一次已授权的小型代码测试，只操作本次新建临时目录，不修改现有项目。\n1. 在当前可写工作区下，使用真实工具新建名字以 mab-remote-code- 开头的临时目录；系统 /tmp 在各次沙箱工具调用之间可能不保留，不要将新目录放在系统 /tmp。\n2. 使用正式工作目录切换工具将当前会话的工作目录切到该目录，查询实际 cwd；仅在单条 shell 中执行 cd 不能代替会话工作目录切换。\n3. 在新工作目录编写 sum_demo.py，用 Python 计算 17 + 25，并用真实执行工具运行。\n4. 重新读取代码文件和实际 cwd，确认输出为 42。\n5. 最终只返回一个 JSON 对象：{"marker":"${marker}","cwd":"实际工作目录绝对路径","file":"sum_demo.py 的实际绝对路径","stdout":"真实运行输出"}。\n不能只展示代码或模拟执行；如果不能切换会话目录或执行，请如实报告失败。保留临时目录用于核查。`;
  const report = { sourceAid: selfAid, targetAid: target, directory, marker, task, startedAt: new Date().toISOString(), mocked: false, passed: false };
  const save = () => writeFile(join(directory, "result.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  assertIndependentAunStore(aunPath);
  process.env.AUN_LOG_INI_DISABLE = "1";
  const store = new AIDStore({ aunPath, encryptionSeed: seed, verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: "remote-code-" + randomUUID() });
  let client;
  let incoming = Promise.resolve();
  let accepting = true;
  let receiveError;
  console.log(JSON.stringify({ event: "开始远程代码测试", sourceAid: selfAid, targetAid: target, resultPath: join(directory, "result.json") }));
  try {
    const loaded = store.load(selfAid);
    assert.ok(loaded.ok && loaded.data?.aid.isPrivateKeyValid(), "测试身份不存在或私钥不可用");
    const messages = await AunPeerMessagingStore.open(join(directory, "requests.json"));
    client = new AUNClient(loaded.data.aid);
    client.on("message.received", value => {
      if (accepting) incoming = incoming.then(() => messages.accept(selfAid, value)).catch(error => { receiveError = error; });
    });
    await client.connect({ background_sync: false, auto_reconnect: false });
    const remote = new RemoteAbilityClient({ selfAid, timeoutMs: 5000,
      readAunFile: async (aid, path, options) => {
        const bytes = await client.storage.readBytes(path, { owner: aid, noCache: true });
        assert.ok(bytes.byteLength <= options.maxBytes, "能力资料超出读取预算");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      },
      peerMessaging: {
        send: request => messages.send(request, params => client.call("message.send", params)),
        query: request => messages.query(request),
      },
    });
    report.capabilities = await remote.discover(target);
    await save();
    assert.ok(report.capabilities.some(entry => entry.path === "agent/task/run"), "目标尚未发布 agent/task/run；请完成 Owner 验证并选择发布，不会改发普通聊天");
    let receipt = await remote.call(target, "agent/task/run", { task });
    report.requestId = receipt.requestId;
    report.receipt = receipt;
    await save();
    assert.ok(receipt.requestId && receipt.phase !== "discover", "在线设备发现未完成，未派发业务调用；请先检查设备状态");
    const original = await messages.query({ selfAid, peerAid: target, requestId: receipt.requestId });
    report.operationId = original.payload.operation_id;
    report.deviceId = original.targetDeviceId;
    console.log(JSON.stringify({ event: "调用已提交，等待真实批准及最终回包", requestId: report.requestId, operationId: report.operationId, deviceId: report.deviceId, status: receipt.status }));
    const deadline = Date.now() + 600_000;
    while (["pending", "unknown"].includes(receipt.status) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (receiveError) throw receiveError;
      const record = await messages.query({ selfAid, peerAid: target, requestId: receipt.requestId });
      if (["completed", "failed"].includes(record.status)) receipt = await remote.getRequest(target, receipt.requestId);
    }
    report.receipt = receipt;
    report.evidence = verifyCodeResult(receipt, marker);
    report.passed = true;
    report.evidenceSource = "对端结构化报告，须另核查真实工具执行和文件";
    console.log(JSON.stringify({ event: "收到并校验代码测试结果", ...report.evidence, resultPath: join(directory, "result.json") }));
  } catch (error) {
    report.error = error.message;
    console.error(JSON.stringify({ event: "远程代码测试未通过", error: report.error, requestId: report.requestId, resultPath: join(directory, "result.json") }));
    process.exitCode = 1;
  } finally {
    accepting = false;
    try { await client?.close(); await incoming; }
    finally { store.close(); report.finishedAt = new Date().toISOString(); await save(); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });

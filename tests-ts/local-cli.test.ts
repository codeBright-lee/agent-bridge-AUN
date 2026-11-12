import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import CodexCliPlugin from "../src-ts/plugins/codex-cli";
import ClaudeCliPlugin from "../src-ts/plugins/claude-cli";
import { PersonalAssistantPlugin } from "../src-ts/plugins/personal-assistant";
import { resolveWindowsCliShim } from "../src-ts/plugins/local-cli/agent";
import { validateManifest } from "../src-ts/plugin-manifest";
import type { Plugin, PluginContext } from "../src-ts/plugin";

const fixture = String.raw`
const fs = require('node:fs'); const {randomUUID}=require('node:crypto');
const args=process.argv.slice(2);
if(args.includes('--version')) { console.log('1.0.0'); process.exit(0); }
if(args.includes('--help')) { console.log('exec resume --json --print --output-format --resume --json-schema --tools --strict-mcp-config --mcp-config --no-session-persistence --settings --setting-sources --system-prompt --output-schema --ephemeral --sandbox --disable --config --ignore-rules'); process.exit(0); }
let input=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',x=>input+=x);
process.stdin.on('end',()=>{
 fs.appendFileSync('calls.jsonl',JSON.stringify({args,input})+'\n');
 if(input==='hang') {setInterval(()=>{},1000); return;}
 if(input==='login') {console.error('not logged in: TOKEN=secret-value'); process.exit(7);}
 if(input==='permission') {console.error('permission denied EACCES'); process.exit(9);}
 if(input==='structured-error') { if(args[0]==='exec') console.log(JSON.stringify({type:'turn.failed',error:{message:'E_AUTH_42 登录失败'}})); else console.log(JSON.stringify({type:'result',is_error:true,errors:['E_AUTH_42 登录失败']})); return; }
 if(input==='malformed') {console.log('{}'); return;}
 if(input==='structured-retries' || input==='structured-retries-exit') { console.log(JSON.stringify({type:'result',subtype:'error_max_structured_output_retries',session_id:randomUUID(),is_error:true,errors:['私密模型正文 token=private-model-secret C:/private/prompt']})); if(input==='structured-retries-exit')process.exitCode=1; return; }
 if(input==='structured-incomplete') { console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'私密模型正文'}]}})); return; }
 if(input==='structured-invalid-json') { console.log('私密模型正文 token=private-model-secret'); return; }
 let decision={text:'模型回复'};
 try { const prompt=JSON.parse(input); if(prompt.messages) decision=prompt.messages.at(-1).role==='tool' ? {role:'assistant',content:'已查询千问办公',tool_calls:[]} : {role:'assistant',content:null,tool_calls:[{id:'list-1',type:'function',function:{name:'agents_list',arguments:'{}'}}]}; } catch {}
 let streamTest=false; try { streamTest=JSON.parse(input).test==='slow-structured'; } catch {}
 if(streamTest && args.includes('--output-format') && args.includes('stream-json')) {
  const id=randomUUID(); let count=0;
  console.log(JSON.stringify({type:'stream_event',event:{type:'message_start',message:{id}}}));
  const timer=setInterval(()=> { count++; console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'进度'}}})); if(count===3) { clearInterval(timer); console.log(JSON.stringify({type:'result',session_id:id,is_error:false,result:'',structured_output:{text:'流式模型回复'}})); } }, 50);
  return;
 }
 if(args.includes('--json-schema')) {console.log(JSON.stringify({type:'result',session_id:randomUUID(),is_error:false,result:'',...(input==='missing-structured'?{}:{structured_output:decision})}));return;}
 if(args.includes('--output-schema')) { const id=randomUUID(); console.log(JSON.stringify({type:'thread.started',thread_id:id})); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(decision)}})); console.log(JSON.stringify({type:'turn.completed'})); return; }
 const codex=args[0]==='exec'; const resume=codex?args.indexOf('resume'):args.indexOf('--resume');
 let id=resume>=0?args[resume+1]:randomUUID();
 if(input==='wrong-session') id=randomUUID();
 const file=id+'.json'; let memory=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):'';
 if(input.startsWith('remember ')) memory=input.slice(9);
 fs.writeFileSync(file,JSON.stringify(memory)); const text=input==='recall'?memory:input;
 if(codex) {console.log(JSON.stringify({type:'thread.started',thread_id:id})); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}})); console.log(JSON.stringify({type:'turn.completed'}));}
 else console.log(JSON.stringify({type:'result',session_id:id,result:text,is_error:false}));
});
`;
async function setup(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "mab-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executablePath = join(root, "模拟 CLI.cjs"); await writeFile(executablePath, fixture);
  const context = { config: { executablePath, cwd: root, timeoutMs: 2000 }, dataDir: join(root, "state"), logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext;
  return { root, context };
}
test("Claude 冷启动超过十秒仍可就绪，短任务仍按请求超时", async t => {
  const { context } = await setup(t);
  await writeFile(context.config.executablePath as string, fixture.replace(
    "if(args.includes('--version')) { console.log('1.0.0'); process.exit(0); }",
    "if(args.includes('--version')) { setTimeout(() => { console.log('1.0.0'); process.exit(0); }, 11_000); return; }",
  ));
  const plugin = new ClaudeCliPlugin();
  try {
    await plugin.activate(context);
    assert.equal((await plugin.health()).status, "ready");
    await assert.rejects(plugin.handle({ task: "hang", timeoutMs: 100 }), /超时/);
  } finally { await plugin.deactivate("stop"); }
});

test("Claude 启动失败明确指出功能检查阶段", async t => {
  const { context } = await setup(t);
  await writeFile(context.config.executablePath as string, fixture.replace(
    "if(args.includes('--help'))",
    "if(args.includes('--help')) { console.error('功能检查进程失败'); process.exit(7); }\nif(args.includes('--help'))",
  ));
  const plugin = new ClaudeCliPlugin();
  await assert.rejects(plugin.activate(context), /启动失败（功能检查）.*CLI 退出码 7/);
  assert.equal((await plugin.health()).status, "failed");
});

for (const [name, Constructor] of [["Codex", CodexCliPlugin], ["Claude", ClaudeCliPlugin]] as const) {
  test(`个人助理通过 ${name} 真实插件入口完成模型决策和工具回合`, async t => {
    const { root, context } = await setup(t);
    const cli = new Constructor();
    const assistant = new PersonalAssistantPlugin();
    await cli.activate(context);
    let queried = 0;
    try {
      await assistant.activate({ ...context, config: { modelProvider: "plugin", modelPlugin: cli.manifest.id, allowedPeers: [], allowedAgents: [] }, callModelProvider: async (id, request) => {
        assert.equal(id, cli.manifest.id);
        return cli.modelProvider!.complete(request);
      } });
      const result = await assistant.handle({ task: "请列出 Agent", sessionId: "private-thread", management: { listAgents: async () => { queried++; return [{ id: "qwenwork", displayName: "千问办公" }]; } } } as never);
      assert.equal(result.text, "已查询千问办公");
      assert.equal(queried, 1);
      const calls = (await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      assert.equal(calls.length, 2);
      assert.match(JSON.parse(calls[1].input).messages.at(-1).content, /千问办公/);
      await assert.rejects(readFile(join(context.dataDir, "cli-sessions.json")), /ENOENT/);
    } finally { await assistant.deactivate("stop"); await cli.deactivate("stop"); }
  });
  test(`${name} 隔离双会话、精确恢复、重载和新建，不覆盖模型及权限`, async t => {
    const { root, context } = await setup(t); let plugin = new Constructor();
    await plugin.activate(context);
    assert.equal((await plugin.health()).status, "ready");
    assert.equal((await plugin.handle({ task: "remember 甲", sessionId: "peer-a", newSession: true })).sessionId, "peer-a");
    await plugin.handle({ task: "remember 乙", sessionId: "peer-b", newSession: true });
    await plugin.deactivate("reload"); plugin = new Constructor(); await plugin.activate(context);
    assert.equal((await plugin.handle({ task: "recall", sessionId: "peer-a" })).text, "甲");
    assert.equal((await plugin.handle({ task: "recall", sessionId: "peer-b" })).text, "乙");
    const next = await plugin.controlSession({ operation: "new", sessionId: "peer-a" });
    assert.notEqual(next.sessionId, "peer-a");
    await plugin.handle({ task: "remember 新", sessionId: next.sessionId, newSession: true });
    assert.equal((await plugin.handle({ task: "recall", sessionId: "peer-b" })).text, "乙");
    const prompt = '你好 "$HOME" `whoami`\n第二行';
    assert.equal((await plugin.handle({ task: prompt, sessionId: "peer-b" })).text, prompt);
    const calls = (await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n").map(x => JSON.parse(x));
    assert.equal(calls.at(-1).input, prompt);
    for (const call of calls) assert.ok(!call.args.some((x: string) => /model|bypass|dangerously|--last|--continue/.test(x)));
    assert.ok(calls[2].args.includes("resume") || calls[2].args.includes("--resume"));
    await plugin.deactivate("stop");
  });
  test(`${name} 同会话串行、附件拒绝、原生错误码及存储校验`, async t => {
    const { root, context } = await setup(t); let plugin = new Constructor(); await plugin.activate(context);
    const [first, second] = await Promise.all([
      plugin.handle({ task: "remember 串行", sessionId: "same" }),
      plugin.handle({ task: "recall", sessionId: "same" }),
    ]);
    assert.equal(first.sessionId, second.sessionId); assert.equal(second.text, "串行");
    await assert.rejects(plugin.handle({ task: "附件", attachments: [{ kind: "file", data: new Uint8Array([1]), filename: "a.txt", contentType: "text/plain" }] }), /不支持附件/);
    await assert.rejects(plugin.handle({ task: "structured-error", sessionId: "same" }), /E_AUTH_42/);
    assert.equal((await plugin.handle({ task: "recall", sessionId: "same" })).text, "串行");
    await plugin.deactivate("reload");
    await writeFile(join(context.dataDir, "cli-sessions.json"), JSON.stringify({ version: 1, sessions: [["same", "invalid-native-id"]] }));
    plugin = new Constructor(); await assert.rejects(plugin.activate(context), /会话映射文件无效/);
    assert.equal((await plugin.health()).status, "failed");
    const calls = (await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n");
    assert.equal(calls.length, 4, "启动探测及附件失败不能调用模型");
  });
  test(`${name} 失败信息、诊断脱敏、超时和停止`, async t => {
    const { context } = await setup(t); const plugin = new Constructor(); await plugin.activate(context);
    await assert.rejects(plugin.handle({ task: "login" }), error => /7.*登录|登录.*7/.test(String(error)) && !String(error).includes("secret-value"));
    await assert.rejects(plugin.handle({ task: "permission" }), /EACCES/);
    await assert.rejects(plugin.handle({ task: "malformed" }), /会话|输出/);
    await plugin.handle({ task: "remember 保留", sessionId: "a" });
    await assert.rejects(plugin.handle({ task: "wrong-session", sessionId: "a" }), /会话.*不一致/);
    assert.equal((await plugin.handle({ task: "recall", sessionId: "a" })).text, "保留");
    await assert.rejects(plugin.handle({ task: "hang", timeoutMs: 100 }), /超时/);
    const running = assert.rejects(plugin.handle({ task: "hang" }), /停止/);
    await new Promise(resolve => setTimeout(resolve, 100)); await plugin.deactivate("stop"); await running;
    await assert.rejects(plugin.handle({ task: "recall" }), /未启动|停止/);
  });
}
test("Claude 无工具模型请求使用默认模型及结构化输出，不保存聊天映射", async t => {
  const { root, context } = await setup(t);
  const plugin = new ClaudeCliPlugin();
  await plugin.activate(context);
  try {
    const modelResponseSchema = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
    const response = await plugin.handle({ task: "模型请求", modelResponseSchema } as never);
    assert.deepEqual(JSON.parse(response.text), { text: "模型回复" });
    assert.equal(response.sessionId, undefined);
    const call = JSON.parse((await readFile(join(root, "calls.jsonl"), "utf8")).trim());
    assert.equal(call.args[call.args.indexOf("--tools") + 1], "");
    assert.ok(call.args.includes("--strict-mcp-config"));
    assert.deepEqual(JSON.parse(call.args[call.args.indexOf("--mcp-config") + 1]), { mcpServers: {} });
    assert.deepEqual(JSON.parse(call.args[call.args.indexOf("--settings") + 1]), { disableAllHooks: true });
    assert.ok(call.args.includes("--no-session-persistence"));
    assert.ok(call.args.includes("--system-prompt"), "模型推理入口必须替换 CLI 编码助手的原生系统提示");
    assert.match(call.args[call.args.indexOf("--system-prompt") + 1], /宿主工具.*数据声明/);
    assert.match(call.args[call.args.indexOf("--system-prompt") + 1], /tool_calls/);
    assert.ok(!call.args.includes("--model"));
    assert.deepEqual(JSON.parse(call.args[call.args.indexOf("--json-schema") + 1]), modelResponseSchema);
    await assert.rejects(readFile(join(context.dataDir, "cli-sessions.json")), /ENOENT/);
    await assert.rejects(plugin.handle({ task: "missing-structured", modelResponseSchema } as never), /结构化/);
    const controller = new AbortController();
    const pending = assert.rejects(plugin.handle({ task: "hang", modelResponseSchema, signal: controller.signal } as never), /取消/);
    setTimeout(() => controller.abort(), 100);
    await pending;
    await plugin.handle({ task: "普通聊天" });
    const ordinary = JSON.parse((await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n").at(-1)!);
    assert.ok(!ordinary.args.includes("--system-prompt"), "普通聊天沿用 CLI 自己的系统提示");
  } finally { await plugin.deactivate("stop"); }
});

test("Claude 模型输出失败保留具体阶段及错误码，不回显模型正文", async t => {
  const { context } = await setup(t);
  const logs: unknown[] = [];
  context.logger.error = (_message, fields) => { logs.push(fields); };
  const plugin = new ClaudeCliPlugin();
  await plugin.activate(context);
  const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
  try {
    for (const [task, code, reason] of [
      ["missing-structured", "CLI_MODEL_STRUCTURE_MISSING", /缺少结构化结果/],
      ["structured-retries", "CLI_MODEL_SCHEMA_RETRIES", /结构化结果校验重试已耗尽/],
      ["structured-retries-exit", "CLI_MODEL_SCHEMA_RETRIES", /结构化结果校验重试已耗尽/],
      ["structured-incomplete", "CLI_MODEL_RESULT_MISSING", /缺少最终 result 事件/],
      ["structured-invalid-json", "CLI_MODEL_STREAM_INVALID", /含无效 JSON 事件/],
    ] as const) {
      await assert.rejects(plugin.handle({ task, modelResponseSchema: schema } as never), error => {
        assert.equal((error as { code?: string }).code, code);
        assert.equal((error as { stage?: string }).stage, "读取 CLI 模型结果");
        assert.match(String(error), reason);
        assert.doesNotMatch(String(error), /私密模型正文|private-model-secret|private\/prompt/);
        return true;
      });
    }
    assert.equal(logs.length, 5);
    assert.doesNotMatch(JSON.stringify(logs), /私密模型正文|private-model-secret|private\/prompt/);
    assert.match(JSON.stringify(logs), /CLI_MODEL_SCHEMA_RETRIES/);
  } finally { await plugin.deactivate("stop"); }
});

test("Claude 独立模型来源解析 prompt Schema，不保存管理会话", async t => {
  const { root, context } = await setup(t);
  const plugin = new ClaudeCliPlugin();
  assert.equal((plugin as Plugin).modelProvider, undefined);
  await plugin.activate(context);
  try {
    const responseSchema = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
    const provider = plugin.modelProvider;
    assert.ok(provider);
    plugin.handle = async () => { throw new Error("模型来源不能委托普通 handle"); };
    const response = await provider.complete({
      prompt: JSON.stringify({ instructions: "只返回结构化结果", responseSchema }),
      sessionId: "pa-model",
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.deepEqual(JSON.parse(response.text), { text: "模型回复" });
    await assert.rejects(readFile(join(context.dataDir, "cli-sessions.json")), /ENOENT/);
    await assert.rejects(provider.complete({ prompt: JSON.stringify({ instructions: "缺少 Schema" }), sessionId: "pa-model", timeoutMs: 2_000, signal: new AbortController().signal }), /Schema/);
    const call = JSON.parse((await readFile(join(root, "calls.jsonl"), "utf8")).trim());
    assert.equal(call.args[call.args.indexOf("--tools") + 1], "");
    assert.ok(call.args.includes("--strict-mcp-config"));
    assert.deepEqual(JSON.parse(call.args[call.args.indexOf("--mcp-config") + 1]), { mcpServers: {} });
    assert.deepEqual(JSON.parse(call.args[call.args.indexOf("--settings") + 1]), { disableAllHooks: true });
    assert.deepEqual(JSON.parse(call.args[call.args.indexOf("--json-schema") + 1]), responseSchema);
    assert.ok(call.args.includes("--no-session-persistence"));
    assert.ok(!call.args.includes("--model"));
  } finally { await plugin.deactivate("stop"); }
  assert.equal(plugin.modelProvider, undefined);
});

test("Claude 结构化模型请求按流式进度刷新空闲超时并只取最终结果", async t => {
  const { context } = await setup(t);
  const plugin = new ClaudeCliPlugin();
  await plugin.activate(context);
  try {
    const provider = plugin.modelProvider;
    assert.ok(provider);
    const response = await provider.complete({
      prompt: JSON.stringify({ test: "slow-structured", responseSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }),
      sessionId: "pa-stream-model",
      timeoutMs: 100,
      signal: new AbortController().signal,
    });
    assert.deepEqual(JSON.parse(response.text), { text: "流式模型回复" });
  } finally { await plugin.deactivate("stop"); }
});

test("Codex CLI 提供隔离模型来源，且普通对话仍可用", async t => {
  const { root, context } = await setup(t);
  const plugin = new CodexCliPlugin();
  assert.ok(plugin.manifest.capabilities.includes("model-provider"));
  assert.equal((plugin as Plugin).modelProvider, undefined);
  await plugin.activate(context);
  try {
    assert.equal(plugin.modelInput, true);
    const responseSchema = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
    const provider = plugin.modelProvider;
    assert.ok(provider);
    const response = await provider.complete({
      prompt: JSON.stringify({ instructions: "只返回结构化结果", responseSchema }),
      sessionId: "pa-codex-model",
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    assert.deepEqual(JSON.parse(response.text), { text: "模型回复" });
    const call = JSON.parse((await readFile(join(root, "calls.jsonl"), "utf8")).trim());
    assert.equal(call.args[0], "exec");
    assert.ok(call.args.includes("--ephemeral"));
    assert.deepEqual(call.args.slice(call.args.indexOf("--sandbox"), call.args.indexOf("--sandbox") + 2), ["--sandbox", "read-only"]);
    for (const feature of ["shell_tool", "apps", "plugins", "hooks"]) {
      const index = call.args.indexOf(feature);
      assert.ok(index > 0);
      assert.equal(call.args[index - 1], "--disable");
    }
    assert.ok(call.args.includes("--ignore-rules"));
    assert.ok(call.args.includes("mcp_servers={}"));
    assert.ok(call.args.includes("--output-schema"));
    assert.ok(!call.args.includes("resume"));
    assert.ok(!call.args.includes("--model"));
    await assert.rejects(readFile(join(context.dataDir, "cli-sessions.json")), /ENOENT/);
    assert.equal((await plugin.handle({ task: "普通 Codex 请求" })).text, "普通 Codex 请求");
    const calls = (await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.ok(calls.some(entry => entry.args[0] === "exec" && entry.args.includes("--json")));
  } finally { await plugin.deactivate("stop"); }
});

test("Claude 与 Codex CLI 将已配置模型传给普通及个人助理模型调用", async t => {
  for (const [Constructor, cliModel] of [[ClaudeCliPlugin, "claude"], [CodexCliPlugin, "codex"]] as const) {
    const { root, context } = await setup(t);
    const plugin = new Constructor();
    await plugin.activate({ ...context, config: { ...context.config, model: "deepseek-v4.1-flash" } });
    try {
      await plugin.handle({ task: "普通任务", sessionId: "normal" });
      await plugin.modelProvider!.complete({ prompt: JSON.stringify({ responseSchema: { type: "object" } }), sessionId: "model", timeoutMs: 2_000, signal: new AbortController().signal });
      const calls = (await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      for (const call of calls) {
        const modelIndex = call.args.indexOf("--model");
        assert.ok(modelIndex >= 0, `${cliModel} 应传递 --model`);
        assert.equal(call.args[modelIndex + 1], "deepseek-v4.1-flash");
      }
    } finally { await plugin.deactivate("stop"); }
  }
});

test("CLI 模型失败保留退出码但不记录外部错误夹带的提示正文", async t => {
  const { context } = await setup(t);
  const records: unknown[] = [];
  const plugin = new CodexCliPlugin();
  await plugin.activate({ ...context, logger: { info() {}, warn() {}, error: (_message, fields) => records.push(fields) } });
  (plugin as any).run = async () => { throw new Error("codex CLI 退出码 5：请检查 CLI 配置及网络；外部回显的私密用户提示"); };
  try {
    await assert.rejects(plugin.modelProvider!.complete({ prompt: JSON.stringify({ responseSchema: { type: "object" } }), sessionId: "model", timeoutMs: 1000, signal: new AbortController().signal }), error => /退出码 5/.test(String(error)) && !/私密用户提示/.test(String(error)));
    assert.doesNotMatch(JSON.stringify(records), /私密用户提示/);
  } finally { await plugin.deactivate("stop"); }
});

test("配置无效和 CLI 未安装时不冒充就绪", async t => {
  const { context } = await setup(t); const plugin = new CodexCliPlugin();
  await assert.rejects(plugin.activate({ ...context, config: {} }), /工作目录/);
  await assert.rejects(plugin.activate({ ...context, config: { cwd: context.config.cwd, executablePath: "/不存在的程序" } }), /未找到|ENOENT/);
  assert.equal((await plugin.health()).status, "failed");
});
test("Windows npm 包装解析到 Node 入口，保留空格中文路径", async t => {
  const { root } = await setup(t); const file = join(root, "node_modules", "@openai", "codex", "bin", "codex.js");
  await mkdir(join(root, "node_modules", "@openai", "codex", "bin"), { recursive: true }); await writeFile(file, "");
  await writeFile(join(root, "node_modules", "@openai", "codex", "package.json"), JSON.stringify({ bin: { codex: "bin/codex.js" } }));
  const result = await resolveWindowsCliShim(join(root, "codex.cmd"), "codex");
  assert.deepEqual(result, { command: process.execPath, args: [file] });
});
test("运行方式保留并校验，旧清单不强制声明", () => {
  const manifest = { id: "old-agent", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] };
  assert.equal(validateManifest({ ...manifest, executionMode: "cli" }).executionMode, "cli");
  assert.equal(validateManifest(manifest).executionMode, undefined);
  assert.throws(() => validateManifest({ ...manifest, executionMode: "shell" }), /运行方式/);
});
test("Windows Claude 新版 npm 原生入口和包路径边界", async t => {
  const { root } = await setup(t); const packageRoot = join(root, "node_modules", "@anthropic-ai", "claude-code");
  await mkdir(join(packageRoot, "bin"), { recursive: true });
  const file = join(packageRoot, "bin", "claude.exe"); await writeFile(file, "");
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ bin: { claude: "bin/claude.exe" } }));
  assert.deepEqual(await resolveWindowsCliShim(join(root, "claude.cmd"), "claude"), { command: file, args: [] });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ bin: { claude: "../escape.exe" } }));
  await assert.rejects(resolveWindowsCliShim(join(root, "claude.cmd"), "claude"), /入口.*路径|路径.*入口/);
});
test("Windows 工程本地 node_modules/.bin 包装可定位同级 npm 包", async t => {
  const { root } = await setup(t); const modules = join(root, "node_modules");
  const packageRoot = join(modules, "@openai", "codex");
  await mkdir(join(packageRoot, "bin"), { recursive: true }); await mkdir(join(modules, ".bin"));
  const file = join(packageRoot, "bin", "codex.js"); await writeFile(file, "");
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ bin: { codex: "bin/codex.js" } }));
  assert.deepEqual(await resolveWindowsCliShim(join(modules, ".bin", "codex.cmd"), "codex"), { command: process.execPath, args: [file] });
});
test("结构化失败诊断不能泄露 URL 路径中的 webhook 凭据", async () => {
  const plugin = new ClaudeCliPlugin();
  assert.throws(() => (plugin as any).parse(JSON.stringify({ type: "result", is_error: true, errors: ["E_HTTP: https://hooks.slack.com/services/T000/B000/FAKE_SECRET_VALUE?token=private"] })), error =>
    String(error).includes("E_HTTP") && !String(error).includes("FAKE_SECRET_VALUE") && !String(error).includes("private"));
});
test("Codex 可恢复的错误事件以最终 turn.completed 判断成功", () => {
  const plugin = new CodexCliPlugin();
  const id = "10000000-0000-4000-8000-000000000001";
  const events = [
    { type: "thread.started", thread_id: id },
    { type: "error", message: "Reconnecting... 1/5" },
    { type: "item.completed", item: { type: "agent_message", text: "正确回复" } },
    { type: "turn.completed" },
  ];
  assert.deepEqual((plugin as any).parse(events.map(event => JSON.stringify(event)).join("\n")), { id, text: "正确回复" });
  assert.throws(() => (plugin as any).parse(events.slice(0, 2).map(event => JSON.stringify(event)).join("\n")), /Reconnecting/);
});

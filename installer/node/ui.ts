import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { aidPattern, Journal, open, Paths, pause, saveJson } from "./common";
import type { DesktopInput, DesktopSelection, IdentityInput, IdentitySelection, SetupStep, Wizard } from "./automatic";

const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bridge 安装与维护</title><style>
[hidden]{display:none}body{font:16px "Microsoft YaHei",sans-serif;background:#f4f6fa;color:#172338;margin:0}main{max-width:1000px;margin:30px auto;padding:30px;background:white;border-radius:12px}h1{font-size:25px}button,input,select{font:inherit;padding:10px;margin:8px 8px 8px 0}button{cursor:pointer}input:not([type="checkbox"]){min-width:360px}label{display:block;margin:8px 0}input[type="checkbox"]{width:auto;min-width:0}pre{background:#eef2f8;white-space:pre-wrap;overflow-wrap:anywhere;padding:18px;max-height:420px;overflow:auto}#question{border:1px solid #5576d9;padding:18px;border-radius:8px}#error{color:#a51f2c}small{color:#506078}a{color:#2549bd}</style><main>
<h1>Bridge 安装与维护</h1><h2 id="result" role="status" aria-live="polite">正在安装配置</h2><p id="status">正在连接本机安装器…</p><progress id="progress" style="width:100%" aria-label="已处理的配置步骤"></progress><p id="counts"></p><div id="steps"></div><small id="environment"></small><section id="question" hidden><p id="prompt"></p><input id="answer" aria-label="输入内容" autocomplete="off"><div id="identity-form" hidden><label>管理员 AID <input id="bridge-aid" autocomplete="off"></label><label><input id="self-owner" type="checkbox">以管理员自身作为 Owner</label><p>未填写其它 Owner 时，使用上面的管理员 AID 作为 Owner，无需另一个 AID 批准。</p><label id="owner-field">其它 Owner AID <input id="owner-aid" autocomplete="off"></label><p id="owner-hint">选择其它 Owner 后，需要在对应 Owner 端批准。</p></div><div id="desktop-form" hidden><label>绑定方式 <select id="desktop-mode"><option value="create">新建 AID</option><option value="bind">绑定已有 AID</option><option value="skip">暂不绑定</option></select></label><label id="create-field">新建 AID <input id="desktop-aid" autocomplete="off"></label><label id="bind-field" hidden>本工程可用的本地身份 <select id="existing-aid"></select></label></div><br><button id="submit">继续</button><button id="cancel">取消本步骤</button></section>
<pre id="error" hidden></pre><button id="retry" hidden>重试未完成项</button><div id="completed" hidden><p id="completion-text"></p><button id="finish" autofocus>完成</button><p>修改、修复或卸载请从 Windows 开始菜单打开“agent-bridge-aun 安装维护”。</p></div>
<p><button id="copy">复制错误详情</button><button id="download">下载诊断日志</button><button id="logs">打开日志目录</button><button id="stop">停止并保留进度</button></p><small id="logpath"></small><details open><summary>执行日志</summary><pre id="details"></pre></details></main><script>
const key=location.hash.slice(1);let current=null,snapshot={},stepSignature='';const byId=id=>document.getElementById(id);async function api(path,body){const response=await fetch(path,{method:body===undefined?'GET':'POST',headers:{'x-installer-token':key,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});if(!response.ok)throw Error(await response.text());return response.json()}
function show(s){snapshot=s;byId('result').textContent=s.error?'配置中断':s.completed?s.partial?'安装完成，部分关联或消息测试未完成':'安装与自动配置已完成':'正在安装配置';byId('completion-text').textContent=s.partial?'其它成功项已保留；关联或消息测试未通过的项目可重试，也可直接完成。':'自动配置已完成。';byId('status').textContent=s.status;byId('environment').textContent=s.environment;byId('details').textContent=s.log;byId('logpath').textContent='本次执行日志；完整历史日志：'+s.logPath;byId('error').hidden=!s.error;byId('error').textContent=s.error||'';byId('completed').hidden=!s.completed;byId('retry').hidden=!s.canRetry;byId('question').hidden=!s.question;byId('stop').disabled=!!s.completed;byId('stop').textContent=s.error?'关闭并保留进度':'停止并保留进度';
const steps=s.steps||[],done=steps.filter(x=>['done','preserved','skipped','failed'].includes(x.status)).length,failed=steps.filter(x=>x.status==='failed').length;byId('progress').max=Math.max(steps.length,1);if(steps.length)byId('progress').value=done;else byId('progress').removeAttribute('value');byId('counts').textContent='已处理 '+done+' / '+steps.length+' 项；成功或保留 '+steps.filter(x=>['done','preserved'].includes(x.status)).length+' 项；失败 '+failed+' 项。';if(stepSignature!==JSON.stringify(steps)){stepSignature=JSON.stringify(steps);byId('steps').replaceChildren();for(const step of steps){const row=document.createElement('section'),title=document.createElement('p');title.textContent=({'pending':'等待','running':'进行中','done':'已完成','preserved':'已保留','failed':'关联或测试未完成','skipped':'已跳过'}[step.status]||step.status)+' · '+step.label+'：'+step.detail;row.append(title);if(step.error){const details=document.createElement('details'),summary=document.createElement('summary'),body=document.createElement('pre');summary.textContent='查看具体错误';body.textContent=step.error;details.append(summary,body);row.append(details)}byId('steps').append(row)}}
if(s.question&&current!==s.question.id){current=s.question.id;const q=s.question;byId('prompt').textContent=q.message;byId('identity-form').hidden=q.kind!=='identity';byId('desktop-form').hidden=q.kind!=='desktop';byId('answer').hidden=q.kind!=='ask'||q.confirm;byId('submit').textContent=q.confirm?'已保存，继续重启':'继续';byId('cancel').textContent=q.kind==='desktop'?'暂不绑定':'取消本步骤';if(q.kind==='identity'){byId('bridge-aid').value=q.initial.bridgeAid;byId('owner-aid').value=q.initial.ownerAid===q.initial.bridgeAid?'':q.initial.ownerAid;byId('self-owner').checked=q.initial.ownerAid===q.initial.bridgeAid;for(const id of ['bridge-aid','owner-aid','self-owner'])byId(id).disabled=q.initial.locked;updateOwner();byId('bridge-aid').focus()}else if(q.kind==='desktop'){byId('desktop-mode').value='create';byId('desktop-aid').value=q.initial.aid;byId('existing-aid').replaceChildren();for(const aid of q.initial.existingAids){const option=document.createElement('option');option.value=aid;option.textContent=aid;byId('existing-aid').append(option)}updateDesktop();byId('desktop-aid').focus()}else{byId('answer').value=q.initial;byId('answer').focus()}}}
function updateOwner(){byId('owner-field').hidden=byId('self-owner').checked;byId('owner-hint').hidden=byId('self-owner').checked}
function updateDesktop(){const mode=byId('desktop-mode').value;byId('create-field').hidden=mode!=='create';byId('bind-field').hidden=mode!=='bind'}
byId('self-owner').onchange=updateOwner;byId('desktop-mode').onchange=updateDesktop;
async function answer(cancel){const q=snapshot.question;if(!q)return;let value;if(q.kind==='identity')value=cancel?null:{bridgeAid:byId('bridge-aid').value.trim(),ownerAid:byId('self-owner').checked?byId('bridge-aid').value.trim():byId('owner-aid').value.trim()};else if(q.kind==='desktop'){const mode=cancel?'skip':byId('desktop-mode').value;value={mode,...(mode==='skip'?{}:{aid:byId(mode==='bind'?'existing-aid':'desktop-aid').value.trim()})}}else value=cancel?'':q.confirm?'yes':byId('answer').value;await api('/answer',{id:q.id,value});byId('question').hidden=true}
byId('submit').onclick=()=>answer(false).catch(alert);byId('cancel').onclick=()=>answer(true).catch(alert);byId('answer').onkeydown=e=>{if(e.key==='Enter')answer(false).catch(alert)};
byId('logs').onclick=()=>api('/logs',{}).catch(alert);byId('copy').onclick=()=>navigator.clipboard.writeText((snapshot.error||snapshot.status)+'\\n'+snapshot.logPath+'\\n'+snapshot.log).catch(alert);byId('download').onclick=()=>{const link=document.createElement('a');link.href=URL.createObjectURL(new Blob([(snapshot.error||'')+'\\n'+snapshot.log],{type:'text/plain;charset=utf-8'}));link.download='Bridge安装诊断.log';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000)};
byId('retry').onclick=async()=>{byId('retry').disabled=true;try{await api('/retry',{});await poll()}catch(error){alert(error)}finally{byId('retry').disabled=false}};
async function finish(){await api('/close',{});byId('status').textContent='安装器已退出，后台继续运行。可以关闭此页面。';clearInterval(timer);for(const button of document.querySelectorAll('button'))button.disabled=true}byId('finish').onclick=()=>finish().catch(alert);byId('stop').onclick=()=>{if(confirm('停止当前配置并保留已完成的身份和关联？'))finish().catch(alert)};
let checking=false;async function poll(){if(checking)return;checking=true;try{show(await api('/state'))}catch(error){byId('status').textContent='本机安装器连接已结束。可重新运行 MSI 的修复功能；已有进度保留。'}finally{checking=false}}const timer=setInterval(poll,1000);poll();
</script></html>`;
export class InstallerUi implements Wizard {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly token = randomBytes(32).toString("hex");
  readonly marker: string;
  private heading = "正在准备包内 Node.js 和后台。";
  private failure?: string;
  private question?: { id: string; kind: "ask" | "identity" | "desktop"; message: string; initial: any; confirm?: boolean; resolve: (answer: any) => void };
  private completed = false;
  private partial = false;
  private running = false;
  private retryWork?: () => Promise<void>;
  private steps = new Map<string, SetupStep>();
  private port = 0;
  private lastPoll = Date.now();
  private closing = false;
  private work?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private readonly server = createServer((req, res) => void this.handle(req, res));
  constructor(readonly context: Paths, readonly log: Journal) { this.marker = join(context.local, "agent-bridge-aun", "installer-ui.json"); }
  status(message: string): void { this.heading = message; this.log.write(message); }
  progress(step: SetupStep): void { this.steps.set(step.id, { ...step }); }
  ask(message: string, initial = "", confirm = false): Promise<string> {
    this.signal.throwIfAborted();
    return new Promise(resolve => { this.question = { id: randomUUID(), kind: "ask", message, initial, confirm, resolve }; });
  }
  identity(initial: IdentityInput): Promise<IdentitySelection> {
    this.signal.throwIfAborted();
    return new Promise<IdentitySelection>(resolve => { this.question = { id: randomUUID(), kind: "identity", message: "设置管理员 AID 与 Owner；提交后保留此身份用于续装。", initial, resolve }; }).then(value => {
      this.signal.throwIfAborted();
      if (!value) throw new Error("用户取消管理员初始化，尚未创建身份。");
      return value;
    });
  }
  desktop(initial: DesktopInput): Promise<DesktopSelection> {
    this.signal.throwIfAborted();
    return new Promise<DesktopSelection>(resolve => { this.question = { id: randomUUID(), kind: "desktop", message: `配置 ${initial.label}：新建、绑定已有本地 AID，或暂不绑定。`, initial, resolve }; });
  }
  finish(_url: string, partial = false): void { this.partial = partial; this.completed = true; }
  allowRetry(work: () => Promise<void>): void { this.retryWork = work; }
  private execute(work: () => Promise<void>): void {
    this.running = true; this.failure = undefined; this.completed = false; this.partial = false;
    this.work = Promise.resolve().then(work).catch(error => {
      this.failure = this.log.error(error); this.heading = "配置未完成，请查看下面的具体错误。";
      for (const step of this.steps.values()) if (step.status === "running") this.progress({ ...step, status: "failed", detail: "本步骤未完成，已有进度保留。", error: this.failure });
    }).finally(() => { this.running = false; });
  }
  async start(work: () => Promise<void>): Promise<string> {
    await new Promise<void>((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", resolve); });
    const address = this.server.address(); if (!address || typeof address === "string") throw new Error("无法取得安装界面端口。");
    this.port = address.port;
    await saveJson(this.marker, { port: this.port, token: this.token, pid: process.pid });
    this.timer = setInterval(() => { if (Date.now() - this.lastPoll > 60_000) void this.close(); }, 5000);
    // 浏览器首次请求后才开始工作，避免无界面的安装子进程修改现场。
    this.begin = () => {
      if (this.work) return;
      this.execute(work);
    };
    return `http://127.0.0.1:${this.port}/#${this.token}`;
  }
  private begin = () => {};
  async close(): Promise<void> {
    if (this.closing) return; this.closing = true;
    this.controller.abort(new Error("用户已停止安装，进度保留。"));
    this.question?.resolve(""); this.question = undefined;
    if (this.timer) clearInterval(this.timer);
    await this.work;
    await rm(this.marker, { force: true });
    this.server.close(); this.server.closeAllConnections();
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(value)); };
    try {
      if (req.method === "GET" && req.url === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" }); res.end(page); return; }
      if (req.headers["x-installer-token"] !== this.token || req.headers.origin && req.headers.origin !== `http://127.0.0.1:${this.port}`) { send(403, { error: "安装界面请求无效，请重新打开 MSI。" }); return; }
      if (req.method === "GET" && req.url === "/state") {
        this.lastPoll = Date.now(); this.begin();
        const question = this.question && { id: this.question.id, kind: this.question.kind, message: this.question.message, initial: this.question.initial, confirm: this.question.confirm };
        const log = (await readFile(this.log.file)).subarray(this.log.offset).toString("utf8");
        send(200, { status: this.heading, environment: `Node.js ${process.version} · ${process.arch} · ${process.execPath}`, error: this.failure, completed: this.completed, partial: this.partial, running: this.running, canRetry: !!this.retryWork && !this.running && !this.closing && (!!this.failure || this.partial), steps: [...this.steps.values()], question, log: log.slice(-100_000), logPath: this.log.file }); return;
      }
      if (req.method !== "POST") { send(404, { error: "接口不存在" }); return; }
      if (req.url === "/retry") {
        if (!this.retryWork || this.running || this.closing || !this.failure && !this.partial) { send(409, { error: "当前不能重试；请等待正在进行的配置结束。" }); return; }
        this.lastPoll = Date.now(); this.status("正在重试未完成项，已有成功关联保留。"); this.execute(this.retryWork); send(200, { ok: true }); return;
      }
      if (req.url === "/answer") {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 4096) throw new Error("输入内容过长。"); chunks.push(Buffer.from(chunk)); }
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!this.question || !value || value.id !== this.question.id) throw new Error("当前问题已结束，请刷新页面。");
        const answer = value.value, current = this.question;
        if (current.kind === "ask") { if (typeof answer !== "string") throw new Error("输入内容无效。"); }
        else if (current.kind === "identity" && answer !== null) {
          if (!answer || typeof answer !== "object" || Array.isArray(answer) || typeof answer.bridgeAid !== "string" || !aidPattern.test(answer.bridgeAid) || typeof answer.ownerAid !== "string" || !aidPattern.test(answer.ownerAid)) throw new Error("管理员或 Owner AID 格式无效。");
          if (current.initial.locked && (answer.bridgeAid !== current.initial.bridgeAid || answer.ownerAid !== current.initial.ownerAid)) throw new Error("已保存的管理员和 Owner 不可更改。");
          value.value = { bridgeAid: answer.bridgeAid, ownerAid: answer.ownerAid };
        } else if (current.kind === "desktop") {
          if (!answer || typeof answer !== "object" || Array.isArray(answer) || !["create", "bind", "skip"].includes(answer.mode) || answer.mode !== "skip" && (typeof answer.aid !== "string" || !aidPattern.test(answer.aid))) throw new Error("桌面身份选择无效。");
          if (answer.mode === "bind" && !current.initial.existingAids.includes(answer.aid)) throw new Error("请选择本工程可用的本地身份。");
          value.value = answer.mode === "skip" ? { mode: "skip" } : { mode: answer.mode, aid: answer.aid };
        }
        const question = this.question; this.question = undefined; question.resolve(value.value); send(200, { ok: true }); return;
      }
      if (req.url === "/logs") await open(this.context, dirname(this.log.file));
      else if (req.url === "/close") { send(200, { ok: true }); setImmediate(() => void this.close()); return; }
      else { send(404, { error: "接口不存在" }); return; }
      send(200, { ok: true });
    } catch (error) { send(400, { error: this.log.error(error) }); }
  }
}
export async function closeExistingUi(context: Paths): Promise<void> {
  const file = join(context.local, "agent-bridge-aun", "installer-ui.json");
  let value: any;
  try { value = JSON.parse(await readFile(file, "utf8")); } catch { return; }
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || !/^[a-f0-9]{64}$/.test(value.token ?? "")) return;
  try {
    await fetch(`http://127.0.0.1:${value.port}/close`, { method: "POST", headers: { "x-installer-token": value.token }, signal: AbortSignal.timeout(5000) });
    const deadline = Date.now() + 180_000;
    for (;;) {
      try { await fetch(`http://127.0.0.1:${value.port}/state`, { headers: { "x-installer-token": value.token }, signal: AbortSignal.timeout(1000) }); }
      catch { break; }
      if (Date.now() > deadline) throw new Error("旧安装界面尚未停止，未继续覆盖运行文件。");
      await pause(200);
    }
  } catch (error) { if (!(error instanceof TypeError)) throw error; }
}

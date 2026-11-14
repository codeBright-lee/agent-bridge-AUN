// 真实 devproj 经 PA 聚合入口调用 Provider；只审批本轮操作，附件使用原 Provider 的 AUN FS 下载校验。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { join, dirname, resolve } = require('node:path');
const { homedir } = require('node:os');
const [aunRoot, output] = process.argv.slice(2);
assert.ok(aunRoot && output, '需要在线 AUN 包路径和结果文件');
const pa = 'pa246.agentid.cn', peer = 'devproj.agentid.cn', base = process.env.PA_TEST_BASE || 'http://127.0.0.1:26107';
const received = [], outerOperations = new Set(), cleanup = [];
const report = process.env.PA_RESUME && existsSync(output) ? require(resolve(output)) : { startedAt: new Date().toISOString(), mocked: false, peer, pa, discoveries: [], calls: [], ok: false };
report.ok=false; delete report.error; delete report.finishedAt;
const pause = ms => new Promise(r => setTimeout(r, ms));
let client, store, cookie, subscription, approving = false;
async function save() { await fs.writeFile(output, JSON.stringify(report, null, 2)+'\n'); }
async function api(path, body) {
 const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { ...(cookie ? { cookie } : {}), ...(body ? {'Content-Type':'application/json'} : {}) }, ...(body ? {body:JSON.stringify(body)} : {}), signal:AbortSignal.timeout(1260000) });
 if(response.headers.get('set-cookie')) cookie=response.headers.get('set-cookie').split(';')[0];
 const value=await response.json(); assert.equal(response.status,200,JSON.stringify(value));return value;
}
async function approvePending() {
 if(approving) return; approving=true;
 try {
  const pending=(await api('/api/plugins/aun/abilities/pending')).operations;
  for(const p of pending) {
   const outer=p.providerAid===pa && p.authenticatedCaller===peer && outerOperations.has(p.operationId);
   const inner=p.authenticatedCaller===pa && report.calls.some(c=>c.providerAid===p.providerAid && c.path===p.path && c.requestId===p.callId);
   if(!outer && !inner) continue;
   if(cleanup.some(x=>x.key===p.key)) continue;
   cleanup.push({key:p.key});
   console.log(JSON.stringify({stage:'批准本轮调用',aid:p.providerAid,path:p.path,operationId:p.operationId}));
   const confirmed=await api('/api/plugins/aun/abilities/confirm',{key:p.key,confirmationFingerprint:p.confirmationFingerprint,approved:true});
   report.approvals ??= []; report.approvals.push({aid:p.providerAid,path:p.path,operationId:p.operationId,state:confirmed.state});await save();
  }
 } finally { approving=false; }
}
async function waitFor(fn,label,timeout=180000,approve=false) {
 const until=Date.now()+timeout;
 while(Date.now()<until) { const found=await fn();if(found)return found;if(approve) await approvePending();await pause(350); }
 throw Error('等待超时：'+label);
}
function envelope(path,params,definition) {return {type:'ability',role:'call',call_id:'c-'+randomUUID(),operation_id:'op-'+randomUUID(),ability_path:path,...(definition?{definition_id:definition}:{}),params,sent_at:Date.now(),ttl:3600};}
async function callPa(def,params,timeout=180000) {
 const started=Date.now();
 const call=envelope(def.path,params,def.definition_id);outerOperations.add(call.operation_id);
 const sent=await client.call('message.send',{to:pa,encrypt:true,payload:call});assert.ok(['accepted','sent','delivered','duplicate'].includes(sent.status),'发送未确认');
 const raw=await waitFor(()=>received.find(r=>r.payload?.call_id===call.call_id && r.payload.role==='result'),def.path,timeout,true);
 assert.equal(raw.from??raw.envelope?.from,pa);assert.equal(raw.encrypted,true);
 for(const key of ['type','call_id','operation_id','ability_path','definition_id'])assert.equal(raw.payload[key],call[key],key);
 assert.equal(raw.payload.ok,true,JSON.stringify(raw.payload));assert.equal(raw.payload.execution_state,'completed',JSON.stringify(raw.payload));
 report.timings??=[];report.timings.push({path:def.path,callId:call.call_id,startedAt:new Date(started).toISOString(),resultAt:new Date(raw.observedAt).toISOString(),elapsedMs:raw.observedAt-started});
 return raw.payload.result;
}
async function discover() {
 const call=envelope('protocol/discover',{spec_version:'aid-ability/2',window_seconds:30});call.ttl=30;
 await client.call('message.send',{to:pa,encrypt:true,payload:call});
 const raw=await waitFor(()=>received.find(r=>r.payload?.call_id===call.call_id && r.payload.role==='result'),'PA 协议发现',45000);
 assert.equal(raw.from??raw.envelope?.from,pa);assert.equal(raw.encrypted,true);assert.equal(raw.payload.ok,true,JSON.stringify(raw.payload));
 const caps=raw.payload.result.capabilities;assert.ok(Array.isArray(caps));
 for(const p of ['agent/ability/list','agent/ability/call','agent/ability/request']) assert.ok(caps.some(d=>d.path===p && d.definition_id),'缺少'+p);
 return caps;
}
function casesForDiscovery() { return process.env.PA_EXPECT_PROVIDERS ? JSON.parse(process.env.PA_EXPECT_PROVIDERS) : []; }
async function main() {
 try {
  const root=resolve(aunRoot);
  const sdkRoot=[join(root,'node_modules/@agentunion/fastaun'),join(dirname(root),'@agentunion/fastaun')].find(p=>existsSync(join(p,'package.json')));
  const sdk=await require(join(root,'dist/src-ts/plugins/aun/sdk-loader.js')).loadAunSdkPackage(sdkRoot);
  const aunPath=process.env.PA_AUN_PATH ? resolve(process.env.PA_AUN_PATH) : join(homedir(),'.evolcore');
  store=new sdk.AIDStore({aunPath,encryptionSeed:'evol',verifySsl:true,rootCaPath:join(aunPath,'CA/root/root.crt'),slotId:'pa-aggregate-'+randomUUID()});
  const loaded=store.load(peer);assert.ok(loaded.ok && loaded.data.aid.isPrivateKeyValid(),'devproj 身份不可用');
  client=new sdk.AUNClient(loaded.data.aid);
  subscription=client.on('message.received',raw=>{if((raw.from??raw.envelope?.from)===pa && raw.encrypted===true && raw.payload?.type==='ability') received.push({...raw,observedAt:Date.now()});});
  await client.connect({background_sync:true,auto_reconnect:false});
  const definitions=await discover();report.paDefinitions=definitions;
  const find=path=>definitions.find(d=>d.path===path);
  const listed=await callPa(find('agent/ability/list'),{});report.discoveries=listed.providers;await save();
  for(const aid of casesForDiscovery()) {
   const p=listed.providers.find(p=>p.providerAid===aid);assert.ok(p,'缺少 Provider '+aid);assert.ok(!p.error,JSON.stringify(p));
   assert.ok(p.abilities.some(a=>a.name && a.summary && a.definition_id && a.detail_ref),'缺少真实能力摘要与契约引用 '+aid);
  }
  assert.ok(listed.providers.some(p=>p.providerAid==='dsh-linux.agentid.cn'),'缺少跨机 Provider');
  console.log(JSON.stringify({stage:'聚合发现完成',providers:listed.providers.map(p=>({aid:p.providerAid,abilities:p.abilities.map(a=>a.path),error:p.error}))}));
  const cases=process.env.PA_AGGREGATE_CASES?JSON.parse(process.env.PA_AGGREGATE_CASES):[
   {providerAid:'workbuddy246.agentid.cn',path:'agent/chat/run',marker:'PA_AGGREGATE_WORKBUDDY_OK',task:'这是通信验收，请仅回复 PA_AGGREGATE_WORKBUDDY_OK，不要调用工具。'},
   {providerAid:'dshfor246.agentid.cn',path:'agent/chat/run',marker:'PA_AGGREGATE_DSH_OK',task:'这是通信验收，请仅回复 PA_AGGREGATE_DSH_OK，不要调用工具。'},
   {providerAid:'doubao246.agentid.cn',path:'agent/image/generate',attachment:'image/',task:'请使用你的图片生成功能真正生成一张可下载的图片：白色背景上一个蓝色圆形。请直接交付生成的图片，不要提供提示词或文字教程。'}
  ];
  const {downloadAunAttachments,parseAunAttachment}=require(join(root,'dist/src-ts/plugins/aun/attachments.js'));
  for(const c of cases) {
   let entry=report.calls.find(item=>item.providerAid===c.providerAid && item.path===c.path);
   if(entry?.ok) continue;
   if(!entry){entry={...c,startedAt:new Date().toISOString()};report.calls.push(entry);} await save();
   const provider=listed.providers.find(p=>p.providerAid===c.providerAid), def=provider?.abilities.find(a=>a.path===c.path);
   assert.ok(def?.definition_id,'缺少目标能力 '+c.providerAid+' '+c.path);entry.definitionId=def.definition_id;
   let receipt;
   if(entry.requestId){await approvePending();receipt=await callPa(find('agent/ability/request'),{providerAid:c.providerAid,requestId:entry.requestId});entry.latest=receipt;}
   else{receipt=await callPa(find('agent/ability/call'),{providerAid:c.providerAid,path:c.path,definition_id:def.definition_id,params:c.params??{task:c.task}});entry.initial=receipt;entry.requestId=receipt.requestId;}await save();
   for(let i=0;receipt.status==='pending'||receipt.status==='sent';i++) {
    assert.ok(i<600,'下游执行等待超时');assert.notEqual(receipt.phase,'discover','发现未完成，不自动重发业务调用');assert.ok(entry.requestId);
    await approvePending();await pause(1500);
    receipt=await callPa(find('agent/ability/request'),{providerAid:c.providerAid,requestId:entry.requestId});entry.latest=receipt;await save();
   }
   assert.equal(receipt.status,'completed',JSON.stringify(receipt));entry.result=receipt.result;
   if(c.marker)assert.ok(receipt.result.text.includes(c.marker),'正文缺少标记');
   if(c.attachment) {
    const matches=a=>a.content_type.startsWith(c.attachment)||(c.attachment==='video/'&&a.content_type==='application/octet-stream'&&/\.mp4$/i.test(a.filename));
    assert.ok(receipt.result.attachments?.some(matches),'没有实际附件：'+JSON.stringify(receipt.result));
    const refs=receipt.result.attachments.map(parseAunAttachment),downloaded=await downloadAunAttachments(client,refs);
    if(c.attachment==='video/')assert.ok(downloaded.some((a,i)=>matches(receipt.result.attachments[i])&&a.data.length>=12&&Buffer.from(a.data).subarray(4,8).toString()==='ftyp'),'下载内容缺少 MP4 文件头');
    entry.downloads=downloaded.map((a,i)=>{assert.equal(refs[i].ownerAid,c.providerAid);assert.equal(a.data.length,refs[i].sizeBytes);const hash=createHash('sha256').update(a.data).digest('hex');assert.equal(hash,refs[i].sha256);return{filename:a.filename,size:a.data.length,contentType:a.contentType,sha256:hash,providerAid:refs[i].ownerAid};});
   }
   entry.ok=true;entry.finishedAt=new Date().toISOString();await save();console.log(JSON.stringify({stage:'能力调用完成',aid:c.providerAid,path:c.path,requestId:entry.requestId,downloads:entry.downloads}));
  }
  report.ok=true;
 } catch(e) {report.error={message:e.message,code:e.code};process.exitCode=1;}
 finally {
  subscription?.unsubscribe();try{await client?.close();await store?.close();}catch(e){report.closeError=e.message;report.ok=false;process.exitCode=1;}
  report.finishedAt=new Date().toISOString();await save();console.log(JSON.stringify({ok:report.ok,error:report.error,result:output}));
 }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});

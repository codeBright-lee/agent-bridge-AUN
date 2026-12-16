// Windows 真机验收：验证新版工作入口，并通过 AUN 派发一条独立的只读任务。
const fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const root=path.resolve(process.argv[2]),commit=process.argv[3],host=process.argv[4]||'246';
const state=path.join(process.env.USERPROFILE,'.agent-bridge/state'),live=path.join(state,'npm/agent-bridge-doubao/node_modules/agent-bridge-doubao');
const report={sourceCommit:commit,host,version:'1.0.58',ok:false};
let cdp,client,store;
const read=async p=>JSON.parse((await fs.readFile(p,'utf8')).replace(/^\uFEFF/,''));
async function api(route,body){const r=await fetch('http://127.0.0.1:26107'+route,{...(body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});assert.ok(r.ok,route);return r.json();}
(async()=>{
 assert.match(commit,/^[a-f0-9]{40}$/);
 const plugins=(await api('/api/plugins')).plugins;assert.equal(plugins.find(p=>p.id==='doubao').version,report.version);assert.equal(plugins.find(p=>p.id==='doubao').status,'ready');
 const {DoubaoCdpClient}=require(path.join(live,'dist/src-ts/plugins/doubao/cdp-client.js'));
 const saved=await read(path.join(state,'doubao/desktop-cdp.json')).catch(e=>{if(e.code==='ENOENT')return {port:9227};throw e;});
 cdp=new DoubaoCdpClient({port:saved.port,timeoutMs:15000});await cdp.connect();
 const snapshot=()=>cdp.evaluate(`(()=>({path:location.pathname,draftChars:document.querySelector('[data-testid="chat_input_input"]')?.innerText.trim().length,messages:document.querySelectorAll('[data-testid="send_message"],[data-testid="receive_message"]').length,generating:!!document.querySelector('button[aria-label="停止生成"],[data-testid="stop_button"]'),pending:!!window.__mab_doubao_request_id&&window.__mab_doubao_result==null,oldEntry:!!document.querySelector('[data-testid="create_conversation_button"] [role="button"]'),workEntry:!!document.querySelector('[data-testid="create_office_task_button"] [role="button"]')}))()`);
 report.before=await snapshot();assert.equal(report.before.draftChars,0);assert.equal(report.before.generating,false);assert.equal(report.before.pending,false);assert.equal(report.before.workEntry,true);
 const identity=await cdp.desktopIdentity();assert.equal(identity.desktopVersion,'2.40.20');
 const profile={schema:'agent-bridge.desktop-layout.v1',publisher_aid:'local.agentid.cn',identity,revision:1,min_plugin_version:'1.0.58',controls:{input:{attributes:{'data-testid':'chat_input_input'}},'new-session':{attributes:{role:'button'},ancestor:{attributes:{'data-testid':'create_office_task_button'}}}}};
 assert.equal((await cdp.probeLayout(profile,'new-session')).ok,true);
 cdp.setLayoutProfile(profile);await cdp.createSession();report.afterEntry=await snapshot();assert.equal(report.afterEntry.path,'/chat');assert.equal(report.afterEntry.draftChars,0);assert.equal(report.afterEntry.messages,0);
 cdp.setLayoutProfile(undefined);await cdp.close();cdp=undefined;
 const aun=path.join(state,'npm/agent-bridge-auncore/node_modules/agent-bridge-auncore');
 const status=(await api('/api/plugins/aun/commands',{protocolVersion:1,argv:['status']})).data.details;
 const caller=host==='246'?'doubao246.agentid.cn':'wb37305.agentid.cn';
 const bridge=host==='246'?'bridge246.agentid.cn':Object.entries(status.bindings).find(([,p])=>p==='manager')[0];
 const {loadAunSdkPackage}=require(path.join(aun,'dist/src-ts/plugins/aun/sdk-loader.js'));const sdk=await loadAunSdkPackage(path.join(aun,'../@agentunion/fastaun'));
 process.env.AUN_LOG_INI_DISABLE='1';
 store=new sdk.AIDStore({aunPath:path.join(state,'../aun'),encryptionSeed:'evol',rootCaPath:path.join(state,'aun/CA/root/root.crt'),slotId:`doubao-work-entry-${Date.now()}`});
 const loaded=store.load(caller);assert.equal(loaded.ok,true);client=new sdk.AUNClient(loaded.data.aid);
 await client.connect({connection_kind:'short',background_sync:false,auto_reconnect:false,call_timeout:15000});
 const marker=`AB_DOUBAO_WORK_${host}_${Date.now()}`,thread=`doubao-work-entry-${Date.now()}`,requestId=randomUUID();
 const text=`${host==='246'?'/abcall doubao ':''}使用“本地电脑”工具只读执行 hostname，最后回复 ${marker} 和实际主机名。`;
 report.request={caller,bridge,marker,thread,requestId,text,sends:1,at:new Date().toISOString()};
 await fs.writeFile(path.join(root,'real-verification.json'),JSON.stringify(report,null,2)+'\n');
 const sent=await client.call('message.send',{to:bridge,encrypt:true,payload:{type:'text',text,thread_id:thread,request_id:requestId}});assert.ok(sent.message_id);report.request.messageId=sent.message_id;
 console.log(JSON.stringify({sent:true,...report.request}));
 const deadline=Date.now()+240000;let reply;
 while(Date.now()<deadline){const history=await client.call('message.history',{sender_aid:bridge,before_seq:Number.MAX_SAFE_INTEGER,limit:60});reply=history.messages.find(row=>row.payload?.request_id===requestId&&row.payload?.role==='reply'&&['completed','failed'].includes(row.payload?.reply_state));if(reply)break;await new Promise(r=>setTimeout(r,1000));}
 assert.ok(reply,'未收到自动终态回传');report.reply={encrypted:reply.encrypted,messageId:reply.message_id,payload:reply.payload};
 assert.equal(reply.encrypted,true);assert.equal(reply.payload.thread_id,thread);assert.equal(reply.payload.ref_message_id,sent.message_id);assert.equal(reply.payload.reply_state,'completed');assert.ok(reply.payload.text.includes(marker));assert.ok(reply.payload.text.includes(require('node:os').hostname()));
 report.ok=true;report.at=new Date().toISOString();
})().catch(e=>{report.error=e.message;process.exitCode=1;}).finally(async()=>{await cdp?.close();await client?.close();await store?.close();await fs.writeFile(path.join(root,'real-verification.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));});

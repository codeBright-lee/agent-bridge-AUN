const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// 在独立验收目录加载正式包，调用真实插件；仅发送文字，不调用模型工具。
async function main() {
  const P = require(path.join(__dirname, 'installed/node_modules/agent-bridge-dsh'));
  const plugin = new (P.default || P)({autoStart:false});
  const result = {version:plugin.manifest.version,startedAt:new Date().toISOString(),checks:{},passed:false};
  const pending = [];
  let original;
  let client;
  let sequence = 0;
  let completed = 0;
  let firstError;
  const calls=[];
  async function screenshot(name) {
    const image = await client.cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    await fs.writeFile(path.join(__dirname,name),Buffer.from(image.data,'base64'));
  }
  async function waitFor(check, label, timeout=180000) {
    const deadline=Date.now()+timeout;
    while(Date.now()<deadline) {const value=await check();if(value)return value;await pause(80);}
    throw Error('等待超时：'+label);
  }
  try {
    await fs.mkdir(path.join(__dirname,'same-session-queue-state'),{recursive:true});
    await plugin.activate({config:{cdpPort:9226,autoStart:false},dataDir:path.join(__dirname,'same-session-queue-state')});
    assert.equal(plugin.manifest.version,'1.0.39');
    client=plugin.client;
    const before=await client.state();
    assert.equal(before.busy,false,'存在正在执行的任务，停止测试');
    assert.equal(before.editorText,'','存在用户草稿，停止测试');
    assert.equal(before.pendingAttachments.length,0);
    original=before.sessionId;
    const sessionId=await client.createSession();
    result.sessionId=sessionId;
    const firstMarker='DSH_QUEUE_FIRST_'+randomUUID().replaceAll('-','');
    const secondMarker='DSH_QUEUE_SECOND_'+randomUUID().replaceAll('-','');
    const realComplete=client.complete.bind(client);
    client.complete=async request=>{
      const index=++sequence;
      const record={index,startedAt:new Date().toISOString(),previousCompleted:completed};
      calls.push(record);
      try {return await realComplete(request);}
      finally {completed++;record.finishedAt=new Date().toISOString();}
    };
    const first=plugin.handle({sessionId,task:'这是同会话排队验收第一条。请每行输出一个整数，从1写到800，不省略，最后单独写出 '+firstMarker+'。不要调用任何工具，不要读写文件，不要提问。',timeoutMs:180000});
    pending.push(first);first.catch(error=>{firstError=error;});
    await waitFor(async()=> {if(firstError)throw firstError;return (await client.state()).busy;},'第一条进入真实生成',20000);
    result.firstBusyObservedAt=new Date().toISOString();
    result.secondRequestedAt=new Date().toISOString();
    const second=plugin.handle({sessionId,task:'这是同会话排队验收第二条。只输出上一条消息中 DSH_QUEUE_FIRST_ 开头的完整校验码，然后换行输出 '+secondMarker+'。不要调用工具，不要读写文件。',timeoutMs:180000});
    pending.push(second);second.catch(()=>undefined);
    const during=await client.state();
    assert.equal(during.busy,true,'第二条到达时第一条已结束，测试无效');
    assert.equal(calls.length,1,'第二条提前进入桌面发送');
    result.checks.secondArrivedWhileFirstBusy=true;
    result.checks.secondWaitedInBridge=true;
    result.whileWaiting={busy:during.busy,sessionId:during.sessionId,secondTextInDesktop:during.conversationText.includes(secondMarker),editorEmpty:!during.editorText};
    result.desktopControlsWhileBusy=await client.evaluate(`(()=>{const seat=document.querySelector('[data-composer-seat]');return [...(seat?.querySelectorAll('button,[role="button"]')||[])].filter(b=>b.getClientRects().length).map(b=>({text:b.innerText,label:b.getAttribute('aria-label'),title:b.title,disabled:b.disabled,ariaDisabled:b.getAttribute('aria-disabled')}))})()`);
    await screenshot('same-session-queue-waiting.png');
    const a=await first;
    const b=await second;
    assert.equal(a.sessionId,sessionId);
    assert.equal(b.sessionId,sessionId);
    assert.ok(a.text.includes(firstMarker),'第一条校验码未返回');
    assert.ok(b.text.includes(firstMarker),'第二条未保留第一条上下文');
    assert.ok(b.text.includes(secondMarker),'第二条校验码未返回');
    assert.equal(calls.length,2);
    assert.equal(calls[1].previousCompleted,1);
    const after=await client.state();
    assert.equal(after.sessionId,sessionId);
    assert.equal(after.busy,false);
    const turns=await client.readSessionHistory(sessionId);
    assert.equal(turns.filter(t=>t.role==='user').length,2);
    assert.ok(turns.filter(t=>t.role==='assistant').length>=2);
    result.checks.twoResponsesInSameSession=true;
    result.checks.contextRetained=true;
    result.checks.secondSubmittedAfterFirstCompleted=true;
    result.checks.twoUserTurnsVisibleInDesktop=true;
    result.calls=calls;
    result.markers={first:firstMarker,second:secondMarker};
    result.desktopTurns=turns.map(t=>({role:t.role,characters:t.text.length,hasFirstMarker:t.text.includes(firstMarker),hasSecondMarker:t.text.includes(secondMarker)}));
    await screenshot('same-session-queue-finished.png');
  } catch(error) {
    result.error=error.stack||String(error);process.exitCode=1;
    if(client)try{const s=await client.state();result.failureState={sessionId:s.sessionId,busy:s.busy,turnCount:s.turnCount,editorEmpty:!s.editorText,sendEnabled:s.sendEnabled};await screenshot('same-session-queue-failure.png');}catch(e){result.snapshotError=String(e);}
  }
  finally {
    await Promise.allSettled(pending);
    result.calls=calls;
    if(original && client)try{await client.activateSession(original);result.checks.originalRestored=(await client.activeSession())===original;}catch(error){result.cleanupError=String(error);process.exitCode=1;}
    await plugin.deactivate('stop',{preserveDesktop:true});
    result.finishedAt=new Date().toISOString();
    result.passed=!result.error&&!result.cleanupError&&Object.values(result.checks).every(Boolean);
    await fs.writeFile(path.join(__dirname,'same-session-queue-result.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result));
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});

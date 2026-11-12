const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// 仅在新建验收会话中测试 DSH 原生输入；不修改页面结构或桌面程序。
async function main(){
  const P=require(path.join(__dirname,'installed/node_modules/agent-bridge-dsh'));
  const p=new(P.default||P)({autoStart:false});
  const result={version:p.manifest.version,startedAt:new Date().toISOString(),checks:{},passed:false};
  let client,original,pending,draft;
  async function snap(name){const r=await client.cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(path.join(__dirname,name),Buffer.from(r.data,'base64'));}
  async function until(check,label,ms=90000){const deadline=Date.now()+ms;while(Date.now()<deadline){const r=await check();if(r)return r;await pause(100);}throw Error('等待超时：'+label);}
  async function controls(){return client.evaluate(`(()=>{const seat=document.querySelector('[data-composer-seat]');return [...(seat?.querySelectorAll('button,[role="button"]')||[])].filter(b=>b.getClientRects().length).map(b=>({text:b.innerText,label:b.getAttribute('aria-label'),disabled:b.disabled,ariaDisabled:b.getAttribute('aria-disabled')}))})()`);}
  try{
    await p.activate({config:{cdpPort:9226,autoStart:false}});
    client=p.client;
    const before=await client.state();
    assert.equal(before.busy,false);assert.equal(before.editorText,'');assert.equal(before.pendingAttachments.length,0);
    original=before.sessionId;
    const sessionId=await client.createSession();result.sessionId=sessionId;
    const first='DSH_NATIVE_FIRST_'+randomUUID().replaceAll('-','');
    const second='DSH_NATIVE_SECOND_'+randomUUID().replaceAll('-','');
    pending=client.complete({sessionId,task:'这是原生排队验收第一条。请从1写到2000，每行一个整数，不省略，最后输出 '+first+'。不要调用任何工具，不要读写文件。',timeoutMs:120000});
    let firstError,firstSettled=false;pending.then(()=>{firstSettled=true;},e=>{firstSettled=true;firstError=e;});
    await until(async()=>{if(firstError)throw firstError;return(await client.state()).busy;},'第一条生成',15000);
    result.checks.firstBusyObserved=true;
    draft='这是原生排队验收第二条。只输出上一条消息中 DSH_NATIVE_FIRST_ 开头的完整校验码，再换行输出 '+second+'。不要调用任何工具。';
    const focused=await client.evaluate(`(()=>{const e=document.querySelector('[data-composer-input][contenteditable="true"]');if(!e||e.innerText.trim())return false;e.focus();return document.activeElement===e})()`);
    assert.equal(focused,true,'生成期间编辑器不能输入');
    await client.cdp('Input.insertText',{text:draft});
    const entered=await client.state();assert.equal(entered.editorText,draft);
    result.enteredState={busy:entered.busy,firstSettled,firstMarkerInTranscript:entered.conversationText.includes(first),sessionId:entered.sessionId};
    result.controlsWithDraft=await controls();
    await snap('native-queue-entered.png');
    assert.equal(firstSettled,false,'输入前第一条已返回，测试无效');
    result.submittedAt=new Date().toISOString();
    await client.cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await client.cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    const queued=await client.state();
    result.afterEnter={busy:queued.busy,editorEmpty:!queued.editorText,sendEnabled:queued.sendEnabled,secondInTranscript:queued.conversationText.includes(second),sessionId:queued.sessionId};
    result.controlsAfterEnter=await controls();
    result.queueVisibleText=await client.evaluate(`(()=>{const nodes=[...document.querySelectorAll('[data-composer-seat], [data-conversation-content], [role="status"]')];return nodes.flatMap(n=>(n.innerText||'').split('\\n')).map(t=>t.trim()).filter(t=>/排队|队列|queued|queue|待发送/i.test(t)).slice(-20)})()`);
    await snap('native-queue-waiting.png');
    await pending;pending=undefined;
    await until(async()=>!(await client.state()).busy,'原生两轮结束');
    await pause(2000);
    const after=await client.state();
    const turns=await client.readSessionHistory(sessionId);
    const users=turns.filter(t=>t.role==='user');
    const assistants=turns.filter(t=>t.role==='assistant');
    result.turns=turns.map(t=>({role:t.role,characters:t.text.length,first:t.text.includes(first),second:t.text.includes(second)}));
    result.checks.sameSession=after.sessionId===sessionId;
    result.nativeSecondAccepted=users.length===2;
    result.nativeSecondReplied=assistants.some(t=>t.text.includes(second));
    result.nativeContextRetained=assistants.some(t=>t.text.includes(first)&&t.text.includes(second));
    result.editorContainsTestDraft=after.editorText===draft;
    result.completedAt=new Date().toISOString();
    await snap('native-queue-finished.png');
  }catch(e){result.error=e.stack||String(e);process.exitCode=1;}
  finally{
    if(pending)await pending.catch(()=>undefined);
    if(client&&draft)try{
      const state=await client.state();
      // 只清理本脚本准确匹配的测试草稿，绝不清除其他内容。
      if(!state.busy&&state.editorText===draft){
        await client.evaluate(`(()=>{const e=document.querySelector('[data-composer-input][contenteditable="true"]');if(!e||e.innerText.trim()!==${JSON.stringify(draft)})throw Error('测试草稿已改变');e.focus();const r=document.createRange();r.selectNodeContents(e);const s=window.getSelection();s.removeAllRanges();s.addRange(r);return true})()`);
        await client.cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
        await client.cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
        result.testDraftCleared=!(await client.state()).editorText;
      }
      if(original){await client.activateSession(original);result.checks.originalRestored=await client.activeSession()===original;}
    }catch(e){result.cleanupError=String(e);process.exitCode=1;}
    await p.deactivate('stop',{preserveDesktop:true});
    result.passed=!result.error&&!result.cleanupError&&Object.values(result.checks).every(Boolean);
    result.finishedAt=new Date().toISOString();
    await fs.writeFile(path.join(__dirname,'native-queue-result.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result));
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

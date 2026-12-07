// 使用 registry 原版宿主，验证新总包在停止旧 AUN 前被拒绝。
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict'),{execFileSync}=require('node:child_process');
const root=fs.mkdtempSync('/tmp/agent-bridge-legacy-guard-');
execFileSync('tar',['-xzf','/tmp/agent-bridge-release-previous/mu-agent-daemon-1.0.101.tgz','-C',root]);
fs.symlinkSync('/home/lihui/dev-lih/agent_bridge/node_modules',p.join(root,'package/node_modules'),'dir');
const {PluginManager}=require(p.join(root,'package/dist/src-ts/plugin-manager.js'));
const state=p.join(root,'state'),candidate=p.join(state,'downloads/agent-bridge-aun/1.0.105/node_modules/agent-bridge-aun');
fs.mkdirSync(p.dirname(candidate),{recursive:true});fs.symlinkSync('/tmp/agent-bridge-release-isolated-9f2ce7dc/node_modules/agent-bridge-aun',candidate,'dir');
const manager=new PluginManager({pluginsDir:p.join(root,'plugins'),stateDir:state,publisherResolver:async()=>undefined});
const instance={guard:true},record={id:'aun',version:'1.0.84',packageName:'agent-bridge-aun',status:'ready',capabilities:[],path:p.join(state,'npm/agent-bridge-aun/node_modules/agent-bridge-aun')};
manager.plugins.set('aun',{record,instance});let stops=0;manager.stop=async()=>{stops++;throw new Error('不应停止旧AUN');};
(async()=>{await assert.rejects(manager.upgradePackage('aun',undefined,'1.0.105'),/npm 包未声明 agentBridge.plugin/);assert.equal(stops,0);assert.equal(manager.get('aun').instance,instance);assert.equal(manager.get('aun').record.version,'1.0.84');await manager.logs.flush();const result={ok:true,oldCore:'mu-agent-daemon@1.0.101',oldPlugin:'agent-bridge-aun@1.0.84',candidate:'agent-bridge-aun@1.0.105',stopCalls:stops,oldInstancePreserved:true,boundaryOnly:true};fs.writeFileSync('/tmp/agent-bridge-release-legacy-guard.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));})().catch(e=>{console.error(e.stack);process.exitCode=1;});

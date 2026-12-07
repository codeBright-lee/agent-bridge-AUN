// 正式包真机补验：真实 npm 安装、旧托管 AUN 升级、启动失败回滚和重启选择。
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),p=require('node:path');
const {execFile}=require('node:child_process'),{promisify}=require('node:util'),{createHash}=require('node:crypto');
const exec=promisify(execFile),[validation,sourceCommit]=process.argv.slice(2);
assert.equal(process.platform,'win32');assert.match(sourceCommit,/^[a-f0-9]{40}$/);
const root=p.join(validation,'plugin-migration'),artifacts=p.join(validation,'artifacts');
const core=p.join(validation,'run-1/runtime/node_modules/agent-bridge-aun');
const state=p.join(root,'state'),plugins=p.join(root,'plugins');
const legacyPrefix=p.join(state,'npm/agent-bridge-aun'),newPrefix=p.join(state,'npm/agent-bridge-auncore');
const oldRoot=p.join(legacyPrefix,'node_modules/agent-bridge-aun'),newRoot=p.join(newPrefix,'node_modules/agent-bridge-auncore');
const npm=p.join(p.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
const {PluginManager}=require(p.join(core,'dist/src-ts/plugin-manager'));
const {VersionManager}=require(p.join(core,'dist/src-ts/version-manager'));
const json=f=>fs.readFile(f,'utf8').then(JSON.parse);
const report={sourceCommit,ok:false,startedAt:new Date().toISOString(),isolated:true};let manager;
async function install(prefix,filename){await exec(process.execPath,[npm,'install','--prefix',prefix,'--ignore-scripts','--no-audit','--no-fund','--install-strategy=nested',p.join(artifacts,filename)],{timeout:240000,maxBuffer:4*1024*1024,windowsHide:true});}
async function cache(candidate){const dest=p.join(state,'downloads/agent-bridge-auncore',candidate.version);await install(dest,candidate.filename);const sdk=p.join(dest,'node_modules/agent-bridge-auncore/node_modules/@agentunion/fastaun/scripts/patch-imapflow-external.mjs');await exec(process.execPath,[sdk],{timeout:30000,windowsHide:true});}
async function healthy(){const health=await manager.get('aun').instance.health();assert.equal(health.details.identityStorePath,p.join(root,'aun'));assert.equal(health.details.connected,false);assert.deepEqual(health.details.aids,[]);}
async function close(){if(manager?.get('aun')?.instance)await manager.stop('aun','reload');await manager?.logs.flush();}
async function discover(){
 const versions=new VersionManager({stateDir:state,npm:async()=>JSON.stringify('1.0.86')});
 manager=new PluginManager({pluginsDir:plugins,stateDir:state,versions,publisherResolver:async name=>{assert.equal(name,'agent-bridge-auncore');return 'm2lihui';}});
 await manager.discover();return manager.get('aun').record;
}
(async()=>{try{
 assert.equal(await fs.access(root).then(()=>true,()=>false),false,'补验目录必须全新');
 await fs.mkdir(plugins,{recursive:true});
 const candidate=(await json(p.join(artifacts,'candidates.json'))).find(x=>x.name==='agent-bridge-auncore');
 assert.equal('sha512-'+createHash('sha512').update(await fs.readFile(p.join(artifacts,candidate.filename))).digest('base64'),candidate.integrity);
 await install(legacyPrefix,'agent-bridge-aun-1.0.84.tgz');
 assert.equal((await json(p.join(oldRoot,'package.json'))).version,'1.0.84');
 await fs.mkdir(p.join(state,'aun'),{recursive:true});
 await fs.writeFile(p.join(state,'aun/config.json'),JSON.stringify({aun_path:p.join(root,'aun'),created_aids:[]}));
 let record=await discover();assert.equal(record.path,oldRoot);assert.equal(record.packageName,'agent-bridge-auncore');
 await manager.start('aun');assert.equal(manager.get('aun').instance.manifest.version,'1.0.84');await healthy();
 await cache(candidate);
 const load=manager.load.bind(manager);let fail=true;
 manager.load=async record=>{const instance=await load(record);if(record.path===newRoot&&fail){fail=false;const activate=instance.activate.bind(instance);instance.activate=async context=>{await activate(context);throw new Error('正式候选启动失败回滚探针');};}return instance;};
 await assert.rejects(manager.upgradePackage('aun',undefined,candidate.version),/正式候选启动失败回滚探针/);
 assert.equal(manager.get('aun').record.path,oldRoot);assert.equal(manager.get('aun').instance.manifest.version,'1.0.84');await healthy();
 assert.equal(await fs.access(newPrefix).then(()=>true,()=>false),false);report.rollbackVerified=true;
 await close();record=await discover();assert.equal(record.path,oldRoot);await manager.start('aun');await healthy();report.rollbackRediscovered=true;
 await cache(candidate);record=await manager.upgradePackage('aun',undefined,candidate.version);
 assert.equal(record.path,newRoot);assert.equal(record.packageName,candidate.name);assert.equal(record.version,candidate.version);
 assert.equal(manager.get('aun').instance.manifest.version,candidate.version);await healthy();report.upgradeVerified=true;
 await close();record=await discover();assert.equal(record.path,newRoot);await manager.start('aun');
 await healthy();assert.deepEqual(await fs.readdir(p.join(root,'aun/AIDs')).catch(e=>{if(e.code==='ENOENT')return [];throw e;}),[]);
 report.managerRecreatedSelectionVerified=true;
 report.offlineRegistryMetadata='发布前使用已验证的 m2lihui 提供者和候选版本，真实 npm 从固定 tarball 安装；没有模拟插件生命周期';
 report.candidate={name:candidate.name,version:candidate.version,integrity:candidate.integrity};report.ok=true;
}catch(error){report.error=error.stack;process.exitCode=1;}finally{
 try{await close();}catch(error){report.cleanupError=error.message;report.ok=false;process.exitCode=1;}
 report.finishedAt=new Date().toISOString();await fs.mkdir(root,{recursive:true});await fs.writeFile(p.join(root,'result.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}})().then(()=>process.exit(process.exitCode||0));

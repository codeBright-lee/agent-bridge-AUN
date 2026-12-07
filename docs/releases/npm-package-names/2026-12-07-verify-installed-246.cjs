// 核对 .246 实际安装文件与固定 tarball，并验证新版 SDK 官方补丁。
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict'),{execFileSync}=require('node:child_process'),{createHash}=require('node:crypto');
const validation=process.argv[2],artifacts=p.join(validation,'artifacts'),rows=JSON.parse(fs.readFileSync(p.join(artifacts,'candidates.json'))),report={ok:false,packages:[]};
(async()=>{for(const row of rows){
 const folder=p.join(validation,'unpacked-'+row.name);fs.mkdirSync(folder);execFileSync('tar.exe',['-xf',p.join(artifacts,row.filename),'-C',folder]);
 const base=p.join(folder,'package'),installed=p.join(validation,'run-1/runtime/node_modules',row.name);let count=0;
 function compare(relative=''){for(const d of fs.readdirSync(p.join(base,relative),{withFileTypes:true})){const rel=p.join(relative,d.name);if(d.isDirectory())compare(rel);else{assert.ok(fs.readFileSync(p.join(base,rel)).equals(fs.readFileSync(p.join(installed,rel))),rel);count++;}}}compare();assert.equal(count,row.files);
 const sdk=p.join(installed,'node_modules/@agentunion/fastaun');execFileSync(process.execPath,[p.join(sdk,'scripts/patch-imapflow-external.mjs')],{encoding:'utf8',windowsHide:true});
 const loader=p.join(installed,row.name==='agent-bridge-aun'?'plugins/aun/dist/src-ts/plugins/aun/sdk-loader.js':'dist/src-ts/plugins/aun/sdk-loader.js');
 const loaded=await require(loader).loadAunSdkPackage(sdk);assert.equal(loaded.VERSION,'0.5.47');
 if(row.name==='agent-bridge-aun'){const build=JSON.parse(fs.readFileSync(p.join(installed,'dist/src-ts/build-source.json')));assert.equal(build.commit,'9f2ce7dc3c01647d9c52746237a4f46f6eea7e9e');assert.equal(build.dirty,false);}
 report.packages.push({name:row.name,version:row.version,filesMatched:count,integrity:row.integrity,sdkVersion:loaded.VERSION,officialSdkPatchVerified:true});
}report.ok=true;report.verifiedAt=new Date().toISOString();fs.writeFileSync(p.join(validation,'installed-verification.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));})().catch(e=>{console.error(e.stack);process.exitCode=1;});

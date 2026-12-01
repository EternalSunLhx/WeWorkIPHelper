import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
// The build tool is JavaScript and is tested without importing application/runtime data.
// @ts-expect-error The deliberately standalone .mjs collector has no type declaration.
import {collectNotices} from '../scripts/collect-notices.mjs';

function fixture(t:TestContext){
 const root=mkdtempSync(join(tmpdir(),'wework-notices-test-'));
 t.after(()=>{const target=resolve(root);assert.ok(target.startsWith(resolve(tmpdir())+sep));assert.ok(target.includes('wework-notices-test-'));rmSync(target,{recursive:true,force:true})});
 const packages:Record<string,unknown>={'':{name:'synthetic-root',version:'1.0.0'}};
 const write=(path:string,value:string)=>{const target=join(root,path);mkdirSync(resolve(target,'..'),{recursive:true});writeFileSync(target,value);return target};
 const lock=()=>write('package-lock.json',JSON.stringify({lockfileVersion:3,packages}));
 const dependency=(path:string,name:string,dev=false)=>{packages[path]={version:'1.2.3',license:'MIT',...(dev?{dev:true}:{})};write(path+'/package.json',JSON.stringify({name,version:'1.2.3',license:'MIT'}))};
 return{root,packages,write,lock,dependency};
}

test('build notice collection preserves production root and bundled nested copyright files exactly, excluding dev and user data',t=>{
 const f=fixture(t);
 f.dependency('node_modules/production','production');
 f.write('node_modules/production/LICENSE','Copyright Synthetic Author\nMIT license fixture\n');
 f.write('node_modules/production/dist/compiled/vendor/NOTICE.txt','Vendor attribution\n');
 f.write('node_modules/production/COPYING.LESSER','LGPL license fixture\n');
 f.write('node_modules/production/third-party-licenses.txt','Bundled license fixture\n');
 f.write('node_modules/production/index.js','never copy executable package code');
 f.write('node_modules/production/data/LICENSE','synthetic private data must not be copied');
 f.dependency('node_modules/development','development',true);f.write('node_modules/development/LICENSE','development fixture');
 f.dependency('node_modules/production/node_modules/child','child');f.write('node_modules/production/node_modules/child/LICENCE.md','Nested production dependency\n');
 f.dependency('node_modules/production/node_modules/devchild','devchild',true);f.write('node_modules/production/node_modules/devchild/LICENSE','Nested development fixture');
 f.packages['node_modules/absent-optional']={version:'1.0.0',optional:true};f.lock();
 const result=collectNotices(f.root);
 assert.deepEqual(result.packages.map((item:{name:string})=>item.name),['production','child']);
 assert.equal(result.skipped.developmentPackages,2);assert.equal(result.skipped.notInstalledPackages,1);
 assert.equal(result.packages[0].name,'production');assert.equal(result.packages[0].version,'1.2.3');assert.equal(result.packages[0].declaredLicense,'MIT');
 assert.equal(result.packages[0].files.length,4);assert.equal(result.packages[1].files.length,1);
 for(const item of result.packages){for(const file of item.files){
  const original=readFileSync(join(f.root,file.sourcePath)),copied=readFileSync(join(f.root,'third-party-notices',file.path));
  assert.deepEqual(copied,original);assert.equal(file.sha256,createHash('sha256').update(original).digest('hex'));assert.equal(file.bytes,original.length);
  assert.ok(!file.path.includes('development'));assert.ok(!file.path.includes('data/LICENSE'));assert.ok(!file.path.endsWith('index.js'));assert.ok(!file.sourcePath.includes(f.root));
 }}
 const saved=JSON.parse(readFileSync(join(f.root,'third-party-notices/manifest.json'),'utf8'));assert.deepEqual(saved,result);
 assert.deepEqual(collectNotices(f.root),result,'Repeating a build yields the same notice manifest');
});

test('missing notice texts are explicitly identified rather than replaced with an invented project license',t=>{
 const f=fixture(t);f.dependency('node_modules/without-notice','without-notice');f.lock();
 const result=collectNotices(f.root);assert.equal(result.packages[0].noticeStatus,'not-found');assert.deepEqual(result.packages[0].files,[]);assert.equal(existsSync(join(f.root,'LICENSE')),false);
});

test('untrusted lock traversal is rejected before output and cannot read outside the project',t=>{
 const f=fixture(t);f.packages['../outside']={version:'1.0.0'};f.lock();
 assert.throws(()=>collectNotices(f.root),/Unexpected package-lock/);assert.equal(existsSync(join(f.root,'third-party-notices')),false);
});

test('symlinked packages, notices, and output paths are never followed',t=>{
 const f=fixture(t),outside=fixture(t);
 outside.write('package.json',JSON.stringify({name:'outside',version:'1.0.0'}));outside.write('LICENSE','outside synthetic sentinel');
 mkdirSync(join(f.root,'node_modules'),{recursive:true});
 try{symlinkSync(outside.root,join(f.root,'node_modules/linked'),process.platform==='win32'?'junction':'dir')}
 catch(error){if(process.platform==='win32'&&error instanceof Error&&['EPERM','EACCES'].includes(Reflect.get(error,'code'))){t.skip('Windows sandbox disallows symlinks; Linux CI runs this containment case');return}throw error}
 f.packages['node_modules/linked']={version:'1.0.0'};
 f.dependency('node_modules/regular','regular');
 symlinkSync(outside.root,join(f.root,'node_modules/regular/bundled'),process.platform==='win32'?'junction':'dir');
 f.write('node_modules/regular/LICENSE','regular license fixture');f.lock();
 const result=collectNotices(f.root);assert.equal(result.packages.length,1);assert.equal(result.packages[0].name,'regular');assert.equal(result.packages[0].files.length,1);assert.equal(result.skipped.symlinks,1);
 assert.equal(readFileSync(join(outside.root,'LICENSE'),'utf8'),'outside synthetic sentinel');
 const blocked=fixture(t);blocked.dependency('node_modules/regular','regular');blocked.write('node_modules/regular/LICENSE','license fixture');blocked.lock();
 symlinkSync(outside.root,join(blocked.root,'third-party-notices'),process.platform==='win32'?'junction':'dir');
 assert.throws(()=>collectNotices(blocked.root),/Notice output/);assert.equal(existsSync(join(outside.root,'manifest.json')),false);
 if(process.platform!=='win32'){
  const dangling=fixture(t);dangling.dependency('node_modules/regular','regular');dangling.write('node_modules/regular/LICENSE','license fixture');dangling.lock();
  mkdirSync(join(dangling.root,'third-party-notices'),{recursive:true});
  symlinkSync(join(outside.root,'must-not-be-created.json'),join(dangling.root,'third-party-notices/manifest.json'),'file');
  assert.throws(()=>collectNotices(dangling.root),/regular metadata/);assert.equal(existsSync(join(outside.root,'must-not-be-created.json')),false);
 }
});

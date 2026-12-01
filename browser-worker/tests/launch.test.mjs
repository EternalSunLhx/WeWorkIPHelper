import test from 'node:test';
import assert from 'node:assert/strict';
import {chromiumLaunchOptions,launchModeDetails} from '../src/launch.mjs';
import {BrowserManager} from '../src/manager.mjs';

test('Chromium sandbox configuration defaults enabled and accepts only explicit true or false strings',()=>{
 assert.equal(chromiumLaunchOptions({}).chromiumSandbox,true);
 assert.equal(chromiumLaunchOptions({CHROMIUM_SANDBOX:'true'}).chromiumSandbox,true);
 assert.equal(chromiumLaunchOptions({CHROMIUM_SANDBOX:'false'}).chromiumSandbox,false);
 for(const value of ['', 'TRUE', 'FALSE', 'true ', ' false', '0', '1', 'yes', null, true, false, 'credential-secret-fixture'])assert.throws(()=>chromiumLaunchOptions({CHROMIUM_SANDBOX:value}),error=>error.code==='INVALID_BROWSER_CONFIGURATION'&&!error.message.includes('credential-secret-fixture'));
});
test('invalid launch mode rejects manager construction before creating a browser or a session',()=>{
 let launches=0;
 assert.throws(()=>new BrowserManager({environment:{CHROMIUM_SANDBOX:'invalid'},launch:async()=>{launches++}}),{code:'INVALID_BROWSER_CONFIGURATION'});
 assert.equal(launches,0);
});
test('reported mode is the requested boolean and never a complete runtime sandbox verification',()=>{
 assert.deepEqual(launchModeDetails(true),{chromiumSandbox:true,mode:'sandbox-requested',runtimeSandboxVerified:false});
 assert.deepEqual(launchModeDetails(false),{chromiumSandbox:false,mode:'nas-compatibility',runtimeSandboxVerified:false});
});
test('a sandbox launch failure never retries with a disabled sandbox',async()=>{
 const attempts=[];const manager=new BrowserManager({environment:{},launch:async options=>{attempts.push(options.chromiumSandbox);throw new Error('synthetic sandbox launch failure')}});
 try{await assert.rejects(manager.create('a'.repeat(43)),{code:'BROWSER_START_FAILED'});assert.deepEqual(attempts,[true]);assert.equal(manager.active,null)}finally{await manager.stop()}
});

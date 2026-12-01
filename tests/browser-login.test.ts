import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {mkdtempSync,rmSync,readFileSync,writeFileSync,mkdirSync,lstatSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve,sep,basename} from "node:path";
import {NextRequest} from "next/server";
import {Store} from "../src/lib/store";
import {Engine} from "../src/lib/engine";
import {WecomClient} from "../src/lib/wecom";
import {AppError} from "../src/lib/errors";
import {csrfFor} from "../src/lib/crypto";
import {COOKIE_NAME} from "../src/lib/auth";
import {BrowserLoginManager,HttpBrowserWorker,isWorkerHttpError,loadOrCreateBrowserControlKey,validateWorkerOrigin,validateBrowserInput,type BrowserWorkerAdapter,type WorkerMetadata,type BrowserInput} from "../src/lib/browser-login";
import {GET as getRoute,POST as postRoute,DELETE as deleteRoute} from "../src/app/api/[...path]/route";

const CANDIDATE="wwrtx.sid=browser-fixture-sid; wwrtx.ltype=1; wwrtx.refid=browser-fixture-ref";
const JPEG=new Uint8Array([255,216,255,224,0,1,255,217]);
function gate<T>(){let release!:(value:T)=>void;const promise=new Promise<T>(resolve=>{release=resolve});return {promise,release}}
function rejected(code:string){return(error:unknown)=>error instanceof AppError&&error.code===code}
class FakeWorker implements BrowserWorkerAdapter{
 created:string[]=[];closed:string[]=[];inputs:BrowserInput[]=[];cookieCalls=0;screenshotCalls=0;
 candidate:string|null=null;
 createHook:((id:string)=>Promise<WorkerMetadata>)|null=null;
 screenshotHook:(()=>Promise<Uint8Array>)|null=null;
 inputHook:(()=>Promise<void>)|null=null;
 cookieHook:(()=>Promise<string|null>)|null=null;
 constructor(readonly now:()=>number){}
 async create(id:string):Promise<WorkerMetadata>{this.created.push(id);if(this.createHook)return this.createHook(id);return{id,width:1280,height:800,expiresAt:this.now()+15*60000,status:"active"}}
 async metadata(id:string):Promise<WorkerMetadata>{return{id,width:1280,height:800,expiresAt:this.now()+15*60000,status:"active"}}
 async screenshot(){this.screenshotCalls++;return this.screenshotHook?this.screenshotHook():JPEG}
 async input(_id:string,value:BrowserInput){this.inputs.push(value);if(this.inputHook)await this.inputHook()}
 async cookie(){this.cookieCalls++;return this.cookieHook?this.cookieHook():this.candidate}
 async close(id:string){this.closed.push(id)}
}
function fixture(t:TestContext,check:((cookie:string)=>Promise<{valid:boolean}>)=async()=>({valid:true})){
 const dir=mkdtempSync(join(tmpdir(),"wework-browser-test-"));
 const store=new Store(dir);store.finishSetup("test-only-password-hash");
 let clock=Date.now();const now=()=>clock;
 const token=store.createSession(clock);const otherToken=store.createSession(clock);
 const owner=store.session(token,clock)!.hash,otherOwner=store.session(otherToken,clock)!.hash;
 const worker=new FakeWorker(now);
 let checks=0;
 const engine=new Engine(store,{checkLogin:async cookie=>{checks++;return check(cookie)},detectPublicIPv4:async()=>"8.8.8.8",saveTrustedIps:async()=>{},syncApps:async()=>[],sendWebhook:async()=>{}});
 const manager=new BrowserLoginManager(store,engine,{worker,now,cleanupIntervalMs:0});
 t.after(async()=>{await manager.dispose();engine.stop();store.close();const path=resolve(dir);assert.ok(path.startsWith(resolve(tmpdir())+sep)&&basename(path).startsWith("wework-browser-test-"));rmSync(path,{recursive:true,force:true})});
 return{store,engine,manager,worker,owner,otherOwner,token,otherToken,dir,now,advance:(ms:number)=>{clock+=ms},checks:()=>checks};
}

test("browser login is disabled unless a worker is configured",async t=>{
 const f=fixture(t);const disabled=new BrowserLoginManager(f.store,f.engine,{worker:null,now:f.now,cleanupIntervalMs:0});
 assert.deepEqual(await disabled.status(f.owner),{available:false,active:null,notificationPending:false});
 await assert.rejects(disabled.create(f.owner),rejected("BROWSER_UNAVAILABLE"));await disabled.dispose();
});
test("one global browser is reserved, same-owner requests reuse it and another owner gets no ID",async t=>{
 const f=fixture(t);const one=await f.manager.create(f.owner);const again=await f.manager.create(f.owner);
 assert.equal(one.id,again.id);assert.equal(f.worker.created.length,1);
 await assert.rejects(f.manager.create(f.otherOwner),rejected("BROWSER_IN_USE"));
 assert.deepEqual(await f.manager.status(f.otherOwner),{available:true,active:null,notificationPending:false});
 assert.equal(JSON.stringify(one).includes(f.owner),false);assert.equal(JSON.stringify(one).includes("generation"),false);
});
test("parallel creates reserve the browser before awaiting the worker",async t=>{
 const f=fixture(t),ready=gate<WorkerMetadata>();f.worker.createHook=async()=>ready.promise;
 const pending=f.manager.create(f.owner);await new Promise<void>(resolve=>setImmediate(resolve));
 const again=await f.manager.create(f.owner);assert.equal(f.worker.created.length,1);assert.equal(again.status,"waiting");
 await assert.rejects(f.manager.create(f.otherOwner),rejected("BROWSER_IN_USE"));
 ready.release({id:f.worker.created[0],width:1280,height:800,status:"active",expiresAt:f.now()+60000});assert.equal((await pending).id,again.id);
});
test("worker create metadata cannot substitute another session ID or extend the app TTL",async t=>{
 const f=fixture(t);f.worker.createHook=async()=>({id:"A".repeat(43),width:1280,height:800,status:"active",expiresAt:f.now()+86400000});
 await assert.rejects(f.manager.create(f.owner),rejected("BROWSER_SERVICE_UNAVAILABLE"));
 assert.ok(f.worker.closed.includes(f.worker.created[0]));
 f.worker.createHook=async id=>({id,width:1280,height:800,status:"active",expiresAt:f.now()+86400000});
 const job=await f.manager.create(f.owner);assert.equal(job.expiresAt,f.now()+15*60000);
});
test("foreign owners cannot screenshot, control, poll or cancel a browser",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner);
 for(const operation of [()=>f.manager.screenshot(f.otherOwner,job.id),()=>f.manager.input(f.otherOwner,job.id,{kind:"key",key:"Enter"}),()=>f.manager.poll(f.otherOwner,job.id),()=>f.manager.cancel(f.otherOwner,job.id)])await assert.rejects(operation(),rejected("BROWSER_NOT_FOUND"));
 assert.equal(f.worker.cookieCalls,0);assert.equal(f.worker.inputs.length,0);assert.equal(f.worker.closed.length,0);
});
test("generation changes end an active browser before it can supply or save credentials",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner);f.worker.candidate=CANDIDATE;f.store.set("credential-generation","1");
 const result=await f.manager.poll(f.owner,job.id);assert.equal(result.status,"cancelled");assert.equal(f.checks(),0);assert.equal(f.store.secret("cookie"),"");
 await f.manager.dispose();assert.ok(f.worker.closed.includes(job.id));
});
test("expired browser jobs stop polling and close the worker",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner);f.advance(15*60000+1);
 const result=await f.manager.poll(f.owner,job.id);assert.equal(result.status,"expired");assert.equal(f.worker.cookieCalls,0);
 await f.manager.dispose();assert.ok(f.worker.closed.includes(job.id));
});
test("screenshots are discarded when the owner logs out during the request",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner),image=gate<Uint8Array>();f.worker.screenshotHook=async()=>image.promise;
 const pending=f.manager.screenshot(f.owner,job.id);f.store.revoke(f.token);image.release(JPEG);
 await assert.rejects(pending,rejected("UNAUTHENTICATED"));await f.manager.dispose();assert.ok(f.worker.closed.includes(job.id));
});
test("input responses are discarded if the credential generation changes while forwarding",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner),input=gate<void>();f.worker.inputHook=async()=>input.promise;
 const pending=f.manager.input(f.owner,job.id,{kind:"text",text:"synthetic SMS fixture"});f.store.set("credential-generation","1");input.release();
 await assert.rejects(pending,rejected("CREDENTIAL_CHANGED"));assert.equal(f.store.secret("cookie"),"");
});
test("a successful browser login uses the verified-import path and returns no Cookie",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner);f.worker.candidate=CANDIDATE;
 const result=await f.manager.poll(f.owner,job.id);
 assert.equal(result.status,"success");assert.equal(f.checks(),1);assert.equal(f.store.secret("cookie"),CANDIDATE);assert.equal(f.store.loginState().valid,true);
 assert.equal(f.store.get("credential-generation"),"1");assert.ok(f.worker.closed.includes(job.id));
 const json=JSON.stringify(result);for(const secret of [CANDIDATE,"browser-fixture-sid",f.owner,f.token])assert.ok(!json.includes(secret));
 assert.equal((await f.manager.status(f.owner)).active?.status,"success");
});
test("provisional Cookie rejected during phone verification stays waiting and preserves existing login",async t=>{
 const f=fixture(t,async()=>({valid:false}));f.store.setSecret("cookie","previous-verified-cookie");f.store.setLoginState(true);f.store.set("credential-generation","6");
 const before={cookie:f.store.get("secret:cookie"),state:f.store.get("login-state")};const job=await f.manager.create(f.owner);f.worker.candidate=CANDIDATE;
 const result=await f.manager.poll(f.owner,job.id);assert.equal(result.status,"waiting");assert.match(result.message,/手机号/);
 assert.equal(f.store.get("secret:cookie"),before.cookie);assert.equal(f.store.get("login-state"),before.state);assert.equal(f.store.get("credential-generation"),"6");
 assert.equal(f.worker.closed.length,0);
});
test("network or busy verification remains retryable without leaking the candidate",async t=>{
 const f=fixture(t,async()=>{throw new Error("private cookie="+CANDIDATE)}),job=await f.manager.create(f.owner);f.worker.candidate=CANDIDATE;
 const result=await f.manager.poll(f.owner,job.id);assert.equal(result.status,"waiting");assert.ok(!JSON.stringify(result).includes("browser-fixture-sid"));
 assert.equal(f.store.secret("cookie"),"");assert.equal(f.store.get("credential-generation"),null);
});
test("browser stages distinguish waiting for credentials from a rejected verified import",async t=>{
 const f=fixture(t,async()=>({valid:false})),job=await f.manager.create(f.owner);
 const waiting=await f.manager.poll(f.owner,job.id);assert.equal(waiting.stage,"awaiting_login");assert.equal(f.checks(),0);
 f.advance(2001);f.worker.candidate=CANDIDATE;
 const rejected=await f.manager.poll(f.owner,job.id);assert.equal(rejected.status,"waiting");assert.equal(rejected.stage,"verification_rejected");
 assert.equal(f.store.secret("cookie"),"");assert.equal(f.worker.closed.length,0);
 assert.ok(!JSON.stringify(rejected).includes("browser-fixture-sid"));
});
test("unavailable verification can recover in the same browser and logs no candidate or duplicate failure",async t=>{
 let valid=false;const f=fixture(t,async()=>{if(!valid)throw new Error("private "+CANDIDATE);return {valid:true}}),job=await f.manager.create(f.owner);
 f.worker.candidate=CANDIDATE;
 assert.equal((await f.manager.poll(f.owner,job.id)).stage,"verification_unavailable");f.advance(2001);
 assert.equal((await f.manager.poll(f.owner,job.id)).stage,"verification_unavailable");
 const failureLogs=f.store.logs().filter(x=>x.event==="browser.verification_unavailable");assert.equal(failureLogs.length,1);
 assert.ok(!JSON.stringify(failureLogs).includes("browser-fixture-sid"));
 valid=true;f.advance(2001);const saved=await f.manager.poll(f.owner,job.id);
 assert.equal(saved.stage,"saved");assert.equal(saved.status,"success");assert.equal(f.store.secret("cookie"),CANDIDATE);assert.equal(f.worker.created.length,1);assert.ok(f.worker.closed.includes(job.id));
});
test("an incomplete candidate is explained without being saved or closing its browser",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner);f.worker.candidate="wwrtx.sid=synthetic-only";
 const result=await f.manager.poll(f.owner,job.id);assert.equal(result.stage,"credential_invalid");assert.equal(result.status,"waiting");
 assert.equal(f.checks(),0);assert.equal(f.store.secret("cookie"),"");assert.equal(f.worker.closed.length,0);
});
test("an active background task is a busy verification stage, not another SMS request",async t=>{
 const ready=gate<{valid:boolean}>(),f=fixture(t,async()=>ready.promise),job=await f.manager.create(f.owner);
 f.worker.candidate=CANDIDATE;f.store.setSecret("cookie",CANDIDATE);
 const background=f.engine.loginCheck();await new Promise<void>(resolve=>setImmediate(resolve));
 const result=await f.manager.poll(f.owner,job.id);assert.equal(result.stage,"verification_busy");assert.equal(f.worker.closed.length,0);
 ready.release({valid:true});await background;f.advance(2001);
 assert.equal((await f.manager.poll(f.owner,job.id)).status,"success");
});
test("a browser import accepts verified GET compatibility and reaches saved success",async t=>{
 const methods:string[]=[];
 const client=new WecomClient({fetchImpl:(async(_url,init)=>{methods.push(init?.method||"GET");return new Response(JSON.stringify(init?.method==="POST"?{errCode:-3}:{result:{errCode:0},data:[]}))}) as typeof fetch});
 const f=fixture(t,cookie=>client.checkLogin(cookie)),job=await f.manager.create(f.owner);f.worker.candidate=CANDIDATE;
 const result=await f.manager.poll(f.owner,job.id);assert.equal(result.status,"success");assert.equal(result.stage,"saved");assert.deepEqual(methods,["POST","GET"]);
 assert.equal(f.store.loginState().valid,true);assert.equal(f.store.secret("cookie"),CANDIDATE);assert.ok(f.worker.closed.includes(job.id));
});
test("parallel polls perform only one verification and polling is bounded",async t=>{
 const ready=gate<{valid:boolean}>(),f=fixture(t,async()=>ready.promise),job=await f.manager.create(f.owner);f.worker.candidate=CANDIDATE;
 const pending=f.manager.poll(f.owner,job.id);await new Promise<void>(resolve=>setImmediate(resolve));
 const concurrent=await f.manager.poll(f.owner,job.id);assert.equal(concurrent.status,"waiting");assert.equal(concurrent.stage,"verifying");assert.equal(f.worker.cookieCalls,1);assert.equal(f.checks(),1);
 ready.release({valid:true});assert.equal((await pending).status,"success");
});
test("logout while the worker is returning credentials prevents verification and commit",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner),cookie=gate<string|null>();f.worker.cookieHook=async()=>cookie.promise;
 const pending=f.manager.poll(f.owner,job.id);f.store.revoke(f.token);cookie.release(CANDIDATE);
 await assert.rejects(pending,rejected("UNAUTHENTICATED"));assert.equal(f.checks(),0);assert.equal(f.store.secret("cookie"),"");
});
test("logout during remote verification prevents the verified import commit",async t=>{
 const verified=gate<{valid:boolean}>(),f=fixture(t,async()=>verified.promise),job=await f.manager.create(f.owner);f.worker.candidate=CANDIDATE;
 const pending=f.manager.poll(f.owner,job.id);await new Promise<void>(resolve=>setImmediate(resolve));f.store.revokeAll();verified.release({valid:true});
 await assert.rejects(pending,rejected("UNAUTHENTICATED"));assert.equal(f.store.secret("cookie"),"");assert.equal(f.store.get("credential-generation"),null);
});
test("cancelling while the browser starts closes a late-created worker",async t=>{
 const f=fixture(t),ready=gate<WorkerMetadata>();f.worker.createHook=async()=>ready.promise;
 const pending=f.manager.create(f.owner);await new Promise<void>(resolve=>setImmediate(resolve));
 const id=f.worker.created[0];await f.manager.cancel(f.owner,id);const closedBefore=f.worker.closed.length;
 ready.release({id,width:1280,height:800,status:"active",expiresAt:f.now()+60000});
 await assert.rejects(pending,rejected("BROWSER_ENDED"));assert.ok(f.worker.closed.length>closedBefore);
});
test("logout while the browser starts rejects the result and closes late worker resources",async t=>{
 const f=fixture(t),ready=gate<WorkerMetadata>();f.worker.createHook=async()=>ready.promise;
 const pending=f.manager.create(f.owner);await new Promise<void>(resolve=>setImmediate(resolve));const id=f.worker.created[0];
 f.store.revoke(f.token);ready.release({id,width:1280,height:800,status:"active",expiresAt:f.now()+60000});
 await assert.rejects(pending,rejected("UNAUTHENTICATED"));assert.ok(f.worker.closed.includes(id));assert.equal(f.store.secret("cookie"),"");
});
test("revoked owners are cleaned up without any further browser API request",async t=>{
 const f=fixture(t),closed=gate<void>();
 f.worker.close=async id=>{f.worker.closed.push(id);closed.release()};
 const automatic=new BrowserLoginManager(f.store,f.engine,{worker:f.worker,now:f.now,cleanupIntervalMs:5});
 const job=await automatic.create(f.owner);f.store.revoke(f.token);
 let timeout:ReturnType<typeof setTimeout>|undefined;
 try{await Promise.race([closed.promise,new Promise<void>((_resolve,reject)=>{timeout=setTimeout(()=>reject(new Error("cleanup did not run")),1000)})]);assert.ok(f.worker.closed.includes(job.id))}
 finally{if(timeout)clearTimeout(timeout);await automatic.dispose()}
});
test("completed browser metadata is bounded to sixteen jobs",async t=>{
 const f=fixture(t),ids:string[]=[];for(let i=0;i<20;i++){const job=await f.manager.create(f.owner);ids.push(job.id);await f.manager.cancel(f.owner,job.id)}
 await assert.rejects(f.manager.poll(f.owner,ids[0]),rejected("BROWSER_NOT_FOUND"));
 assert.equal((await f.manager.poll(f.owner,ids.at(-1)!)).status,"cancelled");
});
test("worker input validator rejects arbitrary CDP actions and out-of-range payloads",()=>{
 assert.deepEqual(validateBrowserInput({kind:"pointer",action:"down",x:1,y:2}),{kind:"pointer",action:"down",x:1,y:2});
 assert.deepEqual(validateBrowserInput({kind:"key",key:"Control+A"}),{kind:"key",key:"Control+A"});
 assert.deepEqual(validateBrowserInput({kind:"key",key:"Shift+Tab"}),{kind:"key",key:"Shift+Tab"});
 for(const value of [{kind:"navigate",url:"https://attacker.invalid"},{kind:"key",key:"Control+L"},{kind:"key",key:"F12"},{kind:"text",text:"x".repeat(1025)},{kind:"text",text:"x\0y"},{kind:"click",x:1280,y:0},{kind:"click",x:0,y:NaN},{kind:"pointer",action:"double",x:1,y:1},{kind:"scroll",deltaX:0,deltaY:1601},{kind:"scroll",deltaX:0.5,deltaY:0}])assert.throws(()=>validateBrowserInput(value));
});
test("worker URL accepts only a fixed configuration origin and internal plain HTTP",()=>{
 assert.equal(validateWorkerOrigin("http://office-weworkiphelper-browser:3001"),"http://office-weworkiphelper-browser:3001");
 assert.equal(validateWorkerOrigin("http://127.0.0.1:3001"),"http://127.0.0.1:3001");
 for(const value of ["http://192.168.1.2:3001","http://public.example:3001","https://example.test/path","https://user:pass@example.test","https://example.test/?key=x","https://example.test/#x","file:///tmp/key"])assert.throws(()=>validateWorkerOrigin(value));
});
test("control key is random, persistent, restrictive and never silently replaces an invalid key",t=>{
 const dir=mkdtempSync(join(tmpdir(),"wework-browser-key-"));t.after(()=>{const path=resolve(dir);assert.ok(path.startsWith(resolve(tmpdir())+sep)&&basename(path).startsWith("wework-browser-key-"));rmSync(path,{recursive:true,force:true})});
 const key=loadOrCreateBrowserControlKey(dir);assert.match(key,/^[A-Za-z0-9_-]{43}$/);assert.equal(loadOrCreateBrowserControlKey(dir),key);
 assert.equal(readFileSync(join(dir,"control.key"),"utf8"),key);
 if(process.platform!=="win32")assert.equal(lstatSync(join(dir,"control.key")).mode&0o777,0o600);
 writeFileSync(join(dir,"control.key"),"a".repeat(43));assert.throws(()=>loadOrCreateBrowserControlKey(dir));assert.equal(readFileSync(join(dir,"control.key"),"utf8"),"a".repeat(43));
});

const RPC_KEY="JHqa9wk6a7Os7DY6iK_n_54cDdV0ctYz5X1LaoCXwOw";
function responseJson(value:unknown,status=200){return new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json"}})}
test("HTTP worker sends only internal bearer credentials and never follows redirects",async()=>{
 const calls:Array<{url:string,init:RequestInit|undefined}>=[];
 const worker=new HttpBrowserWorker("http://office-weworkiphelper-browser:3001",RPC_KEY,async(url,init)=>{calls.push({url:String(url),init});return responseJson({id:"A".repeat(43),width:1280,height:800,expiresAt:Date.now()+60000,status:"active"})});
 await worker.create("A".repeat(43));assert.equal(calls.length,1);
 assert.equal(calls[0].url,"http://office-weworkiphelper-browser:3001/sessions");assert.equal(calls[0].init?.redirect,"error");
 const headers=new Headers(calls[0].init?.headers);assert.equal(headers.get("authorization"),"Bearer "+RPC_KEY);assert.equal(headers.has("origin"),false);assert.equal(headers.has("cookie"),false);
 assert.ok(!calls[0].url.includes(RPC_KEY));assert.equal(calls[0].init?.body,JSON.stringify({id:"A".repeat(43)}));
});
test("HTTP worker validates metadata ID and never exposes raw error bodies",async()=>{
 const bad=new HttpBrowserWorker("http://browser:3001",RPC_KEY,async()=>responseJson({id:"different",width:1280,height:800,expiresAt:Date.now()+60000,status:"active",cookie:CANDIDATE}));
 await assert.rejects(bad.create("A".repeat(43)),error=>error instanceof AppError&&!error.message.includes("browser-fixture"));
 const denied=new HttpBrowserWorker("http://browser:3001",RPC_KEY,async()=>new Response("private token="+RPC_KEY,{status:500}));
 await assert.rejects(denied.cookie("A".repeat(43)),error=>error instanceof Error&&!error.message.includes(RPC_KEY));
});
test("HTTP screenshot requires bounded JPEG bytes and cookie responses remain internal",async()=>{
 const good=new HttpBrowserWorker("http://browser:3001",RPC_KEY,async(url)=>String(url).endsWith("/cookie")?responseJson({cookie:CANDIDATE}):new Response(JPEG,{headers:{"Content-Type":"image/jpeg"}}));
 assert.deepEqual(Array.from(await good.screenshot("A".repeat(43))),Array.from(JPEG));assert.equal(await good.cookie("A".repeat(43)),CANDIDATE);
 for(const response of [new Response("<svg/>",{headers:{"Content-Type":"image/svg+xml"}}),new Response("not jpeg",{headers:{"Content-Type":"image/jpeg"}}),new Response(JPEG,{headers:{"Content-Type":"image/jpeg","Content-Length":String(2*1024*1024+1)}})]){
  const worker=new HttpBrowserWorker("http://browser:3001",RPC_KEY,async()=>response);await assert.rejects(worker.screenshot("A".repeat(43)));
 }
});
test("worker network failures do not propagate keys or Cookie in exception messages",async()=>{
 const worker=new HttpBrowserWorker("http://browser:3001",RPC_KEY,async()=>{throw new Error("private "+RPC_KEY+" "+CANDIDATE)});
 await assert.rejects(worker.cookie("A".repeat(43)),error=>error instanceof AppError&&!error.message.includes(RPC_KEY)&&!error.message.includes("browser-fixture"));
});
test("worker HTTP error brands survive separate Next instrumentation and route prototypes",async t=>{
 const crossError=async(status:number)=>{
  const rpc=new HttpBrowserWorker("http://browser:3001",RPC_KEY,async()=>responseJson({error:"private worker response"},status));
  let failure:unknown;try{await rpc.cookie("A".repeat(43))}catch(error){failure=error}
  assert.ok(failure instanceof Error);Object.setPrototypeOf(failure,Error.prototype);assert.equal(isWorkerHttpError(failure),true);
  assert.equal(isWorkerHttpError(JSON.parse(JSON.stringify(failure))),false);return failure;
 };
 const busy=await crossError(409),missing=await crossError(404),f=fixture(t);
 f.worker.createHook=async()=>{throw busy};await assert.rejects(f.manager.create(f.owner),rejected("BROWSER_IN_USE"));
 f.worker.createHook=null;const job=await f.manager.create(f.owner);f.worker.cookieHook=async()=>{throw missing};
 assert.equal((await f.manager.poll(f.owner,job.id)).status,"expired");
 assert.ok(f.worker.closed.includes(job.id));
});
test("browser API requires management authentication, Origin and CSRF",async t=>{
 const f=fixture(t);
 const globals=globalThis as unknown as {weworkRuntime?:{store:Store,engine:Engine},__weworkBrowserManagers?:WeakMap<Store,BrowserLoginManager>};
 const oldRuntime=globals.weworkRuntime,oldManagers=globals.__weworkBrowserManagers,oldOrigin=process.env.APP_ORIGIN;
 globals.weworkRuntime={store:f.store,engine:f.engine};globals.__weworkBrowserManagers=new WeakMap([[f.store,f.manager]]);process.env.APP_ORIGIN="https://helper.example.test";
 t.after(()=>{globals.weworkRuntime=oldRuntime;globals.__weworkBrowserManagers=oldManagers;if(oldOrigin===undefined)delete process.env.APP_ORIGIN;else process.env.APP_ORIGIN=oldOrigin});
 const call=async(path:string,method:string,token?:string,csrf?:string,data?:unknown,origin="https://helper.example.test")=>{
  const headers:Record<string,string>={host:"helper.example.test",origin};if(token)headers.cookie=COOKIE_NAME+"="+token;if(csrf)headers["x-csrf-token"]=csrf;if(data!==undefined)headers["Content-Type"]="application/json";
  const req=new NextRequest("https://helper.example.test/api/"+path,{method,headers,body:data===undefined?undefined:JSON.stringify(data)});
  return(method==="GET"?getRoute:method==="DELETE"?deleteRoute:postRoute)(req,{params:Promise.resolve({path:path.split("/")})});
 };
 for(const path of ["browser-login","browser-login/unknown/screenshot"])assert.equal((await call(path,"GET")).status,401);
 assert.equal((await call("browser-login","POST",f.token)).status,403);
 const csrf=csrfFor(f.store.key,f.token);
 assert.equal((await call("browser-login","POST",f.token,csrf,undefined,"https://attacker.invalid")).status,403);
 const created=await call("browser-login","POST",f.token,csrf);assert.equal(created.status,200);const job=await created.json();
 assert.equal((await call("browser-login/"+job.id+"/screenshot","GET",f.otherToken)).status,404);
 const image=await call("browser-login/"+job.id+"/screenshot","GET",f.token);assert.equal(image.status,200);assert.equal(image.headers.get("content-type"),"image/jpeg");assert.match(image.headers.get("cache-control")!,/no-store/);
 assert.equal((await call("browser-login/"+job.id+"/input","POST",f.token,csrf,{kind:"navigate",url:"https://attacker.invalid"})).status,400);
 assert.equal((await call("browser-login/"+job.id+"/cookie","GET",f.token)).status,404);
});

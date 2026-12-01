import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve,sep,basename} from "node:path";
import {Store} from "../src/lib/store";
import {Engine} from "../src/lib/engine";
import {AppError} from "../src/lib/errors";
import {BrowserLoginManager,HttpBrowserWorker,type BrowserWorkerAdapter,type WorkerMetadata,type WorkerLoginState} from "../src/lib/browser-login";

const COOKIE="wwrtx.sid=synthetic-qr-session; wwrtx.ltype=1; wwrtx.refid=synthetic-qr-ref";
const WEBHOOK="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=synthetic-notification-target";
const KEY="JHqa9wk6a7Os7DY6iK_n_54cDdV0ctYz5X1LaoCXwOw";
const PNG=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
function gate<T>(){let release!:(value:T)=>void;const promise=new Promise<T>(resolve=>{release=resolve});return {promise,release}}
function rejected(code:string){return (value:unknown)=>value instanceof AppError&&value.code===code}
class QrWorker implements BrowserWorkerAdapter{
 created:string[]=[];closed:string[]=[];cookieCalls=0;refreshCalls=0;stateCalls=0;qrCalls=0;candidate:string|null=null;
 state:WorkerLoginState={phase:"qr",qrAgeMs:0,expired:false};
 cookieHook:(()=>Promise<string|null>)|null=null;
 stateHook:(()=>Promise<WorkerLoginState>)|null=null;
 qrHook:(()=>Promise<Uint8Array>)|null=null;
 refreshHook:(()=>Promise<WorkerLoginState>)|null=null;
 createHook:((id:string)=>Promise<WorkerMetadata>)|null=null;
 constructor(private readonly now:()=>number){}
 async create(id:string):Promise<WorkerMetadata>{this.created.push(id);return this.createHook?this.createHook(id):{id,width:1280,height:800,status:"active",expiresAt:this.now()+15*60_000}}
 async metadata(id:string):Promise<WorkerMetadata>{return {id,width:1280,height:800,status:"active",expiresAt:this.now()+15*60_000}}
 async screenshot(){return new Uint8Array([255,216,255,217])}
 async input(){}
 async cookie(){this.cookieCalls++;return this.cookieHook?this.cookieHook():this.candidate}
 async close(id:string){this.closed.push(id)}
 async loginState(){this.stateCalls++;return this.stateHook?this.stateHook():{...this.state}}
 async qrcode(){this.qrCalls++;return this.qrHook?this.qrHook():PNG}
 async refreshQr(){this.refreshCalls++;if(this.refreshHook)return this.refreshHook();this.state={phase:"qr",qrAgeMs:0,expired:false};return {...this.state}}
}
function fixture(t:TestContext,check:(cookie:string)=>Promise<{valid:boolean}>=async()=>({valid:true})){
 const directory=mkdtempSync(join(tmpdir(),"wework-browser-notify-")),store=new Store(directory);store.finishSetup("synthetic-password-hash");
 let clock=Date.now(),checks=0;const now=()=>clock,token=store.createSession(clock),owner=store.session(token,clock)!.hash;
 const worker=new QrWorker(now),engine=new Engine(store,{checkLogin:async value=>{checks++;return check(value)},detectPublicIPv4:async()=>"8.8.8.8",saveTrustedIps:async()=>{},syncApps:async()=>[],sendWebhook:async()=>{}});
 const manager=new BrowserLoginManager(store,engine,{worker,now,cleanupIntervalMs:0});
 t.after(async()=>{await manager.dispose();engine.stop();store.close();const path=resolve(directory);assert.ok(path.startsWith(resolve(tmpdir())+sep)&&basename(path).startsWith("wework-browser-notify-"));rmSync(path,{recursive:true,force:true})});
 const enable=()=>{store.setSettings({...store.settings(),qrNotificationEnabled:true,webhookEnabled:true});store.setSecret("webhookUrl",WEBHOOK)};
 return {store,engine,worker,manager,owner,token,now,enable,advance:(ms:number)=>{clock+=ms},checks:()=>checks};
}

test("background QR requires explicit notification and official fixed webhook configuration",async t=>{
 const f=fixture(t);await assert.rejects(f.manager.createNotification(),rejected("NOTIFICATION_DISABLED"));
 f.store.setSettings({...f.store.settings(),qrNotificationEnabled:true});await assert.rejects(f.manager.createNotification(),rejected("NOTIFICATION_DISABLED"));
 f.enable();f.store.setSecret("webhookUrl","https://example.invalid/collect?key=synthetic-target");await assert.rejects(f.manager.createNotification(),rejected("NOTIFICATION_DISABLED"));
 assert.equal(f.worker.created.length,0);
 f.enable();f.store.setSecret("cookie",COOKIE);f.store.setLoginState(true);await assert.rejects(f.manager.createNotification(),rejected("CREDENTIAL_VALID"));
 assert.equal(f.worker.created.length,0);
});
test("notification jobs share one browser but reveal only a pending flag to normal status",async t=>{
 const f=fixture(t);f.enable();const job=await f.manager.createNotification(),again=await f.manager.createNotification();
 assert.equal(job.id,again.id);assert.equal(f.worker.created.length,1);
 assert.deepEqual(await f.manager.status(f.owner),{available:true,active:null,notificationPending:true});
 for(const action of [()=>f.manager.screenshot(f.owner,job.id),()=>f.manager.poll(f.owner,job.id),()=>f.manager.cancel(f.owner,job.id)])await assert.rejects(action(),rejected("BROWSER_NOT_FOUND"));
 assert.ok(!JSON.stringify(job).includes("notification:"));assert.ok(!JSON.stringify(job).includes("synthetic-notification-target"));
});
test("parallel background creates reserve before contacting the worker",async t=>{
 const f=fixture(t);f.enable();const started=gate<WorkerMetadata>();f.worker.createHook=async()=>started.promise;
 const pending=f.manager.createNotification();await new Promise<void>(resolve=>setImmediate(resolve));const second=await f.manager.createNotification();
 assert.equal(f.worker.created.length,1);started.release({id:second.id,width:1280,height:800,status:"active",expiresAt:f.now()+60000});
 assert.equal((await pending).id,second.id);
});
test("an existing manual job is never replaced by a background notification",async t=>{
 const f=fixture(t);f.enable();const manual=await f.manager.create(f.owner);await assert.rejects(f.manager.createNotification(),rejected("BROWSER_IN_USE"));
 assert.equal((await f.manager.status(f.owner)).active?.id,manual.id);assert.equal(f.worker.created.length,1);assert.equal(f.worker.closed.length,0);
});
test("a real administrator adopts the exact notification browser and SMS context",async t=>{
 const f=fixture(t);f.enable();const background=await f.manager.createNotification();f.worker.state={phase:"verification",qrAgeMs:null,expired:false};
 const manual=await f.manager.create(f.owner);assert.equal(manual.id,background.id);assert.equal(f.worker.created.length,1);assert.equal(f.worker.refreshCalls,0);
 assert.equal((await f.manager.status(f.owner)).notificationPending,false);
 for(const action of [()=>f.manager.pollNotification(background.id),()=>f.manager.notificationState(background.id),()=>f.manager.notificationQr(background.id),()=>f.manager.refreshNotificationQr(background.id),()=>f.manager.cancelNotification(background.id)])await assert.rejects(action(),rejected("BROWSER_NOT_FOUND"));
 assert.equal(f.worker.closed.length,0);f.worker.candidate=COOKIE;assert.equal((await f.manager.poll(f.owner,manual.id)).status,"success");
});
test("late background cookies cannot verify, overwrite or close a taken-over browser",async t=>{
 const f=fixture(t);f.enable();const job=await f.manager.createNotification(),cookie=gate<string|null>();f.worker.cookieHook=async()=>cookie.promise;
 const pending=f.manager.pollNotification(job.id);await new Promise<void>(resolve=>setImmediate(resolve));await f.manager.create(f.owner);cookie.release(COOKIE);
 await assert.rejects(pending,rejected("BROWSER_NOT_FOUND"));assert.equal(f.checks(),0);assert.equal(f.store.secret("cookie"),"");assert.equal(f.worker.closed.length,0);
 assert.equal((await f.manager.status(f.owner)).active?.status,"waiting");
});
test("takeover during verification prevents the old background actor from committing",async t=>{
 const result=gate<{valid:boolean}>(),f=fixture(t,async()=>result.promise);f.enable();const job=await f.manager.createNotification();f.worker.candidate=COOKIE;
 const pending=f.manager.pollNotification(job.id);await new Promise<void>(resolve=>setImmediate(resolve));await f.manager.create(f.owner);result.release({valid:true});
 await assert.rejects(pending,rejected("BROWSER_NOT_FOUND"));assert.equal(f.store.secret("cookie"),"");assert.equal(f.worker.closed.length,0);
 f.advance(2001);assert.equal((await f.manager.poll(f.owner,job.id)).status,"success");
});
test("takeover waits for an already sent refresh and old response cannot close it",async t=>{
 const f=fixture(t);f.enable();const job=await f.manager.createNotification(),refreshed=gate<WorkerLoginState>();f.worker.refreshHook=async()=>refreshed.promise;
 const oldRefresh=f.manager.refreshNotificationQr(job.id);await new Promise<void>(resolve=>setImmediate(resolve));let adopted=false;
 const takeover=f.manager.create(f.owner).then(value=>{adopted=true;return value});await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(adopted,false);
 await assert.rejects(f.manager.input(f.owner,job.id,{kind:"key",key:"Enter"}),rejected("BROWSER_BUSY"));
 refreshed.release({phase:"qr",qrAgeMs:0,expired:false});await assert.rejects(oldRefresh,rejected("BROWSER_NOT_FOUND"));assert.equal((await takeover).id,job.id);assert.equal(f.worker.closed.length,0);
});
test("a notification startup can be taken over without abandoning the eventual worker",async t=>{
 const f=fixture(t);f.enable();const ready=gate<WorkerMetadata>();f.worker.createHook=async()=>ready.promise;const pending=f.manager.createNotification();
 await new Promise<void>(resolve=>setImmediate(resolve));const manual=await f.manager.create(f.owner);ready.release({id:manual.id,width:1280,height:800,status:"active",expiresAt:f.now()+60000});
 await assert.rejects(pending,rejected("BROWSER_NOT_FOUND"));f.worker.candidate=COOKIE;assert.equal((await f.manager.poll(f.owner,manual.id)).status,"success");
});
test("a failed taken-over startup ends cleanly rather than leaving an unusable waiting job",async t=>{
 const f=fixture(t);f.enable();const ready=gate<WorkerMetadata>();f.worker.createHook=async()=>ready.promise.then(()=>{throw new Error("synthetic worker startup failure")});
 const pending=f.manager.createNotification();await new Promise<void>(resolve=>setImmediate(resolve));const manual=await f.manager.create(f.owner);
 ready.release({id:manual.id,width:1280,height:800,status:"active",expiresAt:f.now()+60000});await assert.rejects(pending,rejected("BROWSER_NOT_FOUND"));
 assert.equal((await f.manager.status(f.owner)).active?.status,"cancelled");assert.ok(f.worker.closed.includes(manual.id));
});
test("late QR images and phase reads are discarded after target changes or takeover",async t=>{
 const f=fixture(t);f.enable();const job=await f.manager.createNotification(),image=gate<Uint8Array>();f.worker.qrHook=async()=>image.promise;
 const oldImage=f.manager.notificationQr(job.id);await new Promise<void>(resolve=>setImmediate(resolve));f.store.setSecret("webhookUrl",WEBHOOK+"-changed");image.release(PNG);
 await assert.rejects(oldImage,rejected("NOTIFICATION_DISABLED"));assert.ok(f.worker.closed.includes(job.id));
 const next=await f.manager.createNotification(),state=gate<WorkerLoginState>();f.worker.stateHook=async()=>state.promise;
 const oldRefresh=f.manager.refreshNotificationQr(next.id);await new Promise<void>(resolve=>setImmediate(resolve));const manual=f.manager.create(f.owner);
 state.release({phase:"qr",qrAgeMs:5*60000,expired:true});await assert.rejects(oldRefresh,rejected("BROWSER_NOT_FOUND"));assert.equal((await manual).id,next.id);assert.equal(f.worker.refreshCalls,0);
});
test("webhook changes and disabling notifications cancel background jobs without saving",async t=>{
 for(const change of [(store:Store)=>store.setSettings({...store.settings(),qrNotificationEnabled:false}),(store:Store)=>store.setSecret("webhookUrl",WEBHOOK+"-changed")]){
  const f=fixture(t);f.enable();const job=await f.manager.createNotification();f.worker.candidate=COOKIE;change(f.store);
  await assert.rejects(f.manager.pollNotification(job.id),rejected("NOTIFICATION_DISABLED"));assert.equal(f.store.secret("cookie"),"");assert.equal(f.checks(),0);
  assert.ok(f.worker.closed.includes(job.id));
 }
});
test("configuration changes during candidate verification cannot commit",async t=>{
 const result=gate<{valid:boolean}>(),f=fixture(t,async()=>result.promise);f.enable();const job=await f.manager.createNotification();f.worker.candidate=COOKIE;
 const pending=f.manager.pollNotification(job.id);await new Promise<void>(resolve=>setImmediate(resolve));f.store.setSecret("webhookUrl",WEBHOOK+"-changed");result.release({valid:true});
 await assert.rejects(pending,rejected("NOTIFICATION_DISABLED"));assert.equal(f.store.secret("cookie"),"");assert.ok(f.worker.closed.includes(job.id));
});
test("background login follows the same verified encrypted import and returns no candidate",async t=>{
 const f=fixture(t);f.enable();const job=await f.manager.createNotification();f.worker.candidate=COOKIE;
 const success=await f.manager.pollNotification(job.id);assert.equal(success.status,"success");assert.equal(f.store.secret("cookie"),COOKIE);assert.equal(f.store.loginState().valid,true);
 assert.equal(f.store.get("credential-generation"),"1");assert.ok(!f.store.get("secret:cookie")!.includes("synthetic-qr-session"));
 assert.ok(!JSON.stringify(success).includes("synthetic-qr-session"));assert.ok(f.worker.closed.includes(job.id));
});
test("failed background verification preserves existing credentials and browser context",async t=>{
 const f=fixture(t,async()=>({valid:false}));f.enable();f.store.setSecret("cookie","previous-encrypted-cookie");f.store.setLoginState(false);const before=f.store.get("secret:cookie"),job=await f.manager.createNotification();f.worker.candidate=COOKIE;
 assert.equal((await f.manager.pollNotification(job.id)).stage,"verification_rejected");assert.equal(f.store.get("secret:cookie"),before);assert.equal(f.store.loginState().valid,false);assert.equal(f.worker.closed.length,0);
});
test("background jobs stop on generation changes, newly valid credentials or absolute TTL",async t=>{
 const f=fixture(t);f.enable();const one=await f.manager.createNotification();f.store.set("credential-generation","1");assert.equal((await f.manager.pollNotification(one.id)).status,"cancelled");
 const two=await f.manager.createNotification();f.store.setSecret("cookie",COOKIE);f.store.setLoginState(true);assert.equal((await f.manager.pollNotification(two.id)).status,"cancelled");
 f.store.setLoginState(false);const three=await f.manager.createNotification();f.advance(15*60000+1);assert.equal((await f.manager.pollNotification(three.id)).status,"expired");
 assert.equal(f.worker.cookieCalls,0);
});
test("QR refresh never touches phone verification or extends the browser TTL",async t=>{
 const f=fixture(t);f.enable();const job=await f.manager.createNotification();
 for(const phase of ["verification","unknown","authenticated"] as const){f.worker.state={phase,qrAgeMs:5*60000,expired:true};await assert.rejects(f.manager.refreshNotificationQr(job.id),rejected("BROWSER_QR_UNAVAILABLE"));await assert.rejects(f.manager.notificationQr(job.id),rejected("BROWSER_QR_UNAVAILABLE"))}
 assert.equal(f.worker.refreshCalls,0);assert.equal(f.worker.qrCalls,0);
 f.worker.state={phase:"qr",qrAgeMs:5*60000,expired:true};await f.manager.refreshNotificationQr(job.id);assert.deepEqual(await f.manager.notificationQr(job.id),PNG);
 assert.equal(f.worker.refreshCalls,1);assert.equal((await f.manager.createNotification()).expiresAt,job.expiresAt);
});
test("manual polling refreshes only an old QR when no complete candidate exists",async t=>{
 const f=fixture(t),job=await f.manager.create(f.owner);f.worker.state={phase:"qr",qrAgeMs:4*60000-1,expired:false};await f.manager.poll(f.owner,job.id);assert.equal(f.worker.refreshCalls,0);
 f.advance(2001);f.worker.state={phase:"qr",qrAgeMs:4*60000,expired:false};await f.manager.poll(f.owner,job.id);assert.equal(f.worker.refreshCalls,1);
 for(const phase of ["verification","unknown","authenticated"] as const){f.advance(2001);f.worker.state={phase,qrAgeMs:5*60000,expired:true};await f.manager.poll(f.owner,job.id)}
 assert.equal(f.worker.refreshCalls,1);assert.equal((await f.manager.status(f.owner)).active?.expiresAt,job.expiresAt);
});
test("worker state and refresh protocol are fixed and strictly validated",async()=>{
 const id="A".repeat(43),calls:Array<{url:string;init?:RequestInit}>=[],state:WorkerLoginState={phase:"qr",qrAgeMs:10,expired:false};
 const worker=new HttpBrowserWorker("http://browser:3001",KEY,async(url,init)=>{calls.push({url:String(url),init});return new Response(JSON.stringify(state),{headers:{"Content-Type":"application/json; charset=utf-8"}})});
 assert.deepEqual(await worker.loginState(id),state);assert.deepEqual(await worker.refreshQr(id),state);
 assert.equal(calls[0].url,"http://browser:3001/sessions/"+id+"/login-state");assert.equal(calls[1].url,"http://browser:3001/sessions/"+id+"/refresh-qr");assert.equal(calls[1].init?.method,"POST");assert.equal(calls[1].init?.body,"{}");assert.equal(calls[1].init?.redirect,"error");
 for(const value of [{...state,phase:"login"},{...state,qrAgeMs:-1},{...state,qrAgeMs:1.2},{...state,qrAgeMs:Number.MAX_SAFE_INTEGER+1},{...state,expired:1},{...state,extra:COOKIE},[],{phase:"qr"}]){
  const bad=new HttpBrowserWorker("http://browser:3001",KEY,async()=>new Response(JSON.stringify(value),{headers:{"Content-Type":"application/json"}}));await assert.rejects(bad.loginState(id),rejected("BROWSER_SERVICE_UNAVAILABLE"));
 }
 const mime=new HttpBrowserWorker("http://browser:3001",KEY,async()=>new Response(JSON.stringify(state),{headers:{"Content-Type":"application/jsonx"}}));await assert.rejects(mime.loginState(id),rejected("BROWSER_SERVICE_UNAVAILABLE"));
});
test("worker QR protocol accepts only bounded PNG images, never page JPEG or HTML",async()=>{
 const id="A".repeat(43),good=new HttpBrowserWorker("http://browser:3001",KEY,async()=>new Response(PNG,{headers:{"Content-Type":"image/png"}}));assert.deepEqual(Buffer.from(await good.qrcode(id)),PNG);
 const oversized=Buffer.alloc(512*1024+1),dimensions=Buffer.from(PNG);dimensions.writeUInt32BE(100000,16);
 for(const response of [new Response(PNG,{headers:{"Content-Type":"image/jpeg"}}),new Response("<html>private</html>",{headers:{"Content-Type":"image/png"}}),new Response(PNG,{headers:{"Content-Type":"image/png","Content-Length":String(512*1024+1)}}),new Response(oversized,{headers:{"Content-Type":"image/png"}}),new Response(dimensions,{headers:{"Content-Type":"image/png"}})]){
  const worker=new HttpBrowserWorker("http://browser:3001",KEY,async()=>response);await assert.rejects(worker.qrcode(id),rejected("BROWSER_SERVICE_UNAVAILABLE"));
 }
});

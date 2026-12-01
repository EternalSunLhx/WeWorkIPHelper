import assert from "node:assert/strict";
import test,{type TestContext} from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve,sep} from "node:path";
import {Store} from "../src/lib/store";
import {LoginQrNotifications} from "../src/lib/login-qr-notifications";
import {AppError} from "../src/lib/errors";
import {BrowserLoginManager,type BrowserLoginPublic,type WorkerLoginState,type BrowserWorkerAdapter} from "../src/lib/browser-login";
import {Engine} from "../src/lib/engine";

const WEBHOOK="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=notification-fixture-key";
const PNG=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZgAAAABJRU5ErkJggg==","base64");
function fixture(t:TestContext){
 const dir=mkdtempSync(join(tmpdir(),"wework-qr-notice-test-")),store=new Store(dir);
 store.finishSetup("fixture-password-hash");store.setSecret("cookie","expired-fixture-cookie");store.setLoginState(false);
 store.setSecret("webhookUrl",WEBHOOK);store.setSettings({...store.settings(),webhookEnabled:true,qrNotificationEnabled:true});
 let now=1_000_000;
 const calls={creates:0,polls:0,refreshes:0,cancels:0,images:[] as Array<{url:string,image:Uint8Array}>,notices:[] as string[]};
 const qr:WorkerLoginState={phase:"qr",qrAgeMs:0,expired:false};
 let current:BrowserLoginPublic|null=null,image=PNG;
 let pollOverride:(()=>Promise<BrowserLoginPublic>)|null=null;
 let imageOverride:(()=>Promise<Uint8Array>)|null=null;
 let sendFails=false;
 const browser:Pick<BrowserLoginManager,"available"|"createNotification"|"pollNotification"|"notificationState"|"notificationQr"|"refreshNotificationQr"|"cancelNotification">={
  available:true,
  createNotification:async()=>{calls.creates++;return current={id:"a".repeat(43),status:"waiting",stage:"awaiting_login",width:1280,height:800,expiresAt:now+900_000,message:"fixture"}},
  pollNotification:async()=>{calls.polls++;if(pollOverride)return pollOverride();return current!},
  notificationState:async()=>({...qr}),
  notificationQr:async()=>imageOverride?imageOverride():image,
  refreshNotificationQr:async()=>{calls.refreshes++;qr.qrAgeMs=0;qr.expired=false;image=Buffer.concat([PNG,Buffer.from([calls.refreshes])]);return {...qr}},
  cancelNotification:async()=>{calls.cancels++;return {ok:true}},
 };
 const controller=new LoginQrNotifications(store,{notify:async message=>{calls.notices.push(message)}},browser,{now:()=>now,sendImage:async(url,bytes)=>{if(sendFails)throw new Error("network error with private credential");calls.images.push({url,image:new Uint8Array(bytes)})}});
 t.after(async()=>{await controller.stop();store.close();const target=resolve(dir);assert.ok(target.startsWith(resolve(tmpdir())+sep)&&target.includes("wework-qr-notice-test-"));rmSync(target,{recursive:true,force:true})});
 return {store,calls,qr,browser,controller,advance:(ms:number)=>{now+=ms},setPoll:(fn:()=>Promise<BrowserLoginPublic>)=>{pollOverride=fn},setImage:(fn:()=>Promise<Uint8Array>)=>{imageOverride=fn},setSendFails:(value:boolean)=>{sendFails=value},job:()=>current!};
}

test("QR notifications are opt-in, require confirmed expired credentials and use only the saved Webhook",async t=>{
 const f=fixture(t);f.store.setSettings({...f.store.settings(),qrNotificationEnabled:false});await f.controller.tick();assert.equal(f.calls.creates,0);
 f.store.setSettings({...f.store.settings(),qrNotificationEnabled:true});f.store.setLoginState(null);await f.controller.tick();assert.equal(f.calls.creates,0);
 f.store.setLoginState(true);await f.controller.tick();assert.equal(f.calls.creates,0);
 f.store.setLoginState(false);await f.controller.tick();assert.equal(f.calls.creates,1);assert.equal(f.calls.images.length,1);assert.equal(f.calls.images[0].url,WEBHOOK);
 assert.equal(f.controller.status().phase,"waiting");assert.equal(f.controller.status().lastSentAt,1_000_000);
 assert.ok(!JSON.stringify(f.controller.status()).includes("notification-fixture-key"));
});

test("unchanged QR is not reposted; four-minute age refreshes and posts the new image",async t=>{
 const f=fixture(t);await f.controller.tick();await f.controller.tick();assert.equal(f.calls.images.length,1);
 f.advance(240_000);f.qr.qrAgeMs=240_000;await f.controller.tick();assert.equal(f.calls.refreshes,1);assert.equal(f.calls.images.length,2);
 assert.notDeepEqual(f.calls.images[0].image,f.calls.images[1].image);
});

test("notification metadata reflects saved settings immediately even before the next scheduler tick",t=>{
 const f=fixture(t);f.store.setSettings({...f.store.settings(),qrNotificationEnabled:false});assert.equal(f.controller.status().enabled,false);
 f.store.setSettings({...f.store.settings(),qrNotificationEnabled:true});assert.equal(f.controller.status().enabled,true);assert.ok(!f.controller.status().message.includes("未启用"));
 f.store.setSecret("cookie","");assert.match(f.controller.status().message,/首次登录/);
 const unavailable=new LoginQrNotifications(f.store,{notify:async()=>{}},{...f.browser,available:false});assert.equal(unavailable.status().phase,"unavailable");
 assert.equal(f.calls.creates,0);assert.equal(f.calls.images.length,0);
});

test("official expiry refreshes immediately and does not resend the expired code",async t=>{
 const f=fixture(t);f.qr.expired=true;await f.controller.tick();assert.equal(f.calls.refreshes,1);assert.equal(f.calls.images.length,1);
});

test("phone confirmation and SMS challenges keep the existing session and never refresh or send a full page",async t=>{
 const f=fixture(t);await f.controller.tick();f.qr.phase="verification";f.qr.qrAgeMs=null;f.advance(300_000);
 await f.controller.tick();await f.controller.tick();assert.equal(f.calls.refreshes,0);assert.equal(f.calls.images.length,1);assert.equal(f.calls.notices.length,1);assert.equal(f.controller.status().phase,"verification");
});

test("unknown page state is never treated as a QR or successful login",async t=>{
 const f=fixture(t);f.qr.phase="unknown";f.qr.qrAgeMs=null;await f.controller.tick();assert.equal(f.calls.images.length,0);assert.equal(f.calls.refreshes,0);assert.equal(f.store.loginState().valid,false);
});

test("successful protected-login verification stops QR sending and reports only a fixed success notice",async t=>{
 const f=fixture(t);await f.controller.tick();f.setPoll(async()=>{f.store.setLoginState(true);return {...f.job(),status:"success",stage:"saved"}});
 await f.controller.tick();await f.controller.tick();assert.equal(f.controller.status().phase,"completed");assert.equal(f.controller.status().active,false);assert.equal(f.calls.images.length,1);assert.equal(f.calls.notices.length,1);
 assert.ok(!f.calls.notices.join().includes("expired-fixture-cookie"));
});

test("each round stops at fifteen minutes and restarts only through an explicit resend",async t=>{
 const f=fixture(t);await f.controller.tick();f.advance(900_000);await f.controller.tick();await f.controller.tick();
 assert.equal(f.calls.creates,1);assert.equal(f.calls.cancels,1);assert.equal(f.controller.status().phase,"stopped");
 await f.controller.resend();assert.equal(f.calls.creates,2);assert.equal(f.calls.images.length,2);
});

test("taking the notification session over in the authenticated UI never closes the adopted browser",async t=>{
 const f=fixture(t);await f.controller.tick();f.setPoll(async()=>{throw new AppError(404,"BROWSER_NOT_FOUND","fixture adopted")});
 await f.controller.tick();await f.controller.tick();assert.equal(f.calls.cancels,0);assert.equal(f.calls.creates,1);assert.equal(f.controller.status().active,false);assert.equal(f.controller.status().phase,"verification");
});

test("an unfinished adopted browser stops blocking resends at the original round deadline",async t=>{
 const f=fixture(t);await f.controller.tick();f.setPoll(async()=>{throw new AppError(404,"BROWSER_NOT_FOUND","fixture adopted")});await f.controller.tick();
 assert.equal(f.controller.status().phase,"verification");assert.equal(f.controller.status().expiresAt,1_900_000);
 f.advance(900_000);await f.controller.tick();assert.equal(f.controller.status().phase,"stopped");
 f.setPoll(async()=>f.job());await f.controller.resend();assert.equal(f.calls.creates,2);assert.equal(f.controller.status().phase,"waiting");
});

test("a target change while obtaining the crop prevents delivery to the old target",async t=>{
 const f=fixture(t);let release!:(image:Uint8Array)=>void;f.setImage(()=>new Promise(r=>{release=r}));
 const pending=f.controller.tick();while(!release)await new Promise(r=>setImmediate(r));
 f.store.setSecret("webhookUrl",WEBHOOK.replace("notification-fixture-key","replacement-fixture-key"));release(PNG);await pending;assert.equal(f.calls.images.length,0);
});

test("disabling QR notifications closes its background browser and does not send later",async t=>{
 const f=fixture(t);await f.controller.tick();f.store.setSettings({...f.store.settings(),qrNotificationEnabled:false});await f.controller.tick();assert.equal(f.calls.cancels,1);assert.equal(f.controller.status().active,false);assert.equal(f.calls.images.length,1);
});

test("send failures retry with backoff and never log the Webhook key or raw exception",async t=>{
 const f=fixture(t);f.setSendFails(true);await f.controller.tick();await f.controller.tick();assert.equal(f.calls.polls,1);
 assert.ok(!JSON.stringify(f.store.logs()).includes("private credential"));assert.ok(!JSON.stringify(f.store.logs()).includes("notification-fixture-key"));
 f.setSendFails(false);f.advance(60_000);await f.controller.tick();assert.equal(f.calls.images.length,1);
});

test("concurrent ticks share one in-flight QR session",async t=>{
 const f=fixture(t);await Promise.all([f.controller.tick(),f.controller.tick(),f.controller.tick()]);assert.equal(f.calls.creates,1);assert.equal(f.calls.images.length,1);
});

test("scheduled background QR login verifies and encrypts a new credential without an admin browser session or engine deadlock",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"wework-qr-notice-test-")),store=new Store(dir);
 const expired="wwrtx.sid=expired-fixture; wwrtx.ltype=1; wwrtx.refid=fixture",fresh="wwrtx.sid=fresh-fixture; wwrtx.ltype=1; wwrtx.refid=fixture";
 let now=Date.now(),candidate:string|null=null,closes=0,sends=0;
 store.finishSetup("fixture-password-hash");store.setSecret("cookie",expired);store.setLoginState(false);store.setSecret("webhookUrl",WEBHOOK);
 store.setSettings({...store.settings(),webhookEnabled:true,qrNotificationEnabled:true});
 const engine=new Engine(store,{checkLogin:async value=>({valid:value===fresh}),detectPublicIPv4:async()=>"9.9.9.9",syncApps:async()=>[],saveTrustedIps:async()=>{},sendWebhook:async()=>{}});
 const worker:BrowserWorkerAdapter={create:async id=>({id,width:1280,height:800,expiresAt:now+900_000,status:"active"}),metadata:async()=>{throw Error("unused")},screenshot:async()=>{throw Error("full screenshot must never be sent")},input:async()=>{},cookie:async()=>candidate,close:async()=>{closes++},loginState:async()=>({phase:"qr",qrAgeMs:0,expired:false}),qrcode:async()=>PNG,refreshQr:async()=>({phase:"qr",qrAgeMs:0,expired:false})};
 const browser=new BrowserLoginManager(store,engine,{worker,now:()=>now,cleanupIntervalMs:0});
 const controller=new LoginQrNotifications(store,engine,browser,{now:()=>now,sendImage:async()=>{sends++}});engine.setLoginQrController(controller);
 try{
  await engine.tick();assert.equal(sends,1);assert.equal(store.loginState().valid,false);
  candidate=fresh;now+=3_000;await engine.tick();
  assert.equal(store.secret("cookie"),fresh);assert.equal(store.loginState().valid,true);assert.equal(controller.status().phase,"completed");assert.equal(sends,1);assert.equal(closes,1);
 }finally{await controller.stop();await browser.dispose();engine.stop();store.close();const target=resolve(dir);assert.ok(target.startsWith(resolve(tmpdir())+sep)&&target.includes("wework-qr-notice-test-"));rmSync(target,{recursive:true,force:true})}
});

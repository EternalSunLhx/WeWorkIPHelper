import {randomToken,tokenHash} from "./crypto";
import {AppError,isAppError,badRequest} from "./errors";
import {isWecomError} from "./wecom";
import type {Store} from "./store";
import type {Engine} from "./engine";
import {mkdirSync,existsSync,lstatSync,readFileSync,writeFileSync,chmodSync} from "node:fs";
import {join,resolve} from "node:path";
import {validateWebhookUrl} from "./notifications";

const TTL=15*60_000;
const MAX_HISTORY=16;
const POLL_INTERVAL=2_000;
const MAX_JPEG=2*1024*1024;
const MAX_QR=512*1024;
const QR_REFRESH_AGE=4*60_000;
const ID=/^[A-Za-z0-9_-]{32,128}$/;
const KEYS=new Set(["Tab","Shift+Tab","Enter","Backspace","Delete","Escape","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","Control+A"]);

export type BrowserInput=
 |{kind:"click";x:number;y:number}
 |{kind:"pointer";action:"down"|"move"|"up";x:number;y:number}
 |{kind:"text";text:string}
 |{kind:"key";key:string}
 |{kind:"scroll";deltaX:number;deltaY:number};
export type WorkerMetadata={id:string;width:1280;height:800;expiresAt:number;status:"active"};
export type WorkerLoginState={phase:"qr"|"verification"|"authenticated"|"unknown";qrAgeMs:number|null;expired:boolean};
export interface BrowserWorkerAdapter{
 create(id:string):Promise<WorkerMetadata>;
 metadata(id:string):Promise<WorkerMetadata>;
 screenshot(id:string):Promise<Uint8Array>;
 input(id:string,input:BrowserInput):Promise<void>;
 cookie(id:string):Promise<string|null>;
 close(id:string):Promise<void>;
 loginState?(id:string):Promise<WorkerLoginState>;
 qrcode?(id:string):Promise<Uint8Array>;
 refreshQr?(id:string):Promise<WorkerLoginState>;
}
export type BrowserLoginStatus="waiting"|"success"|"expired"|"cancelled";
export type BrowserLoginStage="awaiting_login"|"verifying"|"verification_rejected"|"verification_unavailable"|"verification_busy"|"credential_invalid"|"saved";
export type BrowserLoginPublic={id:string;status:BrowserLoginStatus;stage:BrowserLoginStage;width:1280;height:800;expiresAt:number;message:string};
type Job=BrowserLoginPublic&{owner:string;generation:string;ready:boolean;busy:boolean;qrBusy:boolean;qrPending?:Promise<WorkerLoginState>;nextPollAt:number;createdAt:number;lastFailureStage?:BrowserLoginStage;closePromise?:Promise<void>};
type Importer=Pick<Engine,"importCookie">;
export interface BrowserLoginOptions{worker:BrowserWorkerAdapter|null;now?:()=>number;cleanupIntervalMs?:number}

function workerError(status=503){return new AppError(status,"BROWSER_SERVICE_UNAVAILABLE","独立浏览器服务暂时不可用，请稍后重试")}
function asRecord(value:unknown):Record<string,unknown>{if(!value||typeof value!=="object"||Array.isArray(value))throw badRequest();return value as Record<string,unknown>}
export function validateBrowserInput(value:unknown):BrowserInput{
 const input=asRecord(value);
 if(input.kind==="text"){
  if(typeof input.text!=="string"||input.text.length<1||input.text.length>1024||input.text.includes("\0"))throw badRequest("输入内容应为 1～1024 个字符");
  return {kind:"text",text:input.text};
 }
 if(input.kind==="key"){
  if(typeof input.key!=="string"||!KEYS.has(input.key))throw badRequest("不支持此按键");
  return {kind:"key",key:input.key};
 }
 if(input.kind==="scroll"){
  if(typeof input.deltaX!=="number"||typeof input.deltaY!=="number"||!Number.isInteger(input.deltaX)||!Number.isInteger(input.deltaY)||Math.abs(input.deltaX)>1600||Math.abs(input.deltaY)>1600)throw badRequest("滚动距离不正确");
  return {kind:"scroll",deltaX:input.deltaX,deltaY:input.deltaY};
 }
 if(input.kind==="click"||input.kind==="pointer"){
  if(typeof input.x!=="number"||typeof input.y!=="number"||!Number.isFinite(input.x)||!Number.isFinite(input.y)||input.x<0||input.x>=1280||input.y<0||input.y>=800)throw badRequest("浏览器操作坐标不正确");
  if(input.kind==="click")return {kind:"click",x:input.x,y:input.y};
  if(!["down","move","up"].includes(input.action as string))throw badRequest("鼠标操作不正确");
  return {kind:"pointer",action:input.action as "down"|"move"|"up",x:input.x,y:input.y};
 }
 throw badRequest("不支持此浏览器操作");
}

/** The address is deployment configuration, never supplied by the browser/client. */
export function validateWorkerOrigin(value:string):string{
 let url:URL;try{url=new URL(value)}catch{throw workerError()}
 const loopback=["localhost","127.0.0.1","[::1]"].includes(url.hostname);
 const dockerHostname=/^[a-z0-9][a-z0-9-]{0,62}$/i.test(url.hostname);
 if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.pathname!=="/"||url.search||url.hash||url.protocol==="http:"&&!loopback&&!dockerHostname)throw workerError();
 return url.origin;
}
export function loadOrCreateBrowserControlKey(directory:string):string{
 const dir=resolve(directory);mkdirSync(dir,{recursive:true,mode:0o700});
 if(lstatSync(dir).isSymbolicLink())throw workerError();
 const path=join(dir,"control.key");
 if(!existsSync(path)){try{writeFileSync(path,randomToken(),{flag:"wx",mode:0o600})}catch(e){if(!existsSync(path))throw workerError()}}
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size!==43)throw workerError();
 try{chmodSync(dir,0o700);chmodSync(path,0o600)}catch{if(process.platform!=="win32")throw workerError()}
 const key=readFileSync(path,"utf8");
 if(!/^[A-Za-z0-9_-]{43}$/.test(key)||Buffer.from(key,"base64url").length!==32||Buffer.from(key,"base64url").toString("base64url")!==key||new Set(key).size<16)throw workerError();
 return key;
}
async function responseBytes(response:Response,limit:number):Promise<Uint8Array>{
 const declared=Number(response.headers.get("content-length"));
 if(declared>limit){await response.body?.cancel();throw workerError(502)}
 if(!response.body)return new Uint8Array();
 const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
 try{while(true){const item=await reader.read();if(item.done)break;size+=item.value.byteLength;if(size>limit)throw workerError(502);chunks.push(item.value)}}finally{await reader.cancel().catch(()=>{});reader.releaseLock()}
 return Buffer.concat(chunks);
}
const WORKER_ERROR_BRAND=Symbol.for("wework-ip-helper.worker-http-error.v1");
class WorkerHttpError extends Error{constructor(readonly status:number){super("Browser worker request failed");Object.defineProperty(this,WORKER_ERROR_BRAND,{value:true})}}
export function isWorkerHttpError(value:unknown):value is WorkerHttpError{return value instanceof Error&&Reflect.get(value,WORKER_ERROR_BRAND)===true&&Number.isInteger(Reflect.get(value,"status"))&&Reflect.get(value,"status")>=400&&Reflect.get(value,"status")<=599}
export class HttpBrowserWorker implements BrowserWorkerAdapter{
 private readonly origin:string;
 constructor(origin:string,private readonly key:string,private readonly fetcher:typeof fetch=fetch){this.origin=validateWorkerOrigin(origin);if(!/^[A-Za-z0-9_-]{43}$/.test(key))throw workerError()}
 private async request(path:string,method="GET",payload?:unknown,timeout=10_000):Promise<Response>{
  let response:Response;
  try{response=await this.fetcher(this.origin+path,{method,redirect:"error",cache:"no-store",headers:{Authorization:"Bearer "+this.key,...(payload!==undefined?{"Content-Type":"application/json"}:{})},body:payload===undefined?undefined:JSON.stringify(payload),signal:AbortSignal.timeout(timeout)})}catch{throw workerError()}
  if(!response.ok){await response.body?.cancel();throw new WorkerHttpError(response.status)}
  return response;
 }
 private sessionPath(id:string){if(!ID.test(id))throw badRequest("浏览器会话标识不正确");return "/sessions/"+encodeURIComponent(id)}
 private async json(path:string,method="GET",payload?:unknown,timeout?:number):Promise<Record<string,unknown>>{
  const response=await this.request(path,method,payload,timeout);
  if(response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json"){await response.body?.cancel();throw workerError(502)}
  try{return asRecord(JSON.parse(Buffer.from(await responseBytes(response,65536)).toString("utf8")))}catch{throw workerError(502)}
 }
 private checkedMetadata(value:Record<string,unknown>,id:string):WorkerMetadata{
  if(value.id!==id||value.status!=="active"||value.width!==1280||value.height!==800||typeof value.expiresAt!=="number"||!Number.isFinite(value.expiresAt))throw workerError(502);
  return {id,width:1280,height:800,expiresAt:value.expiresAt,status:"active"};
 }
 async create(id:string){if(!ID.test(id))throw badRequest();return this.checkedMetadata(await this.json("/sessions","POST",{id},60_000),id)}
 async metadata(id:string){return this.checkedMetadata(await this.json(this.sessionPath(id)),id)}
 async screenshot(id:string){
  const response=await this.request(this.sessionPath(id)+"/screenshot","GET",undefined,15_000);
  if(response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="image/jpeg"){await response.body?.cancel();throw workerError(502)}
  const bytes=await responseBytes(response,MAX_JPEG);
  if(bytes.length<4||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255||bytes[bytes.length-2]!==255||bytes[bytes.length-1]!==217)throw workerError(502);
  return bytes;
 }
 async input(id:string,input:BrowserInput){const response=await this.request(this.sessionPath(id)+"/input","POST",validateBrowserInput(input),30_000);await response.body?.cancel()}
 async cookie(id:string){const result=await this.json(this.sessionPath(id)+"/cookie");if(result.cookie===null)return null;if(typeof result.cookie!=="string"||result.cookie.length>16384||/[\r\n\0]/.test(result.cookie))throw workerError(502);return result.cookie}
 private checkedLoginState(value:Record<string,unknown>):WorkerLoginState{
  if(Object.keys(value).length!==3||!["phase","qrAgeMs","expired"].every(key=>Object.hasOwn(value,key))||!["qr","verification","authenticated","unknown"].includes(value.phase as string)||typeof value.expired!=="boolean"||value.qrAgeMs!==null&&(typeof value.qrAgeMs!=="number"||!Number.isSafeInteger(value.qrAgeMs)||value.qrAgeMs<0))throw workerError(502);
  return {phase:value.phase as WorkerLoginState["phase"],qrAgeMs:value.qrAgeMs as number|null,expired:value.expired};
 }
 async loginState(id:string){return this.checkedLoginState(await this.json(this.sessionPath(id)+"/login-state"))}
 async refreshQr(id:string){return this.checkedLoginState(await this.json(this.sessionPath(id)+"/refresh-qr","POST",{},30_000))}
 async qrcode(id:string){
  const response=await this.request(this.sessionPath(id)+"/qrcode","GET",undefined,15_000);
  if(response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="image/png"){await response.body?.cancel();throw workerError(502)}
  const bytes=await responseBytes(response,MAX_QR),data=Buffer.from(bytes);
  const signature=Buffer.from([137,80,78,71,13,10,26,10]),end=Buffer.from([0,0,0,0,73,69,78,68,174,66,96,130]);
  if(data.length<45||!data.subarray(0,8).equals(signature)||data.readUInt32BE(8)!==13||data.toString("ascii",12,16)!=="IHDR"||!data.subarray(-12).equals(end)||data.readUInt32BE(16)<1||data.readUInt32BE(16)>1280||data.readUInt32BE(20)<1||data.readUInt32BE(20)>800)throw workerError(502);
  return bytes;
 }
 async close(id:string){try{const response=await this.request(this.sessionPath(id),"DELETE");await response.body?.cancel()}catch(e){if(isWorkerHttpError(e)&&e.status===404)return;throw e}}
}

export class BrowserLoginManager{
 private readonly worker:BrowserWorkerAdapter|null;
 private readonly now:()=>number;
 private readonly jobs=new Map<string,Job>();
 private active:Job|null=null;
 private cleanupTimer:ReturnType<typeof setInterval>|null=null;
 private readonly closing=new Set<Promise<void>>();
 private readonly cleanupInterval:number;
 constructor(private readonly store:Store,private readonly engine:Importer,options:BrowserLoginOptions){this.worker=options.worker;this.now=options.now??Date.now;this.cleanupInterval=options.cleanupIntervalMs??5000}
 get available(){return this.worker!==null}
 private ownerAlive(owner:string){if(!/^[a-f0-9]{64}$/.test(owner))return false;return !!this.store.db.prepare("SELECT hash FROM sessions WHERE hash=? AND expires>?").get(owner,this.now())}
 private requireOwner(owner:string){if(!this.ownerAlive(owner))throw new AppError(401,"UNAUTHENTICATED","登录已失效，请重新登录")}
 private notificationOwner():string|null{
  const settings=this.store.settings();
  if(!this.store.initialized||settings.qrNotificationEnabled!==true||settings.webhookEnabled!==true)return null;
  try{const webhook=validateWebhookUrl(this.store.secret("webhookUrl"));return "notification:"+tokenHash(JSON.stringify([true,true,webhook]))}catch{return null}
 }
 private isNotification(job:Job){return job.owner.startsWith("notification:")}
 private hasValidCredential(){const login=this.store.loginState();return login.configured===true&&login.valid===true}
 private actorAlive(owner:string){return owner.startsWith("notification:")?this.notificationOwner()===owner:this.ownerAlive(owner)}
 private requireNotification(){const owner=this.notificationOwner();if(!owner)throw new AppError(409,"NOTIFICATION_DISABLED","二维码通知未启用或群机器人配置不可用");return owner}
 private notFound(){return new AppError(404,"BROWSER_NOT_FOUND","浏览器会话不存在")}
 private generation(){return this.store.get("credential-generation")||"0"}
 private public(job:Job):BrowserLoginPublic{return {id:job.id,status:job.status,stage:job.stage,width:1280,height:800,expiresAt:job.expiresAt,message:job.message}}
 private verificationState(job:Job,stage:BrowserLoginStage,message:string,failure=false){
  job.stage=stage;job.message=message;
  if(failure&&job.lastFailureStage!==stage){job.lastFailureStage=stage;this.store.log("warn","browser."+stage,message)}
 }
 private trackClose(job:Job,force=false){
  if(!this.worker)return Promise.resolve();
  if(job.closePromise&&!force)return job.closePromise;
  const pending=(job.closePromise??Promise.resolve()).then(()=>this.worker!.close(job.id)).catch(()=>{}).then(()=>{this.closing.delete(pending)});
  job.closePromise=pending;
  this.closing.add(pending);return pending;
 }
 private finish(job:Job,status:Exclude<BrowserLoginStatus,"waiting">,message:string,forceClose=false){
  if(job.status==="waiting"){job.status=status;job.message=message;if(status==="success")job.stage="saved";if(this.active===job)this.active=null}
  return this.trackClose(job,forceClose);
 }
 private prune(){
  const finished=[...this.jobs.values()].filter(job=>job.status!=="waiting");
  for(const old of finished.slice(0,Math.max(0,finished.length-MAX_HISTORY)))this.jobs.delete(old.id);
 }
 private sweep(){
  for(const job of this.jobs.values())if(job.status==="waiting"){
   if(job.expiresAt<=this.now())void this.finish(job,"expired","独立浏览器会话已过期，请重新打开");
   else if(!this.actorAlive(job.owner)||job.generation!==this.generation()||this.isNotification(job)&&this.hasValidCredential())void this.finish(job,"cancelled","管理会话或登录配置已变化，请重新打开独立浏览器");
  }
  this.prune();
 }
 private guard(job:Job,owner:string,checkGeneration=true){
  // Ownership is checked first: a stale background request cannot cancel a job
  // that a real administrator has atomically taken over.
  if(job.owner!==owner||this.jobs.get(job.id)!==job)throw this.notFound();
  if(!this.actorAlive(owner)){void this.finish(job,"cancelled","管理会话或通知配置已变化，请重新打开");if(owner.startsWith("notification:"))throw new AppError(409,"NOTIFICATION_DISABLED","二维码通知配置已变化，后台登录已停止");throw new AppError(401,"UNAUTHENTICATED","登录已失效，请重新登录")}
  if(job.expiresAt<=this.now()){void this.finish(job,"expired","独立浏览器会话已过期，请重新打开");throw new AppError(410,"BROWSER_EXPIRED","浏览器会话已过期，请重新打开")}
  if(job.status!=="waiting")throw new AppError(410,"BROWSER_ENDED","浏览器会话已结束");
  if(checkGeneration&&job.generation!==this.generation()){void this.finish(job,"cancelled","登录配置已变化，请重新打开独立浏览器");throw new AppError(409,"CREDENTIAL_CHANGED","登录配置已变化，请重新打开独立浏览器")}
 }
 private getOwned(owner:string,id:string){
  this.requireOwner(owner);this.sweep();
  const job=this.jobs.get(id);
  if(!job||job.owner!==owner)throw new AppError(404,"BROWSER_NOT_FOUND","浏览器会话不存在");
  return job;
 }
 private getNotification(id:string){
  this.sweep();const job=this.jobs.get(id);
  if(!job||!this.isNotification(job))throw this.notFound();
  if(job.owner!==this.requireNotification())throw new AppError(409,"NOTIFICATION_DISABLED","二维码通知配置已变化，后台登录已停止");
  return job;
 }
 private startCleanup(){
  if(this.cleanupTimer||this.cleanupInterval<=0)return;
  this.cleanupTimer=setInterval(()=>{try{this.sweep()}catch{if(this.cleanupTimer)clearInterval(this.cleanupTimer);this.cleanupTimer=null}},this.cleanupInterval);
  this.cleanupTimer.unref();
 }
 private currentActive():Job|null{return this.active}
 async status(owner:string){
  this.requireOwner(owner);this.sweep();
  const own=[...this.jobs.values()].filter(job=>job.owner===owner).at(-1);
  return {available:this.available,active:own?this.public(own):null,notificationPending:!!this.active&&this.isNotification(this.active)};
 }
 private async adopt(job:Job,owner:string){
  if(this.isNotification(job)){this.requireOwner(owner);job.owner=owner;job.nextPollAt=0}
  if(job.owner!==owner)throw new AppError(409,"BROWSER_IN_USE","另一个管理会话正在使用独立浏览器，请稍后重试");
  // Wait for an already-sent refresh before returning the interactive job. Its
  // stale notification actor is invalidated immediately, and cannot close it.
  if(job.qrPending)await job.qrPending.catch(()=>{});
  this.guard(job,owner);
  return this.public(job);
 }
 async create(owner:string){
  this.requireOwner(owner);this.sweep();
  if(!this.worker)throw new AppError(503,"BROWSER_UNAVAILABLE","尚未启用独立浏览器登录，请检查部署配置");
  const active=this.currentActive();
  if(active)return this.adopt(active,owner);
  await Promise.all([...this.closing]);this.requireOwner(owner);this.sweep();
  if(this.active)return this.adopt(this.active,owner);
  return this.startJob(owner);
 }
 async createNotification(){
  const owner=this.requireNotification();this.sweep();
  if(!this.worker)throw new AppError(503,"BROWSER_UNAVAILABLE","尚未启用独立浏览器登录，请检查部署配置");
  if(this.hasValidCredential())throw new AppError(409,"CREDENTIAL_VALID","企业微信登录已有效，无需推送二维码");
  const existing=this.currentActive();if(existing){if(existing.owner!==owner)throw new AppError(409,"BROWSER_IN_USE","管理页面正在使用独立浏览器，后台二维码通知不接管该会话");return this.public(existing)}
  await Promise.all([...this.closing]);
  if(this.requireNotification()!==owner)throw new AppError(409,"NOTIFICATION_DISABLED","二维码通知配置已变化，后台登录已停止");
  this.sweep();
  if(this.hasValidCredential())throw new AppError(409,"CREDENTIAL_VALID","企业微信登录已有效，无需推送二维码");
  const reserved=this.currentActive();if(reserved){if(reserved.owner!==owner)throw new AppError(409,"BROWSER_IN_USE","管理页面正在使用独立浏览器，后台二维码通知不接管该会话");return this.public(reserved)}
  return this.startJob(owner);
 }
 private async startJob(owner:string){
  const job:Job={id:randomToken(),owner,generation:this.generation(),status:"waiting",stage:"awaiting_login",width:1280,height:800,expiresAt:this.now()+TTL,message:"正在启动独立浏览器…",ready:false,busy:false,qrBusy:false,nextPollAt:0,createdAt:this.now()};
  this.jobs.set(job.id,job);this.active=job;this.startCleanup();
  try{
   const created=await this.worker!.create(job.id);
   // Initial worker startup belongs to the job lifecycle, so a takeover during
   // startup keeps its eventual worker rather than leaving it permanently busy.
   this.guard(job,job.owner);
   if(created.id!==job.id||created.width!==1280||created.height!==800||created.status!=="active"||!Number.isFinite(created.expiresAt)||created.expiresAt<=this.now())throw workerError(502);
   job.expiresAt=Math.min(job.expiresAt,created.expiresAt);job.ready=true;job.message="请在浏览器画面中完成企业微信扫码、手机号及验证码验证";
   this.guard(job,owner);
   return this.public(job);
  }catch(e){
   if(job.owner!==owner){
    // A taken-over startup still needs lifecycle cleanup if the worker never
    // became usable. Successful late startup is retained for the new owner.
    if(!job.ready&&job.status==="waiting")await this.finish(job,"cancelled","独立浏览器未能启动，请稍后重试",true);
    throw this.notFound();
   }
   await this.finish(job,"cancelled","独立浏览器未能启动，请稍后重试",true);
   if(!owner.startsWith("notification:"))this.requireOwner(owner);
   if(isAppError(e))throw e;
   if(isWorkerHttpError(e)&&e.status===409)throw new AppError(409,"BROWSER_IN_USE","独立浏览器尚在清理上次会话，请稍后重试");
   throw workerError();
  }
 }
 async screenshot(owner:string,id:string){
  const job=this.getOwned(owner,id);this.guard(job,owner);
  if(!job.ready)throw new AppError(409,"BROWSER_STARTING","独立浏览器正在启动，请稍候");
  try{const image=await this.worker!.screenshot(id);this.guard(job,owner);return image}catch(e){if(isWorkerHttpError(e)&&e.status===404){await this.finish(job,"expired","独立浏览器会话已结束，请重新打开");this.requireOwner(owner);throw new AppError(410,"BROWSER_EXPIRED","独立浏览器会话已结束，请重新打开")}if(isAppError(e))throw e;throw workerError()}
 }
 async input(owner:string,id:string,value:unknown){
  const job=this.getOwned(owner,id);this.guard(job,owner);
  if(!job.ready)throw new AppError(409,"BROWSER_STARTING","独立浏览器正在启动，请稍候");
  if(job.qrBusy)throw new AppError(409,"BROWSER_BUSY","二维码正在刷新，请稍候再操作");
  const input=validateBrowserInput(value);
  try{await this.worker!.input(id,input);this.guard(job,owner);return {ok:true}}catch(e){if(isWorkerHttpError(e)&&e.status===404){await this.finish(job,"expired","独立浏览器会话已结束，请重新打开");this.requireOwner(owner);throw new AppError(410,"BROWSER_EXPIRED","独立浏览器会话已结束，请重新打开")}if(isAppError(e))throw e;throw workerError()}
 }
 async cancel(owner:string,id:string){
  const job=this.getOwned(owner,id);
  await this.finish(job,"cancelled","已关闭独立浏览器");
  this.requireOwner(owner);this.prune();return {ok:true};
 }
 async cancelNotification(id:string){
  const job=this.jobs.get(id);if(!job||!this.isNotification(job))throw this.notFound();
  await this.finish(job,"cancelled","已停止后台二维码登录");this.prune();return {ok:true};
 }
 async notificationState(id:string):Promise<WorkerLoginState>{
  const job=this.getNotification(id),owner=job.owner;this.guard(job,owner);
  if(!job.ready)throw new AppError(409,"BROWSER_STARTING","独立浏览器正在启动，请稍候");
  if(!this.worker?.loginState)throw new AppError(503,"BROWSER_QR_UNAVAILABLE","浏览器服务尚不支持二维码通知");
  const state=await this.worker.loginState(id);this.guard(job,owner);return state;
 }
 async notificationQr(id:string){
  const job=this.getNotification(id),owner=job.owner;this.guard(job,owner);
  if(!job.ready)throw new AppError(409,"BROWSER_STARTING","独立浏览器正在启动，请稍候");
  if(!this.worker?.qrcode||!this.worker.loginState)throw new AppError(503,"BROWSER_QR_UNAVAILABLE","浏览器服务尚不支持二维码通知");
  const state=await this.worker.loginState(id);this.guard(job,owner);
  if(state.phase!=="qr"||state.expired||state.qrAgeMs!==null&&state.qrAgeMs>=5*60_000)throw new AppError(409,"BROWSER_QR_UNAVAILABLE","当前二维码不可用，请等待刷新或在管理页面完成验证");
  const image=await this.worker.qrcode(id);this.guard(job,owner);return image;
 }
 private async refreshQr(job:Job,owner:string){
  this.guard(job,owner);
  if(!job.ready)throw new AppError(409,"BROWSER_STARTING","独立浏览器正在启动，请稍候");
  if(!this.worker?.refreshQr||!this.worker.loginState)throw new AppError(503,"BROWSER_QR_UNAVAILABLE","浏览器服务尚不支持二维码刷新");
  const readState=this.worker.loginState.bind(this.worker),refresh=this.worker.refreshQr.bind(this.worker);
  if(job.qrBusy)throw new AppError(409,"BROWSER_BUSY","二维码正在刷新，请稍候");
  job.qrBusy=true;
  const pending=(async()=>{try{
   const before=await readState(job.id);this.guard(job,owner);
   if(before.phase!=="qr")throw new AppError(409,"BROWSER_QR_UNAVAILABLE","当前页面不允许刷新二维码，请继续完成验证");
   const result=await refresh(job.id);this.guard(job,owner);return result;
  }finally{job.qrBusy=false;job.qrPending=undefined}})();
  job.qrPending=pending;return pending;
 }
 async refreshNotificationQr(id:string){const job=this.getNotification(id);return this.refreshQr(job,job.owner)}
 async pollNotification(id:string){const job=this.getNotification(id);return this.pollJob(job,job.owner,false)}
 async poll(owner:string,id:string){
  const job=this.getOwned(owner,id);
  return this.pollJob(job,owner,true);
 }
 private async pollJob(job:Job,owner:string,autoRefresh:boolean){
  if(job.status!=="waiting")return this.public(job);
  this.guard(job,owner);
  if(!job.ready||job.busy||this.now()<job.nextPollAt)return this.public(job);
  job.busy=true;job.nextPollAt=this.now()+POLL_INTERVAL;
  try{
   const candidate=await this.worker!.cookie(job.id);this.guard(job,owner);
   if(!candidate){
    if(autoRefresh&&this.worker?.loginState&&this.worker.refreshQr&&!job.qrBusy){
     const state=await this.worker.loginState(job.id);this.guard(job,owner);
     if(state.phase==="qr"&&(state.expired||state.qrAgeMs!==null&&state.qrAgeMs>=QR_REFRESH_AGE))await this.refreshQr(job,owner);
    }
    this.verificationState(job,"awaiting_login","等待取得完整登录凭据，请在远程画面中完成扫码及必要的手机号验证");return this.public(job);
   }
   this.verificationState(job,"verifying","已取得登录凭据，正在向企业微信验证；验证通过后自动保存并关闭窗口");
   const priorGeneration=job.generation;
   try{
    await this.engine.importCookie(candidate,()=>this.guard(job,owner));
   }catch(e){
    if(isAppError(e)&&["COOKIE_REJECTED","COOKIE_CHECK_FAILED","JOB_RUNNING"].includes(e.code)||isWecomError(e)&&e.code==="INVALID_COOKIE"){
     this.guard(job,owner);
     if(e.code==="COOKIE_REJECTED")this.verificationState(job,"verification_rejected","已取得登录凭据，但企业微信未确认其有效。若尚在扫码或手机号验证页面，请继续完成；若已进入后台，可点击重新验证。凭据尚未保存",true);
     else if(e.code==="COOKIE_CHECK_FAILED")this.verificationState(job,"verification_unavailable","已取得登录凭据。"+e.message+"；当前凭据尚未保存，请勿关闭窗口",true);
     else if(e.code==="JOB_RUNNING")this.verificationState(job,"verification_busy","已取得登录凭据，等待当前后台任务结束后验证；完成后自动保存并关闭窗口",true);
     else this.verificationState(job,"credential_invalid","已读取登录信息，但凭据格式尚不完整。请完成远程页面中的验证后重试；凭据尚未保存",true);
     return this.public(job);
    }
    throw e;
   }
   this.guard(job,owner,false);
   if(this.generation()!==String(Number(priorGeneration)+1)){await this.finish(job,"cancelled","登录配置已变化，请重新打开独立浏览器");throw new AppError(409,"CREDENTIAL_CHANGED","登录配置已变化，请重新打开独立浏览器")}
   job.generation=this.generation();
   await this.finish(job,"success","企业微信登录成功，凭据已验证并加密保存");
   if(!owner.startsWith("notification:"))this.requireOwner(owner);this.prune();return this.public(job);
  }catch(e){
   if(job.owner!==owner)throw this.notFound();
   if(isWorkerHttpError(e)&&e.status===404){await this.finish(job,"expired","独立浏览器会话已结束，请重新打开");if(!owner.startsWith("notification:"))this.requireOwner(owner);return this.public(job)}
   if(isAppError(e)){
    if(["UNAUTHENTICATED","NOTIFICATION_DISABLED","CREDENTIAL_CHANGED","BROWSER_EXPIRED","BROWSER_ENDED"].includes(e.code))await this.finish(job,job.expiresAt<=this.now()?"expired":"cancelled","会话已结束，请重新打开独立浏览器");
    throw e;
   }
   this.guard(job,owner);this.verificationState(job,"verification_unavailable","暂时无法读取或验证远程浏览器的登录信息，请稍候重试；凭据尚未保存",true);return this.public(job);
  }finally{job.busy=false}
 }
 async dispose(){
  if(this.cleanupTimer)clearInterval(this.cleanupTimer);this.cleanupTimer=null;
  if(this.active)await this.finish(this.active,"cancelled","会话已关闭");
  await Promise.all([...this.closing]);
 }
}

type BrowserGlobals=typeof globalThis&{__weworkBrowserWorker?:{configuration:string;worker:BrowserWorkerAdapter|null};__weworkBrowserManagers?:WeakMap<Store,BrowserLoginManager>};
function defaultWorker(){
 const globals=globalThis as BrowserGlobals;
 const value=process.env.BROWSER_WORKER_URL||"",dir=process.env.BROWSER_CONTROL_DIR||"/app/browser-control",configuration=value+"|"+dir;
 if(globals.__weworkBrowserWorker?.configuration===configuration)return globals.__weworkBrowserWorker.worker;
 let worker:BrowserWorkerAdapter|null=null;
 if(value)try{const origin=validateWorkerOrigin(value);const key=loadOrCreateBrowserControlKey(dir);worker=new HttpBrowserWorker(origin,key)}catch{}
 globals.__weworkBrowserWorker={configuration,worker};return worker;
}
/** Call at Node startup so the read-only worker can obtain its shared control key. */
export function prepareBrowserWorkerControl(){return defaultWorker()!==null}
export function getBrowserLoginManager(store:Store,engine:Engine){
 const globals=globalThis as BrowserGlobals;
 const managers=globals.__weworkBrowserManagers??=new WeakMap<Store,BrowserLoginManager>();
 let manager=managers.get(store);if(!manager){manager=new BrowserLoginManager(store,engine,{worker:defaultWorker()});managers.set(store,manager)}return manager;
}

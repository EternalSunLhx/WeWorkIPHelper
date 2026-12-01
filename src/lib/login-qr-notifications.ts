import {createHash} from "node:crypto";
import {AppError,isAppError} from "./errors";
import {sendWebhookImage,validateWebhookUrl} from "./notifications";
import type {Store} from "./store";
import type {Engine} from "./engine";
import type {BrowserLoginManager,BrowserLoginPublic} from "./browser-login";

const ROUND_TTL=15*60_000,REFRESH_AFTER=4*60_000,RETRY_AFTER=60_000;
const ATTEMPT_KEY="login-qr-notification-attempt";
type Manager=Pick<BrowserLoginManager,"available"|"createNotification"|"pollNotification"|"notificationState"|"notificationQr"|"refreshNotificationQr"|"cancelNotification">;
export type NotificationLoginState={enabled:boolean;active:boolean;phase:"idle"|"waiting"|"verification"|"completed"|"stopped"|"unavailable";expiresAt:number|null;lastSentAt:number|null;message:string};
type Options={now?:()=>number;sendImage?:typeof sendWebhookImage};

/** Only the saved Webhook receives QR crops. It never receives a page screenshot or Cookie. */
export class LoginQrNotifications{
 private readonly now:()=>number;
 private readonly sendImage:typeof sendWebhookImage;
 private busy=false;
 private stopped=false;
 private job:BrowserLoginPublic|null=null;
 private configuration="";
 private nextAttemptAt=0;
 private sentImage="";
 private failureLogged=false;
 private verificationNoticeSent=false;
 private state:NotificationLoginState={enabled:false,active:false,phase:"idle",expiresAt:null,lastSentAt:null,message:"登录二维码推送未启用"};
 constructor(private readonly store:Store,private readonly engine:Pick<Engine,"notify">,private readonly browser:Manager,options:Options={}){this.now=options.now??Date.now;this.sendImage=options.sendImage??sendWebhookImage}
 private snapshot(){
  const settings=this.store.settings(),login=this.store.loginState();
  if(!this.store.initialized||!settings.qrNotificationEnabled||!settings.webhookEnabled||!this.store.get("secret:webhookUrl"))return null;
  let webhook:string;try{webhook=validateWebhookUrl(this.store.secret("webhookUrl"))}catch{return null}
  const key=createHash("sha256").update(JSON.stringify([this.store.get("credential-generation")||"0",webhook])).digest("hex");
  return {webhook,key,expired:login.configured&&login.valid===false};
 }
 private matches(key:string){const current=this.snapshot();return !this.stopped&&!!current&&current.key===key&&current.expired}
 status():NotificationLoginState{
  const enabled=!!this.snapshot();
  if(!enabled)return {...this.state,enabled:false,active:false,phase:"idle",expiresAt:null,message:"登录二维码推送未启用"};
  if(!this.browser.available)return {...this.state,enabled:true,active:false,phase:"unavailable",expiresAt:null,message:"浏览器服务不可用，暂时无法取得登录二维码"};
  const login=this.store.loginState();
  const message=this.state.phase==="idle"?(!login.configured?"首次登录请使用完整浏览器登录；已有凭据确认失效后才自动推送二维码":login.valid===true?"企微登录有效，无需推送二维码":"已启用登录失效二维码推送，等待后台检查"):this.state.message;
  return {...this.state,enabled:true,active:!!this.job&&this.state.active,message};
 }
 private async release(){const job=this.job;this.job=null;if(job)await this.browser.cancelNotification(job.id).catch(()=>{})}
 private reset(phase:NotificationLoginState["phase"],message:string){this.state={...this.state,active:false,phase,expiresAt:null,message}}
 private async notice(message:string){await this.engine.notify(message).catch(()=>{})}
 async stop(){this.stopped=true;await this.release();this.reset("stopped","二维码推送已停止")}
 async resend(){
  if(this.busy)throw new AppError(409,"JOB_RUNNING","二维码推送正在处理，请稍后重试");
  const snapshot=this.snapshot();
  if(!snapshot)throw new AppError(409,"QR_NOTIFICATION_DISABLED","请先启用群机器人 Webhook 和登录二维码推送");
  if(!this.browser.available)throw new AppError(503,"BROWSER_UNAVAILABLE","浏览器服务不可用，请检查浏览器容器");
  if(!snapshot.expired)throw new AppError(409,"LOGIN_NOT_EXPIRED","请先检查企微登录状态；首次登录请使用完整浏览器登录");
  if(this.job)throw new AppError(409,"QR_LOGIN_ACTIVE","本轮二维码登录仍在等待，请扫码或继续当前登录页面");
  this.store.set(ATTEMPT_KEY,"");this.configuration="";this.nextAttemptAt=0;this.stopped=false;
  await this.tick();return this.status();
 }
 async tick(){
  if(this.stopped||this.busy)return;
  this.busy=true;
  try{await this.advance()}finally{this.busy=false}
 }
 private async advance(){
  const snapshot=this.snapshot();
  if(!snapshot){await this.release();this.configuration="";if(this.store.get(ATTEMPT_KEY))this.store.set(ATTEMPT_KEY,"");this.reset("idle","登录二维码推送未启用");return}
  if(!snapshot.expired){
   if(this.job){await this.release();this.reset("completed","企微登录已恢复，已停止二维码推送")}
   else if(this.state.phase!=="completed")this.reset("idle","登录正常时不发送二维码；首次登录请使用完整浏览器登录");
   return;
  }
  if(!this.browser.available){this.reset("unavailable","浏览器服务不可用，暂时无法取得登录二维码");return}
  if(this.configuration&&this.configuration!==snapshot.key){await this.release();this.reset("idle","推送配置已变化，正在重新准备登录二维码")}
  this.configuration=snapshot.key;
  if(!this.job&&this.state.phase==="verification"&&this.state.expiresAt!==null&&this.now()>=this.state.expiresAt)this.reset("stopped","此前接管的登录等待已结束，可重新推送二维码");
  if(this.job&&this.state.expiresAt!==null&&this.now()>=this.state.expiresAt){await this.release();this.reset("stopped","本轮 15 分钟等待已结束，可点击重新推送");await this.notice("企微登录二维码本轮等待已结束。请在 IP 助手管理页重新推送，或打开完整浏览器登录。");return}
  if(this.now()<this.nextAttemptAt)return;
  try{
   if(!this.job){
    if(this.store.get(ATTEMPT_KEY)===snapshot.key){if(!["verification","completed"].includes(this.state.phase))this.reset("stopped","本轮等待已结束，点击重新推送可开始新一轮");return}
    const created=await this.browser.createNotification();
    if(!this.matches(snapshot.key)){await this.browser.cancelNotification(created.id).catch(()=>{});return}
    this.job=created;this.sentImage="";this.failureLogged=false;this.verificationNoticeSent=false;
    this.store.set(ATTEMPT_KEY,snapshot.key);
    this.state={enabled:true,active:true,phase:"waiting",expiresAt:Math.min(created.expiresAt,this.now()+ROUND_TTL),lastSentAt:null,message:"正在取得登录二维码；本轮最多等待 15 分钟"};
   }
   const job=this.job;
   const result=await this.browser.pollNotification(job.id);
   if(result.status==="success"){
    this.job=null;this.reset("completed","企微登录已验证并保存，已停止二维码推送");
    await this.notice("企微登录已恢复，登录凭据已验证并保存，已停止二维码推送。");return;
   }
   if(!this.matches(snapshot.key)){await this.release();return}
   if(result.status!=="waiting"){await this.release();this.reset("stopped","本轮登录会话已结束，可重新推送二维码");return}
   let state=await this.browser.notificationState(job.id);
   if(!this.matches(snapshot.key))return;
   if(state.phase==="verification"){
    this.state={...this.state,phase:"verification",message:"扫码后需要手机确认或短信验证，请打开管理页继续当前登录"};
    if(!this.verificationNoticeSent){this.verificationNoticeSent=true;await this.notice("企微登录需要手机确认或短信验证。请打开 IP 助手管理页，点击“继续群二维码登录”；当前验证页面会保留，不再刷新二维码。")}return;
   }
   if(state.phase!=="qr"){this.state={...this.state,message:"等待官方登录页面准备二维码或完成验证"};return}
   if(state.expired||state.qrAgeMs!==null&&state.qrAgeMs>=REFRESH_AFTER){
    state=await this.browser.refreshNotificationQr(job.id);
    if(!this.matches(snapshot.key)||state.phase!=="qr"||state.expired)return;
   }
   const image=await this.browser.notificationQr(job.id);
   if(!this.matches(snapshot.key))return;
   const fingerprint=createHash("sha256").update(image).digest("hex");
   if(fingerprint===this.sentImage)return;
   await this.sendImage(snapshot.webhook,image);
   if(!this.matches(snapshot.key))return;
   this.sentImage=fingerprint;this.failureLogged=false;this.nextAttemptAt=0;
   this.state={...this.state,active:true,phase:"waiting",lastSentAt:this.now(),message:"登录二维码已推送；未扫码时约 4 分钟重新获取并推送，旧消息中的二维码会失效"};
   this.store.log("info","notice.login_qr_sent","登录二维码已发送到已配置的群机器人；未记录图片或登录凭据");
  }catch(error){
   if(isAppError(error)&&error.code==="BROWSER_NOT_FOUND"){
    this.job=null;this.state={...this.state,active:false,phase:"verification",message:"登录会话已交由管理页面继续，本轮不再推送二维码"};return;
   }
   if(!this.matches(snapshot.key)){await this.release();return}
   if(isAppError(error)&&["NOTIFICATION_DISABLED","CREDENTIAL_CHANGED","BROWSER_EXPIRED","BROWSER_ENDED"].includes(error.code)){
    await this.release();this.reset("stopped","登录会话或推送配置已变化，请在管理页检查");return;
   }
   this.nextAttemptAt=this.now()+RETRY_AFTER;
   this.state={...this.state,phase:this.job?this.state.phase:"unavailable",message:"暂时无法取得或推送二维码，将稍后重试；也可使用管理页登录"};
   if(!this.failureLogged){this.failureLogged=true;this.store.log("warn","notice.login_qr_failed","登录二维码获取或推送未完成，请检查浏览器和群机器人配置")}
  }
 }
}

import {Store} from "./store";
import {AppError,isAppError} from "./errors";
import {checkLogin,validateCookie,isWecomError} from "./wecom";
import {detectPublicIPv4} from "./public-ip";
import {saveTrustedIps,syncApps} from "./wecom";
import {sendWebhook} from "./notifications";
import {BotController} from "./bot";
import {appId} from "./validation";
const IP_UPDATE_FAILURE_REASONS=new Set(["INVALID_INPUT","INVALID_COOKIE","NETWORK","REMOTE_HTTP","LOGIN_EXPIRED","UNEXPECTED_RESPONSE","RESPONSE_TOO_LARGE","REMOTE_REJECTED","REMOTE_MISMATCH"]);
export class Engine{
 private busy=false;private timer:ReturnType<typeof setInterval>|null=null;private lastIpCheck=0;private lastLoginCheck=0;readonly bot:BotController;
 private loginQr:{tick:()=>Promise<void>;stop:()=>Promise<void>}|null=null;
 constructor(readonly store:Store,private deps={checkLogin,detectPublicIPv4,saveTrustedIps,syncApps,sendWebhook}){
  this.bot=new BotController({getConfig:()=>{const s=store.settings();return {enabled:store.initialized&&s.botEnabled,botId:store.secret("botId"),botSecret:store.secret("botSecret"),allowedUsers:s.botAllowedUsers,notificationChatId:s.botNotificationChatId}},onCommand:async command=>command==="update"?(await this.run(true)).message:this.summary(),log:(level,event,message)=>store.log(level,event,message)});
 }
 assertIdle(){if(this.busy)throw new AppError(409,"JOB_RUNNING","后台任务正在执行，请稍后再修改配置")}
 summary(){const login=this.store.loginState();return "当前公网 IP："+(this.store.get("public-ip")||"未检测")+"；企微登录："+(login.valid?"正常":"需要检查")+"；启用应用："+this.store.apps().filter(x=>x.enabled).length}
 start(){if(this.timer)return;this.bot.start();this.timer=setInterval(()=>{void this.tick()},15000);this.timer.unref()}
 setLoginQrController(controller:{tick:()=>Promise<void>;stop:()=>Promise<void>}){this.loginQr=controller}
 stop(){if(this.timer)clearInterval(this.timer);this.timer=null;this.bot.stop();void this.loginQr?.stop().catch(()=>{})}
 private async exclusively<T>(fn:()=>Promise<T>){this.assertIdle();this.busy=true;try{return await fn()}finally{this.busy=false}}
 async notify(message:string){const s=this.store.settings();const prior=this.store.get("last-notice");const now=Date.now();if(prior){const x=JSON.parse(prior) as {message:string,at:number};if(x.message===message&&now-x.at<3600000)return}this.store.set("last-notice",JSON.stringify({message,at:now}));let fail=false;if(s.webhookEnabled){try{await this.deps.sendWebhook(this.store.secret("webhookUrl"),message)}catch{fail=true}}if(s.botEnabled){try{await this.bot.notify(message)}catch{fail=true}}if(fail)this.store.log("warn","notice.failed","通知发送失败，请检查通知配置和网络")}
 async loginCheck(){return this.exclusively(()=>this.checkStoredLogin())}
 async importCookie(cookie:string,authorize:()=>void){return this.exclusively(async()=>{
  authorize();
  const normalized=validateCookie(cookie);
  const generation=this.store.get("credential-generation")||"0";
  let result:{valid:boolean};
  try{result=await this.deps.checkLogin(normalized)}catch(error){
   authorize();
   const allowedReasons=new Set(["NETWORK","REMOTE_HTTP","UNEXPECTED_RESPONSE","RESPONSE_TOO_LARGE","REMOTE_REJECTED"]);
   const reason=isWecomError(error)&&allowedReasons.has(error.code)?error.code:"UNCONFIRMED";
   throw new AppError(502,"COOKIE_CHECK_FAILED","暂时无法验证企业微信登录凭据（"+reason+"），请稍后重试；已保存的凭据未修改");
  }
  authorize();
  if((this.store.get("credential-generation")||"0")!==generation)throw new AppError(409,"CREDENTIAL_CHANGED","登录配置已变化，请重新验证并导入")
  if(result.valid!==true)throw new AppError(400,"COOKIE_REJECTED","Cookie 未通过企业微信登录校验，请重新登录后复制完整 Cookie；已保存的凭据未修改")
  this.store.transaction(()=>{
   authorize();
   if((this.store.get("credential-generation")||"0")!==generation)throw new AppError(409,"CREDENTIAL_CHANGED","登录配置已变化，请重新验证并导入")
   this.store.setSecret("cookie",normalized);
   this.store.setLoginState(true);
   this.store.set("credential-generation",String(Number(generation)+1));
  });
  this.lastLoginCheck=Date.now();
  this.store.log("info","wecom.cookie_saved","企微登录凭据已通过校验并加密保存");
  return {valid:true};
 })}
 private async checkStoredLogin(){const cookie=this.store.secret("cookie");if(!cookie){this.store.setLoginState(false);return {valid:false}}const result=await this.deps.checkLogin(cookie);const prior=this.store.loginState();this.store.setLoginState(result.valid);this.lastLoginCheck=Date.now();this.store.log(result.valid?"info":"warn","wecom.login_check",result.valid?"企微登录校验通过":"企微登录已失效，请在管理页面重新扫码");if(!result.valid&&prior.valid!==false)await this.notify("企微管理员登录已失效，请打开 IP 助手管理页面重新扫码。");return result}
 async sync(){return this.exclusively(async()=>{const cookie=this.store.secret("cookie");if(!cookie)throw new AppError(409,"NO_CREDENTIAL","请先配置企微登录");const apps=await this.deps.syncApps(cookie);let count=0;for(const item of apps){try{appId(item.id)}catch{continue}if(this.store.addApp(item.id,item.name.slice(0,100)||item.id,false))count++}this.store.log("info","apps.sync","应用列表已同步，新导入的应用默认停用");return {count}})}
 async run(force=false){return this.exclusively(async()=>{
  const settings=this.store.settings();if(!settings.allowManagedIpReplace)throw new AppError(409,"MANAGED_IP_CONFIRMATION","请先在设置中确认可信 IP 列表的接管方式，并填写其他需要保留的 IP");
  const apps=this.store.apps().filter(x=>x.enabled);if(!apps.length)throw new AppError(409,"NO_APPS","请先添加并启用应用");
  const cookie=this.store.secret("cookie");if(!cookie)throw new AppError(409,"NO_CREDENTIAL","请先配置企微登录");
  let ip:string;
  try{ip=await this.deps.detectPublicIPv4()}catch(error){
   // Only the detector's branded, sanitized diagnostic can cross this boundary.
   // Unexpected provider/fetch exceptions may contain headers, URLs or secrets.
   const failure=isAppError(error)&&error.code==="PUBLIC_IP_UNCONFIRMED"?error:new AppError(502,"PUBLIC_IP_UNCONFIRMED","公网 IPv4 检测未获得至少两个一致结果，请检查容器 DNS 和外网 HTTPS 连接；本次未更新可信 IP");
   this.store.log("warn","ip.detection_failed","公网 IPv4 检测未确认，本次未更新可信 IP；请检查检测源、容器 DNS 和 HTTPS 连接");
   throw failure;
  }
  this.store.set("public-ip",ip);this.lastIpCheck=Date.now();
  const ips=[...new Set([...settings.pinnedIps,ip])].sort();const pending=apps.filter(x=>force||JSON.stringify([...x.trustedIps].sort())!==JSON.stringify(ips));
  if(!pending.length){this.store.set("last-run",new Date().toISOString());return {message:"公网 IP 与应用配置均未变化，无需更新"}}
  const login=await this.checkStoredLogin();if(!login.valid)throw new AppError(409,"LOGIN_EXPIRED","企微登录已失效，请重新扫码");
  let successes=0,failures=0;const failedApplications:string[]=[];
  for(const app of pending){try{await this.deps.saveTrustedIps(cookie,app.id,ips);this.store.recordAppIps(app.id,ips);successes++;this.store.log("info","ip.updated","已更新应用 "+app.id+" 的可信 IP")}catch(error){const reason=isWecomError(error)&&IP_UPDATE_FAILURE_REASONS.has(error.code)?error.code:"UNCONFIRMED";failures++;failedApplications.push(app.id+"="+reason);this.store.log("error","ip.update_failed","应用 "+app.id+" 更新失败（"+reason+"），保留本地上次成功状态")}}
  this.store.set("last-run",new Date().toISOString());const message="公网 IP："+ip+"，更新成功 "+successes+" 个应用，失败 "+failures+" 个。"+(failures?"失败应用："+failedApplications.join("，")+"。":"");await this.notify(message);
  if(failures)throw new AppError(502,"PARTIAL_UPDATE",message);return {message};
 })}
 async tick(){if(!this.store.initialized)return;try{await this.loginQr?.tick()}catch{this.store.log("warn","notice.login_qr_failed","登录二维码任务未完成，请检查浏览器和通知配置")}if(this.busy)return;const s=this.store.settings(),now=Date.now();try{if(s.autoUpdate&&now-this.lastIpCheck>=s.checkIntervalMinutes*60000){this.lastIpCheck=now;await this.run()}else if(this.store.secret("cookie")&&now-this.lastLoginCheck>=s.loginCheckIntervalMinutes*60000){this.lastLoginCheck=now;await this.loginCheck()}}catch{this.store.log("warn","scheduler.failed","计划任务未完成，请检查企微登录、IP 检测和应用配置")}}
}

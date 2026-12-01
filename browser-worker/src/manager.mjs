import {chromium} from "playwright-core";
import {WorkerError,invalid} from "./errors.mjs";
import {createNetworkPolicy,allowedUrl,START_URL} from "./policy.mjs";
import {typeRemoteText} from "./keyboard.mjs";
import {chromiumLaunchOptions} from "./launch.mjs";
import {inspectLoginPage,qrImageSafe,qrImagePng,validateQrPng} from "./login-state.mjs";
export const WIDTH=1280,HEIGHT=800,SESSION_TTL=15*60_000,IDLE_TTL=90_000;
const KEYS=new Set(["Tab","Shift+Tab","Enter","Backspace","Delete","Escape","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","Control+A"]);
export function validId(value){return typeof value==="string"&&/^[A-Za-z0-9_-]{32,128}$/.test(value)}
function coord(value,max){return typeof value==="number"&&Number.isFinite(value)&&value>=0&&value<max}
export function validateInput(value){
 if(!value||typeof value!=="object"||Array.isArray(value))throw invalid();
 const keys=Object.keys(value);let allowed;
 switch(value.kind){
  case "click":allowed=["kind","x","y"];if(!coord(value.x,WIDTH)||!coord(value.y,HEIGHT))throw invalid();break;
  case "pointer":allowed=["kind","action","x","y"];if(!["down","move","up"].includes(value.action)||!coord(value.x,WIDTH)||!coord(value.y,HEIGHT))throw invalid();break;
  case "text":allowed=["kind","text"];if(typeof value.text!=="string"||value.text.length<1||value.text.length>1024||Buffer.byteLength(value.text)>4096||value.text.includes("\0"))throw invalid();break;
  case "key":allowed=["kind","key"];if(!KEYS.has(value.key))throw invalid("不支持此按键");break;
  case "scroll":allowed=["kind","deltaX","deltaY"];if(!Number.isInteger(value.deltaX)||!Number.isInteger(value.deltaY)||Math.abs(value.deltaX)>1600||Math.abs(value.deltaY)>1600)throw invalid();break;
  default:throw invalid();
 }
 if(keys.some(x=>!allowed.includes(x)))throw invalid();return value;
}
function cookieString(items){
 const chosen=new Map();
 for(const item of items){
  if(typeof item?.name!=="string"||typeof item.value!=="string"||!item.name||!item.value)continue;
  if(!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(item.name)||! /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(item.value))continue;
  if(chosen.has(item.name)&&chosen.get(item.name)!==item.value)throw new WorkerError(409,"AMBIGUOUS_COOKIE","登录 Cookie 存在冲突，请重新登录");
  chosen.set(item.name,item.value);
 }
 if(["wwrtx.sid","wwrtx.ltype","wwrtx.refid"].some(k=>!chosen.get(k)))return null;
 const value=[...chosen].map(([k,v])=>k+"="+v).join("; ");if(value.length>16384)throw new WorkerError(413,"COOKIE_TOO_LARGE","登录 Cookie 内容过大");return value;
}
export class BrowserManager{
 constructor({launch=options=>chromium.launch(options),now=Date.now,networkPolicy=createNetworkPolicy(),log=()=>{},environment=process.env,loginInspector=inspectLoginPage,qrSafety=qrImageSafe}={}){this.launchOptions=chromiumLaunchOptions(environment);this.launch=launch;this.now=now;this.networkPolicy=networkPolicy;this.log=log;this.loginInspector=loginInspector;this.qrSafety=qrSafety;this.active=null;this.starting=false;this.closing=null;this.stopped=false;this.timer=setInterval(()=>void this.cleanup(),5000);this.timer.unref()}
 metadata(session){return{id:session.id,width:WIDTH,height:HEIGHT,expiresAt:session.expiresAt,status:"active"}}
 live(id,{touch=true}={}){
  const s=this.active;
  if(!s||s.id!==id||s.closing||s.expiresAt<=this.now()||this.now()-s.lastSeen>=IDLE_TTL){if(s&&(s.expiresAt<=this.now()||this.now()-s.lastSeen>=IDLE_TTL))void this.close(s.id);throw new WorkerError(404,"SESSION_NOT_FOUND","浏览器会话不存在或已过期")}
  if(s.creating)throw new WorkerError(409,"SESSION_STARTING","浏览器仍在启动");if(touch)s.lastSeen=this.now();return s;
 }
 async cleanup(){if(this.closing)await this.closing;const s=this.active;if(s&&(s.expiresAt<=this.now()||this.now()-s.lastSeen>=IDLE_TTL))await this.close(s.id)}
 async create(id){
  if(!validId(id))throw invalid();if(this.stopped)throw new WorkerError(503,"WORKER_STOPPING","浏览器服务正在停止");
  await this.cleanup();if(this.active||this.starting)throw new WorkerError(409,"SESSION_BUSY","已有浏览器会话，请先结束或等待过期");this.starting=true;
  const s={id,createdAt:this.now(),expiresAt:this.now()+SESSION_TTL,lastSeen:this.now(),creating:true,closing:false,browser:null,context:null,pages:[],page:null,queue:Promise.resolve(),pending:0,pointerDown:false,screenshotBusy:false,inputTimes:[],qrObservedAt:null,qrFingerprint:null,qrCaptureBusy:false};this.active=s;
  try{
   s.browser=await this.launch({...this.launchOptions,args:[...this.launchOptions.args]});
   if(this.active!==s||s.closing){await s.browser.close().catch(()=>{});throw new WorkerError(404,"SESSION_NOT_FOUND","浏览器会话已取消")}
   s.browser.on("disconnected",()=>{if(this.active===s){this.active=null;s.closing=true}});
   s.context=await s.browser.newContext({viewport:{width:WIDTH,height:HEIGHT},screen:{width:WIDTH,height:HEIGHT},deviceScaleFactor:1,locale:"zh-CN",timezoneId:"Asia/Shanghai",acceptDownloads:false,ignoreHTTPSErrors:false,serviceWorkers:"block",permissions:[],colorScheme:"light"});
   s.context.setDefaultTimeout(5000);s.context.setDefaultNavigationTimeout(20000);
   await s.context.clearPermissions();
   await s.context.route("**/*",async route=>{try{const request=route.request();const navigation=request.isNavigationRequest()&&request.frame()===request.frame().page().mainFrame();if(this.active!==s||s.closing||!await this.networkPolicy(request.url(),{navigation}))return await route.abort("blockedbyclient");await route.continue()}catch{try{await route.abort("blockedbyclient")}catch{}}});
   await s.context.routeWebSocket("**/*",async socket=>{try{if(this.active!==s||s.closing||!await this.networkPolicy(socket.url(),{websocket:true})){await socket.close({code:1008,reason:"Destination not allowed"});return}socket.connectToServer()}catch{try{await socket.close({code:1008,reason:"Destination not allowed"})}catch{}}});
   s.context.on("page",page=>{void this.attachPage(s,page)});
   const page=await s.context.newPage();await this.attachPage(s,page);
   await page.goto(START_URL,{waitUntil:"domcontentloaded",timeout:20000});
   if(this.active!==s||s.closing)throw new WorkerError(404,"SESSION_NOT_FOUND","浏览器会话已取消");
   s.creating=false;this.log("session.started");return this.metadata(s);
  }catch(error){await this.close(id);if(error instanceof WorkerError)throw error;this.log("session.start_failed");throw new WorkerError(503,"BROWSER_START_FAILED","隔离浏览器无法启动，请检查浏览器依赖、沙箱权限和外网连接")}finally{this.starting=false}
 }
 async attachPage(s,page){
  if(s.pages.includes(page))return;if(this.active!==s||s.closing||s.pages.filter(p=>!p.isClosed()).length>=3){await page.close().catch(()=>{});return}
  s.pages.push(page);s.page=page;
  page.on("close",()=>{s.pages=s.pages.filter(p=>p!==page);if(s.page===page)s.page=s.pages.filter(p=>!p.isClosed()).at(-1)||null});
  page.on("download",download=>void download.cancel().catch(()=>{}));
  page.on("dialog",dialog=>void dialog.dismiss().catch(()=>{}));
  page.on("framenavigated",frame=>{if(frame!==page.mainFrame())return;const url=frame.url();if(url==="about:blank")return;if(!allowedUrl(url,true)){void page.close().catch(()=>{});return}if(!s.page||s.page===page||s.page.isClosed())s.page=page});
 }
 get(id){return this.metadata(this.live(id))}
 currentPage(s){const page=s.page;if(!page||page.isClosed())throw new WorkerError(409,"PAGE_CLOSED","登录页面已关闭，请重新打开会话");return page}
 assertLoginPage(s,page){if(this.live(s.id,{touch:false})!==s)throw new WorkerError(404,"SESSION_NOT_FOUND","浏览器会话已取消");if(this.currentPage(s)!==page)throw new WorkerError(409,"PAGE_CHANGED","登录页面已切换，请重试")}
 async inspectLogin(s,page){this.assertLoginPage(s,page);const inspection=await this.loginInspector(page);this.assertLoginPage(s,page);return inspection}
 observeQr(s,inspection){
  if(inspection.phase!=="qr")return{phase:inspection.phase,qrAgeMs:null,expired:false};
  if(inspection.fingerprint&&(s.qrObservedAt===null||s.qrFingerprint!==inspection.fingerprint)){s.qrObservedAt=this.now();s.qrFingerprint=inspection.fingerprint}
  return{phase:"qr",qrAgeMs:s.qrObservedAt===null?null:Math.max(0,Math.floor(this.now()-s.qrObservedAt)),expired:inspection.expired===true};
 }
 async loginState(id){const s=this.live(id),page=this.currentPage(s);return this.observeQr(s,await this.inspectLogin(s,page))}
 async qrcode(id){
  const s=this.live(id);if(s.qrCaptureBusy)throw new WorkerError(429,"QR_CAPTURE_BUSY","二维码图像仍在处理");s.qrCaptureBusy=true;
  try{
   const page=this.currentPage(s),before=await this.inspectLogin(s,page);this.observeQr(s,before);
   if(before.phase!=="qr"||before.expired||!before.image||!await this.qrSafety(before,page,WIDTH,HEIGHT))throw new WorkerError(409,"QR_NOT_AVAILABLE","当前不是可安全分享的未扫码登录二维码");
   this.assertLoginPage(s,page);const bytes=await qrImagePng(before);this.assertLoginPage(s,page);
   const after=await this.inspectLogin(s,page);
   if(after.phase!=="qr"||after.expired||after.fingerprint!==before.fingerprint||!await this.qrSafety(after,page,WIDTH,HEIGHT))throw new WorkerError(409,"QR_CHANGED","登录阶段或二维码已变化，请重试");
   this.assertLoginPage(s,page);return validateQrPng(bytes);
  }finally{s.qrCaptureBusy=false}
 }
 async refreshQr(id){
  const s=this.live(id);if(s.pending>=16)throw new WorkerError(429,"INPUT_BUSY","操作过于频繁，请稍后重试");s.pending++;
  const operation=s.queue.then(async()=>{
   const page=this.currentPage(s),inspection=await this.inspectLogin(s,page);
   if(inspection.phase!=="qr"||!inspection.frame)throw new WorkerError(409,"QR_REFRESH_FORBIDDEN","当前登录阶段不允许刷新二维码");
   if(!inspection.expired&&!await this.qrSafety(inspection,page,WIDTH,HEIGHT))throw new WorkerError(409,"QR_REFRESH_FORBIDDEN","当前登录阶段不允许刷新二维码");
   this.assertLoginPage(s,page);if(s.pointerDown){await page.mouse.up();s.pointerDown=false}
   try{await inspection.frame.goto(inspection.frame.url(),{waitUntil:"domcontentloaded",timeout:20000})}catch{this.assertLoginPage(s,page);throw new WorkerError(502,"QR_REFRESH_FAILED","官方登录二维码暂时无法刷新")}
   this.assertLoginPage(s,page);s.qrObservedAt=null;s.qrFingerprint=null;
   return this.observeQr(s,await this.inspectLogin(s,page));
  });
  s.queue=operation.catch(()=>{});try{return await operation}finally{s.pending--}
 }
 async screenshot(id){
  const s=this.live(id);if(s.screenshotBusy)throw new WorkerError(429,"SCREENSHOT_BUSY","截图仍在处理");s.screenshotBusy=true;
  try{const bytes=await this.currentPage(s).screenshot({type:"jpeg",quality:70,fullPage:false,timeout:7000,animations:"disabled",caret:"initial"});this.live(id,{touch:false});if(bytes.length>2*1024*1024)throw new WorkerError(413,"SCREENSHOT_TOO_LARGE","浏览器画面过大");return bytes}
  finally{s.screenshotBusy=false}
 }
 async input(id,value){
  validateInput(value);const s=this.live(id);const now=this.now();s.inputTimes=s.inputTimes.filter(x=>now-x<10000);if(s.pending>=16||s.inputTimes.length>=240)throw new WorkerError(429,"INPUT_BUSY","操作过于频繁，请稍后重试");s.inputTimes.push(now);s.pending++;
  const assertSession=()=>{if(this.live(id,{touch:false})!==s)throw new WorkerError(404,"SESSION_NOT_FOUND","浏览器会话已取消")};
  const operation=s.queue.then(async()=>{assertSession();const page=this.currentPage(s);
   if(value.kind==="click"){if(s.pointerDown){await page.mouse.up();s.pointerDown=false}await page.mouse.click(value.x,value.y)}
   else if(value.kind==="pointer"){await page.mouse.move(value.x,value.y);if(value.action==="down"){if(!s.pointerDown){await page.mouse.down();s.pointerDown=true}}else if(value.action==="up"&&s.pointerDown){await page.mouse.up();s.pointerDown=false}}
   else if(value.kind==="text")await typeRemoteText(page,value.text,{assertCurrent:()=>{assertSession();if(this.currentPage(s)!==page)throw new WorkerError(409,"PAGE_CHANGED","登录页面已切换，请重新选择输入框")},onTimeout:()=>{if(this.active===s)return this.close(id)}});
   else if(value.kind==="key")await page.keyboard.press(value.key);
   else await page.mouse.wheel(value.deltaX,value.deltaY);
   assertSession();return{ok:true};
  });
  s.queue=operation.catch(()=>{});try{return await operation}finally{s.pending--}
 }
 async cookie(id){const s=this.live(id);const values=await s.context.cookies(START_URL);this.live(id,{touch:false});return{cookie:cookieString(values)}}
 async close(id){
  const s=this.active;if(!s||s.id!==id)return{ok:true};s.closing=true;this.active=null;
  const closing=(async()=>{try{await s.context?.close().catch(()=>{});await s.browser?.close().catch(()=>{})}finally{this.log("session.closed")}})();this.closing=closing;try{await closing}finally{if(this.closing===closing)this.closing=null}return{ok:true};
 }
 async stop(){this.stopped=true;clearInterval(this.timer);if(this.active)await this.close(this.active.id)}
}

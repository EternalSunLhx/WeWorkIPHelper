import {NextRequest,NextResponse} from "next/server";
import {getRuntime} from "@/lib/runtime";
import {AppError,badRequest,isAppError} from "@/lib/errors";
import {requireHost,requireOrigin,sessionAuth,requireCsrf,setSession,clearSession,setup,login,changePassword} from "@/lib/auth";
import {record,string,appId,bool,parsedSettings,verifyName,verifyContent} from "@/lib/validation";
import {validateCookie,createQr,pollQr,cancelQr,isWecomError} from "@/lib/wecom";
import {getBrowserLoginManager} from "@/lib/browser-login";
export const runtime="nodejs";export const dynamic="force-dynamic";
function json(value:unknown,status=200){return NextResponse.json(value,{status,headers:{"Cache-Control":"no-store, max-age=0","Pragma":"no-cache"}})}
async function body(request:Request){
 if(!request.headers.get("content-type")?.toLowerCase().startsWith("application/json"))throw new AppError(415,"JSON_REQUIRED","仅接受 JSON 请求");
 if(Number(request.headers.get("content-length")||0)>65536)throw new AppError(413,"BODY_TOO_LARGE","请求内容过大");
 const reader=request.body?.getReader();if(!reader)throw badRequest();const chunks:Uint8Array[]=[];let total=0;
 try{while(true){const x=await reader.read();if(x.done)break;total+=x.value.byteLength;if(total>65536){await reader.cancel();throw new AppError(413,"BODY_TOO_LARGE","请求内容过大")}chunks.push(x.value)}}finally{reader.releaseLock()}
 try{return record(JSON.parse(Buffer.concat(chunks).toString("utf8")))}catch(e){if(isAppError(e))throw e;throw badRequest("JSON 格式不正确")}
}
async function dispatch(request:NextRequest,context:{params:Promise<{path:string[]}>}){
 const {path}=await context.params;const p=path.join("/"),method=request.method;
 if(p==="health"&&method==="GET")return json({ok:true});
 requireHost(request);
 const {store,engine,loginQr}=getRuntime();
 if(p==="bootstrap"&&method==="GET")return json({initialized:store.initialized});
 if((p==="setup"||p==="login")&&method==="POST"){
  requireOrigin(request);const input=await body(request);
  if(p==="setup"){await setup(store,input.password,input.setupToken);return json({ok:true})}
  return setSession(json({ok:true}),await login(store,input.password));
 }
 const auth=sessionAuth(store,request);
 if(method!=="GET")requireCsrf(request,auth.csrfToken);
 const ensureLive=()=>{if(!store.session(auth.token))throw new AppError(401,"UNAUTHENTICATED","登录已失效，请重新登录")};
 const authenticatedBody=async()=>{const input=await body(request);ensureLive();engine.assertIdle();return input};
 const generation=()=>store.get("credential-generation")||"0";
 const bumpGeneration=()=>store.set("credential-generation",String(Number(generation())+1));
 if(path[0]==="browser-login"){
  const browser=getBrowserLoginManager(store,engine);
  const browserJson=async(operation:Promise<unknown>)=>{const result=await operation;ensureLive();return json(result)};
  if(path.length===1&&method==="GET")return browserJson(browser.status(auth.id));
  if(path.length===1&&method==="POST")return browserJson(browser.create(auth.id));
  if(path.length===2&&method==="DELETE")return browserJson(browser.cancel(auth.id,string(path[1],128)));
  if(path.length===3&&path[2]==="poll"&&method==="POST")return browserJson(browser.poll(auth.id,string(path[1],128)));
  if(path.length===3&&path[2]==="input"&&method==="POST"){const input=await body(request);ensureLive();return browserJson(browser.input(auth.id,string(path[1],128),input))}
  if(path.length===3&&path[2]==="screenshot"&&method==="GET"){
   const image=await browser.screenshot(auth.id,string(path[1],128));ensureLive();
   return new NextResponse(new Uint8Array(image),{headers:{"Content-Type":"image/jpeg","Cache-Control":"no-store, max-age=0","Pragma":"no-cache","X-Content-Type-Options":"nosniff"}});
  }
  throw new AppError(404,"NOT_FOUND","接口不存在");
 }
 if(p==="status"&&method==="GET")return json({authenticated:true,csrfToken:auth.csrfToken,publicIp:store.get("public-ip"),login:store.loginState(),lastRunAt:store.get("last-run"),version:"1.0.0"});
 if(p==="state"&&method==="GET")return json({notificationLogin:loginQr.status()});
 if(p==="notifications/login-qr/resend"&&method==="POST"){ensureLive();const state=await loginQr.resend();ensureLive();return json({notificationLogin:state})}
 if(p==="logout"&&method==="POST"){store.revoke(auth.token);store.log("info","auth.logout","管理员已退出，当前会话已撤销");return clearSession(json({ok:true}))}
 if(p==="password"&&method==="POST"){const input=await authenticatedBody();await changePassword(store,input.currentPassword,input.newPassword,()=>{ensureLive();engine.assertIdle()});return clearSession(json({ok:true}))}
 if(p==="apps"&&method==="GET")return json({apps:store.apps()});
 if(p==="apps"&&method==="POST"){const input=await authenticatedBody();const id=appId(input.id),name=string(input.name,100);if(!name)throw badRequest("应用名称不能为空");if(!store.addApp(id,name,input.enabled===undefined?false:bool(input.enabled)))throw new AppError(409,"APP_EXISTS","该应用 ID 已存在");store.log("info","apps.add","应用已添加");return json({ok:true},201)}
 if(path[0]==="apps"&&path.length===2&&["PATCH","DELETE"].includes(method)){engine.assertIdle();const id=appId(path[1]);if(method==="DELETE"){store.removeApp(id);store.log("info","apps.delete","应用已移除");return json({ok:true})}const input=await authenticatedBody();const existing=store.apps().find(x=>x.id===id);if(!existing)throw new AppError(404,"NOT_FOUND","应用不存在");const name=input.name===undefined?existing.name:string(input.name,100);if(!name)throw badRequest("应用名称不能为空");store.changeApp(id,name,input.enabled===undefined?existing.enabled:bool(input.enabled));return json({ok:true})}
 if(p==="apps/sync"&&method==="POST")return json(await engine.sync());
 if(p==="settings"&&method==="GET"){const s=store.settings();return json({...s,webhookConfigured:!!store.get("secret:webhookUrl"),botConfigured:!!store.get("secret:botId")&&!!store.get("secret:botSecret")})}
 if(p==="settings"&&method==="PUT"){
  const parsed=parsedSettings(await authenticatedBody(),store.settings());const s=parsed.settings;
  if(s.webhookEnabled&&!(parsed.secrets.webhookUrl||store.secret("webhookUrl")))throw badRequest("启用通知前请填写 Webhook");
  if(s.botEnabled&&!(parsed.secrets.botId||store.secret("botId"))||s.botEnabled&&!(parsed.secrets.botSecret||store.secret("botSecret")))throw badRequest("启用机器人前请填写 BotID 和 Secret");
  store.transaction(()=>{for(const [name,value]of Object.entries(parsed.secrets))store.setSecret(name,value);store.setSettings(s)});
  engine.bot.reconcile();store.log("info","settings.saved","运行设置已保存");return json({ok:true});
 }
 if(p==="credentials"&&method==="POST"){const input=await authenticatedBody();const cookie=validateCookie(string(input.cookie,16384));await engine.importCookie(cookie,ensureLive);return json({ok:true})}
 if(p==="credentials"&&method==="DELETE"){engine.assertIdle();store.transaction(()=>{store.setSecret("cookie","");store.setLoginState(null);bumpGeneration()});store.log("info","wecom.cookie_removed","企微登录凭据已移除");return json({ok:true})}
 if(p==="login/check"&&method==="POST")return json(await engine.loginCheck());
 if(p==="run"&&method==="POST"){const input=await authenticatedBody();return json(await engine.run(input.force===undefined?false:bool(input.force)))}
 if(p==="qr"&&method==="POST"){engine.assertIdle();const epoch=generation();const owner=auth.id+":"+epoch;const result=await createQr(owner);try{ensureLive();if(generation()!==epoch)throw new AppError(409,"CREDENTIAL_CHANGED","登录配置已变化，请重新获取二维码")}catch(e){cancelQr(owner,result.id);throw e}return json(result)}
 if(path[0]==="qr"&&path.length===3&&path[2]==="poll"&&method==="POST"){
  engine.assertIdle();const epoch=generation(),owner=auth.id+":"+epoch;const id=string(path[1],80);const result=await pollQr(owner,id);ensureLive();engine.assertIdle();
  if(generation()!==epoch){cancelQr(owner,id);throw new AppError(409,"CREDENTIAL_CHANGED","登录配置已变化，请重新获取二维码")}
  if(result.status==="success"&&result.cookie){store.transaction(()=>{store.setSecret("cookie",result.cookie!);store.setLoginState(true);bumpGeneration()});store.log("info","wecom.qr_login","扫码登录成功，凭据已加密保存")}
  return json({status:result.status});
 }
 if(path[0]==="qr"&&path.length===2&&method==="DELETE"){cancelQr(auth.id+":"+generation(),string(path[1],80));return json({ok:true})}
 if(p==="logs"&&method==="GET")return json({logs:store.logs()});
 if(p==="verification"&&method==="GET")return json({files:store.verification()});
 if(p==="verification"&&method==="PUT"){const input=await authenticatedBody();const name=verifyName(input.name),content=verifyContent(input.content);if(store.verification().length>=10&&!store.verification().some(x=>x.name===name))throw badRequest("最多保存 10 个验证文件");store.putVerification(name,content);return json({ok:true})}
 if(path[0]==="verification"&&path.length===2&&method==="DELETE"){store.deleteVerification(verifyName(path[1]));return json({ok:true})}
 throw new AppError(404,"NOT_FOUND","接口不存在");
}
async function handler(request:NextRequest,context:{params:Promise<{path:string[]}>}){try{return await dispatch(request,context)}catch(e){if(isAppError(e))return json({error:e.message,code:e.code},e.status);if(isWecomError(e))return json({error:e.message,code:e.code},e.code==="INVALID_COOKIE"?400:502);return json({error:"操作未完成，请检查配置或网络后重试",code:"OPERATION_FAILED"},500)}}
export {handler as GET,handler as POST,handler as PUT,handler as PATCH,handler as DELETE};

import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {randomBytes} from "node:crypto";
import http from "node:http";
if(process.env.IPHELPER_SMOKE_TEST_ONLY!=="1")throw new Error("Only run against a disposable isolated test container");
const origin=process.env.APP_ORIGIN;
const base="http://127.0.0.1:3000";let cookie="",csrf="";let checks=0;
for(let attempt=0;;attempt++){try{const ready=await fetch(base+"/api/health");if(ready.ok)break}catch{}if(attempt>=40)throw new Error("Test server did not become ready");await new Promise(resolve=>setTimeout(resolve,200))}
async function request(path,method="GET",payload,options={}){
 const headers={host:new URL(origin).host,...(method!=="GET"?{origin}:{}),...(cookie?{cookie}:{}),...(csrf?{"X-CSRF-Token":csrf}:{}),...(payload!==undefined?{"Content-Type":"application/json"}:{}),...options.headers};
 const res=await new Promise((resolve,reject)=>{const outgoing=http.request(base+path,{method,headers},incoming=>{const parts=[];incoming.on("data",part=>parts.push(part));incoming.on("end",()=>{const responseHeaders=new Headers();for(let i=0;i<incoming.rawHeaders.length;i+=2)responseHeaders.append(incoming.rawHeaders[i],incoming.rawHeaders[i+1]);resolve(new Response(Buffer.concat(parts),{status:incoming.statusCode,headers:responseHeaders}))})});outgoing.on("error",reject);outgoing.end(payload===undefined?undefined:JSON.stringify(payload))});
 const text=await res.text();let data;try{data=JSON.parse(text)}catch{data=text}
 return {res,data,text};
}
function ok(value,message){assert.ok(value,message);checks++}
let x=await request("/api/health");ok(x.res.status===200,"health");
x=await request("/");ok(x.res.status===200&&typeof x.data==="string","server-rendered home");
ok(x.res.headers.get("content-security-policy").includes("nonce-")&&!x.res.headers.get("content-security-policy").includes("cdn"),"nonce CSP");
ok(x.res.headers.get("x-content-type-options")==="nosniff","nosniff");
x=await request("/api/bootstrap");ok(x.data.initialized===false,"test directory must be fresh");
x=await request("/api/settings");ok(x.res.status===401,"anonymous settings denied");
x=await request("/api/state");ok(x.res.status===401,"anonymous notification metadata denied");
x=await request("/api/notifications/login-qr/resend","POST",{});ok(x.res.status===401,"anonymous QR resend denied");
const token=readFileSync("/app/data/setup-token","utf8").trim();const password=randomBytes(24).toString("base64url");
x=await request("/api/setup","POST",{setupToken:token,password});ok(x.res.status===200,"setup");
x=await request("/api/setup","POST",{setupToken:token,password});ok(x.res.status===409,"one-time setup");
x=await request("/api/login","POST",{password});ok(x.res.status===200,"login");
const setCookie=x.res.headers.getSetCookie()[0];ok(/httponly/i.test(setCookie)&&/samesite=strict/i.test(setCookie),"HttpOnly Strict");
cookie=setCookie.split(";")[0];x=await request("/api/status");ok(x.res.status===200&&x.data.authenticated,"session status");csrf=x.data.csrfToken;
x=await request("/api/state");ok(x.res.status===200&&x.data.notificationLogin.enabled===false&&x.data.notificationLogin.active===false&&!JSON.stringify(x.data).includes("webhookUrl"),"QR notification defaults off and metadata is private");
x=await request("/api/notifications/login-qr/resend","POST",{},{headers:{"X-CSRF-Token":""}});ok(x.res.status===403,"QR resend CSRF deny");
x=await request("/api/notifications/login-qr/resend","POST",{});ok(x.res.status===409&&x.data.code==="QR_NOTIFICATION_DISABLED","QR resend requires saved opt-in configuration");
x=await request("/api/settings","PUT",{autoUpdate:true},{headers:{"X-CSRF-Token":""}});ok(x.res.status===403,"CSRF deny");
x=await request("/api/settings","PUT",{autoUpdate:true},{headers:{origin:"https://attacker.invalid"}});ok(x.res.status===403,"Origin deny");
x=await request("/api/apps","POST",{id:"5629500000000000",name:"本地验证应用",enabled:false});ok(x.res.status===201,"add disabled app");
x=await request("/api/apps","POST",{id:"5629500000000000",name:"重复应用",enabled:false});ok(x.res.status===409,"duplicate app refused");
x=await request("/api/apps");ok(x.data.apps.length===1&&x.data.apps[0].enabled===false,"apps persisted");
x=await request("/api/run","POST",{});ok(x.res.status===409&&x.data.code==="MANAGED_IP_CONFIRMATION","IP replacement guarded: "+x.res.status+" "+x.data.code);
x=await request("/api/verification","PUT",{name:"WW_verify_preview.txt",content:"previewOnly"});ok(x.res.status===200,"verification save");
x=await request("/WW_verify_preview.txt");ok(x.res.status===200&&x.text==="previewOnly","exact public plain verification");
x=await request("/api/verification/WW_verify_preview.txt","DELETE");ok(x.res.status===200,"verification delete");
x=await request("/WW_verify_preview.txt");ok(x.res.status===404,"verification gone");
x=await request("/api/settings");ok(!("webhookUrl"in x.data)&&!("botSecret"in x.data)&&!("botId"in x.data),"secret fields absent");
x=await request("/api/logout","POST");ok(x.res.status===200,"logout");
x=await request("/api/status");ok(x.res.status===401,"revoked cookie denied");
writeFileSync("/app/data/preview-access.json",JSON.stringify({password,origin,note:"DISPOSABLE LOCAL TEST ONLY; production image has no default password"}),{mode:0o600});
console.log(JSON.stringify({ok:true,checks,realWecomRequests:0,secretsPrinted:false}));

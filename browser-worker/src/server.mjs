import http from "node:http";
import {readFileSync,lstatSync} from "node:fs";
import {createHash,timingSafeEqual} from "node:crypto";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {BrowserManager,validId} from "./manager.mjs";
import {WorkerError,invalid} from "./errors.mjs";
import {launchModeDetails} from "./launch.mjs";
export function loadControlKey(file=process.env.BROWSER_CONTROL_KEY_FILE||"/run/browser-control/control.key"){
 const info=lstatSync(file);if(!info.isFile()||info.isSymbolicLink()||process.platform!=="win32"&&(info.mode&0o077)!==0)throw new Error("Browser control key permissions invalid");
 const key=readFileSync(file,"utf8").trim();if(!/^[A-Za-z0-9_-]{43}$/.test(key)||Buffer.from(key,"base64url").length!==32||Buffer.from(key,"base64url").toString("base64url")!==key||new Set(key).size<16)throw new Error("Browser control key invalid");return key;
}
function json(response,value,status=200){response.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});response.end(JSON.stringify(value))}
function authenticated(request,key){const value=request.headers.authorization;if(typeof value!=="string"||!/^Bearer [A-Za-z0-9_-]{43}$/.test(value)||request.rawHeaders.filter((_,i)=>i%2===0&&request.rawHeaders[i].toLowerCase()==="authorization").length!==1)return false;const a=createHash("sha256").update(value.slice(7)).digest(),b=createHash("sha256").update(key).digest();return timingSafeEqual(a,b)}
async function body(request){
 if(!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"]||""))throw new WorkerError(415,"JSON_REQUIRED","请求必须使用 JSON");
 if(Number(request.headers["content-length"]||0)>16384)throw new WorkerError(413,"BODY_TOO_LARGE","请求内容过大");
 return new Promise((resolve,reject)=>{const chunks=[];let size=0,settled=false;request.on("data",chunk=>{if(settled)return;size+=chunk.length;if(size>16384){settled=true;reject(new WorkerError(413,"BODY_TOO_LARGE","请求内容过大"));return}chunks.push(chunk)});request.on("error",()=>{if(!settled){settled=true;reject(invalid())}});request.on("end",()=>{if(settled)return;settled=true;try{const value=JSON.parse(Buffer.concat(chunks).toString("utf8"));if(!value||typeof value!=="object"||Array.isArray(value))throw Error();resolve(value)}catch{reject(invalid())}})});
}
export function createServer({key,manager=new BrowserManager()}={}){
 if(!key||!/^[A-Za-z0-9_-]{43}$/.test(key))throw new Error("Control key required");
 const server=http.createServer({maxHeaderSize:8192,requestTimeout:15000,headersTimeout:5000,keepAliveTimeout:3000},async(request,response)=>{
  try{
   const url=new URL(request.url,"http://browser-worker.invalid");if(url.search||url.hash)throw invalid();
   if(url.pathname==="/health"&&request.method==="GET")return json(response,{ok:true});
   if(request.headers.origin||!authenticated(request,key))throw new WorkerError(401,"UNAUTHORIZED","浏览器控制请求未授权");
   if(url.pathname==="/sessions"&&request.method==="POST"){const input=await body(request);if(Object.keys(input).some(x=>x!=="id")||!validId(input.id))throw invalid();return json(response,await manager.create(input.id),201)}
   const match=/^\/sessions\/([A-Za-z0-9_-]{32,128})(?:\/(screenshot|input|cookie|login-state|qrcode|refresh-qr))?$/.exec(url.pathname);if(!match)throw new WorkerError(404,"NOT_FOUND","接口不存在");
   const [,id,operation]=match;
   if(!operation&&request.method==="GET")return json(response,manager.get(id));
   if(!operation&&request.method==="DELETE")return json(response,await manager.close(id));
   if(operation==="screenshot"&&request.method==="GET"){const bytes=await manager.screenshot(id);response.writeHead(200,{"Content-Type":"image/jpeg","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Content-Length":String(bytes.length)});return response.end(bytes)}
   if(operation==="input"&&request.method==="POST")return json(response,await manager.input(id,await body(request)));
   if(operation==="cookie"&&request.method==="GET")return json(response,await manager.cookie(id));
   if(operation==="login-state"&&request.method==="GET")return json(response,await manager.loginState(id));
   if(operation==="qrcode"&&request.method==="GET"){const bytes=await manager.qrcode(id);response.writeHead(200,{"Content-Type":"image/png","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Content-Length":String(bytes.length)});return response.end(bytes)}
   if(operation==="refresh-qr"&&request.method==="POST"){const input=await body(request);if(Object.keys(input).length)throw invalid();return json(response,await manager.refreshQr(id))}
   throw new WorkerError(405,"METHOD_NOT_ALLOWED","不支持此请求方式");
  }catch(error){if(response.headersSent){response.destroy();return}const known=error instanceof WorkerError;if(known&&error.status===413){response.setHeader("Connection","close");response.once("finish",()=>request.destroy())}json(response,{error:known?error.message:"浏览器操作未完成，请稍后重试",code:known?error.code:"BROWSER_OPERATION_FAILED"},known?error.status:500)}
 });
 server.maxRequestsPerSocket=100;server.on("clientError",(_error,socket)=>{socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")});
 server.on("close",()=>void manager.stop());return {server,manager};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{const key=loadControlKey();const {server,manager}=createServer({key});const port=Number(process.env.BROWSER_WORKER_PORT||3001);if(!Number.isInteger(port)||port<1||port>65535)throw Error();console.info("[browser-worker] "+JSON.stringify({...launchModeDetails(manager.launchOptions.chromiumSandbox),evidence:"requested-configuration-only"}));server.listen(port,"0.0.0.0",()=>console.info("[browser-worker] ready"));let stopping=false;for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>{if(stopping)return;stopping=true;server.close();void manager.stop().finally(()=>process.exit(0));setTimeout(()=>process.exit(1),10000).unref()})}catch(error){console.error(error instanceof WorkerError&&error.code==="INVALID_BROWSER_CONFIGURATION"?"[browser-worker] startup failed: CHROMIUM_SANDBOX must be exactly true or false":"[browser-worker] startup failed: verify control key file and configuration");process.exitCode=1}
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomBytes} from 'node:crypto';
import {BrowserManager,SESSION_TTL} from '../src/manager.mjs';
import {createServer} from '../src/server.mjs';
import {START_URL} from '../src/policy.mjs';
import {QR_FRAME_PATH,QR_IMAGE_PATH,inspectLoginPage,validateQrPng,MAX_QR_BYTES} from '../src/login-state.mjs';

const origin='https://work.weixin.qq.com',id='q'.repeat(43);
function png(size=64,width=192,height=192){const value=Buffer.alloc(size);Buffer.from([137,80,78,71,13,10,26,10]).copy(value);value.writeUInt32BE(width,16);value.writeUInt32BE(height,20);return value}
class Frame extends EventEmitter{
 constructor(target,parent=null){super();this.target=target;this.parent=parent;this.texts=[];this.inputs=[];this.images=[];this.visible=true;this.refreshes=0;this.frameBox={x:100,y:100,width:300,height:300};this.covered=false;this.element={getBoundingClientRect:()=>({left:100,top:100}),ownerDocument:{elementFromPoint:()=>this.covered?{}:this.element}}}
 url(){return this.target}parentFrame(){return this.parent}
 async frameElement(){return{isVisible:async()=>this.visible,boundingBox:async()=>this.frameBox,evaluate:async(fn,arg)=>fn(this.element,arg)}}
 getByText(query){return{first:()=>({isVisible:async()=>this.texts.some(text=>typeof query==='string'?text===query:query.test(text))})}}
 locator(selector){return{all:async()=>selector==='img'?this.images:this.inputs}}
 async goto(target){this.target=target;this.refreshes++;this.texts=['请使用手机扫码登录'];if(this.images[0])this.images[0].src=origin+QR_IMAGE_PATH+'?synthetic='+this.refreshes}
}
class Page extends Frame{
 constructor(){super(START_URL);this.closed=false;this.qr=new Frame(origin+QR_FRAME_PATH,this);this.qr.images=[new Image()];this.mouse={up:async()=>{}};this.keyboard={};this.fullScreenshots=0}
 mainFrame(){return this}frames(){return[this,this.qr]}isClosed(){return this.closed}
 async goto(target){this.target=target}async close(){this.closed=true;this.emit('close')}
 async screenshot(){this.fullScreenshots++;throw Error('A QR route must never capture a full page')}
}
class Image{
 constructor(){this.src=origin+QR_IMAGE_PATH+'?synthetic=original';this.visible=true;this.covered=false;this.box={x:140,y:150,width:192,height:192};this.bytes=png();this.captures=[];this.element={tagName:'IMG',complete:true,naturalWidth:192,naturalHeight:192,getBoundingClientRect:()=>({left:40,top:50,right:232,bottom:242,width:192,height:192}),ownerDocument:{elementFromPoint:()=>this.covered?{}:this.element}}}
 async isVisible(){return this.visible}async getAttribute(){return this.src}async boundingBox(){return this.box}async evaluate(fn,arg){this.element.src=this.src;this.element.currentSrc=this.src;this.element.ownerDocument.createElement=()=>({getContext:()=>({drawImage:()=>{}}),toDataURL:()=>{this.captures.push({type:'png',bitmapOnly:true});this.onBitmap?.();return'data:image/png;base64,'+this.bytes.toString('base64')}});return fn(this.element,arg)}async screenshot(){throw Error('A QR route must never capture rendered page pixels')}
}
class Context extends EventEmitter{
 constructor(page){super();this.page=page}setDefaultTimeout(){}setDefaultNavigationTimeout(){}async clearPermissions(){}async route(){}async routeWebSocket(){}
 async newPage(){this.emit('page',this.page);return this.page}async close(){await this.page.close()}
}
class Browser extends EventEmitter{
 constructor(page){super();this.context=new Context(page)}async newContext(){return this.context}async close(){this.emit('disconnected')}
}
async function fixture(){let now=0;const page=new Page(),browser=new Browser(page);const manager=new BrowserManager({environment:{CHROMIUM_SANDBOX:'false'},launch:async()=>browser,now:()=>now,networkPolicy:async()=>false});await manager.create(id);return{page,manager,setNow:value=>{now=value},close:()=>manager.stop()}}

test('only the exact official QR iframe and image qualify; ordinary phone-scanning text is not a challenge',async()=>{
 const page=new Page();page.qr.texts=['请使用手机扫码登录'];assert.equal((await inspectLoginPage(page)).phase,'qr');
 page.qr.target='https://work.weixin.qq.com.evil.invalid'+QR_FRAME_PATH;assert.equal((await inspectLoginPage(page)).phase,'unknown');
 page.qr.target=origin+QR_FRAME_PATH;page.qr.images[0].src='https://unrelated.invalid/qrcode';assert.equal((await inspectLoginPage(page)).phase,'unknown');
 page.qr.images[0].src=origin+QR_IMAGE_PATH;page.qr.visible=false;assert.equal((await inspectLoginPage(page)).phase,'unknown');
});
test('scan confirmation, SMS, unknown editable challenges and overlays prevent capture and refresh',async()=>{
 const f=await fixture();try{
  for(const text of ['已扫码','请在手机上确认登录','短信安全验证','请输入验证码']){
   f.page.qr.texts=[text];assert.deepEqual(await f.manager.loginState(id),{phase:'verification',qrAgeMs:null,expired:false});
   await assert.rejects(f.manager.qrcode(id),{status:409});await assert.rejects(f.manager.refreshQr(id),{code:'QR_REFRESH_FORBIDDEN'});
  }
  f.page.qr.texts=[];f.page.qr.inputs=[{isVisible:async()=>true}];assert.equal((await f.manager.loginState(id)).phase,'unknown');await assert.rejects(f.manager.refreshQr(id),{status:409});
  f.page.qr.inputs=[];f.page.qr.covered=true;assert.equal((await f.manager.loginState(id)).phase,'unknown');await assert.rejects(f.manager.qrcode(id),{status:409});await assert.rejects(f.manager.refreshQr(id),{status:409});
  f.page.qr.texts=['二维码已过期，请刷新'];assert.equal((await f.manager.loginState(id)).phase,'unknown');await assert.rejects(f.manager.refreshQr(id),{status:409});
  f.page.qr.covered=false;f.page.qr.texts=[];const foreign=new Frame('https://captcha.qq.com/unknown',f.page);f.page.frames=()=>[f.page,f.page.qr,foreign];assert.equal((await f.manager.loginState(id)).phase,'unknown');await assert.rejects(f.manager.qrcode(id),{status:409});await assert.rejects(f.manager.refreshQr(id),{status:409});
  assert.equal(f.page.qr.refreshes,0);assert.equal(f.page.qr.images[0].captures.length,0);assert.equal(f.page.fullScreenshots,0);
 }finally{await f.close()}
});
test('QR age uses first observation; refresh after an official expiry resets only QR age and preserves absolute session lifetime',async()=>{
 const f=await fixture();try{
  assert.deepEqual(await f.manager.loginState(id),{phase:'qr',qrAgeMs:0,expired:false});
  for(const now of [80000,160000,240000]){f.setNow(now);assert.equal((await f.manager.loginState(id)).qrAgeMs,now)}
  f.page.qr.texts=['二维码已过期，请刷新'];assert.deepEqual(await f.manager.loginState(id),{phase:'qr',qrAgeMs:240000,expired:true});await assert.rejects(f.manager.qrcode(id),{status:409});
  const session=f.manager.active;const state=await f.manager.refreshQr(id);assert.deepEqual(state,{phase:'qr',qrAgeMs:0,expired:false});assert.equal(f.page.qr.refreshes,1);assert.equal(f.manager.active,session);assert.equal(session.createdAt,0);assert.equal(session.expiresAt,SESSION_TTL);assert.equal(session.lastSeen,240000);
  f.setNow(240500);assert.equal((await f.manager.loginState(id)).qrAgeMs,500);
  f.page.qr.visible=false;f.page.texts=['退出登录'];assert.deepEqual(await f.manager.loginState(id),{phase:'authenticated',qrAgeMs:null,expired:false});await assert.rejects(f.manager.refreshQr(id),{status:409});
 }finally{await f.close()}
});
test('QR capture contains only the official image and rejects viewport/iframe clipping or invalid PNG sizes',async()=>{
 const f=await fixture();try{
  const image=f.page.qr.images[0],bytes=await f.manager.qrcode(id);assert.deepEqual(bytes,image.bytes);assert.equal(image.captures[0].type,'png');assert.equal(image.captures[0].bitmapOnly,true);assert.equal(f.page.fullScreenshots,0);
  for(const box of [{x:-1,y:150,width:192,height:192},{x:140,y:150,width:800,height:800},{x:390,y:150,width:192,height:192}]){image.box=box;await assert.rejects(f.manager.qrcode(id),{status:409})}
  image.box={x:140,y:150,width:192,height:192};image.bytes=png(MAX_QR_BYTES+1);await assert.rejects(f.manager.qrcode(id),{code:'QR_IMAGE_INVALID'});
  assert.throws(()=>validateQrPng(png(64,800,800)),{code:'QR_IMAGE_INVALID'});assert.throws(()=>validateQrPng(Buffer.alloc(64)),{code:'QR_IMAGE_INVALID'});
 }finally{await f.close()}
});
test('official rounded/clipped image corners may hit ancestors but the center must remain the image',async()=>{
 const f=await fixture();try{
  const image=f.page.qr.images[0],ancestor={contains:element=>element===image.element};
  image.element.ownerDocument.elementFromPoint=(x,y)=>x===136&&y===146?image.element:ancestor;
  assert.equal((await f.manager.loginState(id)).phase,'qr');assert.deepEqual(await f.manager.qrcode(id),image.bytes);
  image.element.ownerDocument.elementFromPoint=()=>ancestor;
  assert.equal((await f.manager.loginState(id)).phase,'unknown');await assert.rejects(f.manager.qrcode(id),{status:409});await assert.rejects(f.manager.refreshQr(id),{status:409});
 }finally{await f.close()}
});
test('a challenge appearing during image capture discards the bytes and leaves the login context intact',async()=>{
 const f=await fixture();try{
  const image=f.page.qr.images[0];image.onBitmap=()=>{f.page.qr.texts=['短信安全验证']};
  await assert.rejects(f.manager.qrcode(id),{code:'QR_CHANGED'});assert.equal(f.manager.active.closing,false);assert.equal(f.page.fullScreenshots,0);
  const state=JSON.stringify(await f.manager.loginState(id));assert.equal(state,JSON.stringify({phase:'verification',qrAgeMs:null,expired:false}));assert.ok(!state.includes('synthetic='));
 }finally{await f.close()}
});
test('cancelled QR inspection cannot return bytes or refresh a replacement session',async()=>{
 const f=await fixture();let release;try{
  f.manager.loginInspector=()=>new Promise(resolve=>{release=resolve});const pending=f.manager.qrcode(id);const check=assert.rejects(pending,{code:'SESSION_NOT_FOUND'});await f.manager.close(id);release({phase:'qr',expired:false,frame:f.page.qr,image:f.page.qr.images[0],fingerprint:'synthetic'});await check;assert.equal(f.page.qr.images[0].captures.length,0);assert.equal(f.page.qr.refreshes,0);
 }finally{await f.close()}
});
test('new login-state/QR/refresh routes remain authenticated, bounded, and never accept refresh parameters',async()=>{
 const key=randomBytes(32).toString('base64url');let refreshes=0;
 const state={phase:'qr',qrAgeMs:500,expired:false};
 const {server}=createServer({key,manager:{loginState:async()=>state,qrcode:async()=>png(),refreshQr:async()=>{refreshes++;return state},stop:async()=>{}}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+server.address().port,headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
 try{
  for(const path of ['login-state','qrcode','refresh-qr'])assert.equal((await fetch(base+'/sessions/'+id+'/'+path,{method:path==='refresh-qr'?'POST':'GET',...(path==='refresh-qr'?{headers:{'Content-Type':'application/json'},body:'{}'}:{})})).status,401);
  assert.equal((await fetch(base+'/sessions/'+id+'/login-state',{headers:{...headers,Origin:'https://unrelated.invalid'}})).status,401);
  assert.deepEqual(await(await fetch(base+'/sessions/'+id+'/login-state',{headers})).json(),state);
  const image=await fetch(base+'/sessions/'+id+'/qrcode',{headers});assert.equal(image.headers.get('content-type'),'image/png');assert.equal(image.headers.get('cache-control'),'no-store');assert.equal((await image.arrayBuffer()).byteLength,64);
  for(const body of ['{"url":"https://unrelated.invalid"}','[]','{"unexpected":true}'])assert.equal((await fetch(base+'/sessions/'+id+'/refresh-qr',{method:'POST',headers,body})).status,400);
  assert.equal((await fetch(base+'/sessions/'+id+'/refresh-qr',{method:'POST',headers,body:JSON.stringify({text:'x'.repeat(17000)})})).status,413);
  assert.equal(refreshes,0);assert.equal((await fetch(base+'/sessions/'+id+'/refresh-qr',{method:'POST',headers,body:'{}'})).status,200);assert.equal(refreshes,1);
 }finally{await new Promise(resolve=>server.close(resolve))}
});

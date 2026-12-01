// Offline synthetic DOM regression. No real QR, account, phone, OTP or server
// request is involved; the official URLs are fulfilled from local fixture data.
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {chromium} from 'playwright-core';
import {BrowserManager,SESSION_TTL} from '../src/manager.mjs';
import {START_URL} from '../src/policy.mjs';
import {QR_FRAME_PATH,QR_IMAGE_PATH,MAX_QR_BYTES} from '../src/login-state.mjs';
import {launchModeDetails} from '../src/launch.mjs';

function crc(bytes){let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=value&1?(value>>>1)^0xedb88320:value>>>1}return(value^0xffffffff)>>>0}
function chunk(kind,bytes){const name=Buffer.from(kind),result=Buffer.alloc(bytes.length+12);result.writeUInt32BE(bytes.length);name.copy(result,4);bytes.copy(result,8);result.writeUInt32BE(crc(Buffer.concat([name,bytes])),bytes.length+8);return result}
function fixturePng(){const width=192,header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(width,4);header[8]=8;header[9]=2;const rows=Buffer.alloc((width*3+1)*width);for(let y=0;y<width;y++)for(let x=0;x<width;x++){const color=((Math.floor(x/16)+Math.floor(y/16))%2)*255;const offset=y*(width*3+1)+1+x*3;rows.fill(color,offset,offset+3)}return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))])}
const image=fixturePng(),origin='https://work.weixin.qq.com',checks=[];
let now=0,frameLoads=0,blockedRequests=0;
const manager=new BrowserManager({now:()=>now,networkPolicy:async()=>false,launch:async options=>{
 const browser=await chromium.launch(options),newContext=browser.newContext.bind(browser);
 browser.newContext=async contextOptions=>{
  const context=await newContext(contextOptions),newPage=context.newPage.bind(context);
  context.newPage=async()=>{
   const page=await newPage();await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.href===START_URL){await route.fulfill({contentType:'text/html',body:`<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{position:absolute;left:80px;top:80px;width:420px;height:450px;border:0}</style><h1>SYNTHETIC LOGIN FIXTURE</h1><p>Private outer-page fixture must never be included in the QR crop.</p><iframe src="${origin+QR_FRAME_PATH}"></iframe>`});return}
    if(url.origin===origin&&url.pathname===QR_FRAME_PATH){frameLoads++;await route.fulfill({contentType:'text/html',body:`<!doctype html><meta charset="utf-8"><style>body{margin:0}img{display:block;width:192px;height:192px;margin:20px}</style><p id="status">请使用手机扫码登录</p><img src="${origin+QR_IMAGE_PATH}?synthetic=${frameLoads}">`});return}
    if(url.origin===origin&&url.pathname===QR_IMAGE_PATH){await route.fulfill({contentType:'image/png',body:image});return}
    blockedRequests++;await route.abort('blockedbyclient');
   });return page;
  };return context;
 };return browser;
}});
const id='synthetic_qr_regression_'+'a'.repeat(24);
try{
 assert.notEqual(process.getuid?.(),0);
 await manager.create(id);const session=manager.active,page=manager.currentPage(session);
 await page.frameLocator('iframe').locator('img').waitFor({state:'visible',timeout:5000});
 let frame=page.frames().find(candidate=>candidate.url().startsWith(origin+QR_FRAME_PATH));
 await frame.waitForFunction(()=>document.querySelector('img')?.complete&&document.querySelector('img')?.naturalWidth===192);
 assert.deepEqual(await manager.loginState(id),{phase:'qr',qrAgeMs:0,expired:false});
 const crop=await manager.qrcode(id);assert.ok(crop.length<=MAX_QR_BYTES);assert.equal(crop.readUInt32BE(16),192);assert.equal(crop.readUInt32BE(20),192);checks.push('official-url-image-only-PNG-crop-without-outer-page-content');
 await frame.locator('img').evaluate(element=>{element.style.borderRadius='50%'});assert.equal((await manager.loginState(id)).phase,'qr');assert.deepEqual(await manager.qrcode(id),crop);await frame.locator('img').evaluate(element=>{element.style.borderRadius='0'});checks.push('rounded-display-corners-preserve-safe-source-bitmap-export');
 const box=await frame.locator('img').boundingBox();
 await page.evaluate(({x,y})=>{const overlay=document.createElement('div');overlay.id='tiny-private-overlay';overlay.style.cssText=`position:absolute;left:${x+20}px;top:${y+20}px;width:40px;height:14px;background:red;z-index:100;font-size:8px`;overlay.textContent='PRIVATE';document.body.append(overlay)},box);
 // This overlay misses the corner/center visibility samples. Bitmap extraction
 // still returns exactly the original image, not those private rendered pixels.
 const isolated=await manager.qrcode(id);assert.deepEqual(isolated,crop);await page.locator('#tiny-private-overlay').evaluate(element=>element.remove());checks.push('small-overlay-text-cannot-enter-bitmap-PNG');
 await session.context.addCookies([{name:'synthetic_context_preserved',value:'fixture-only',url:START_URL}]);
 for(const value of [80000,160000,240000]){now=value;assert.equal((await manager.loginState(id)).qrAgeMs,value)}
 await frame.locator('#status').evaluate(element=>{element.textContent='二维码已过期，请刷新'});
 assert.equal((await manager.loginState(id)).expired,true);await assert.rejects(manager.qrcode(id),{status:409});
 await manager.refreshQr(id);frame=page.frames().find(candidate=>candidate.url().startsWith(origin+QR_FRAME_PATH));await frame.waitForFunction(()=>document.querySelector('img')?.complete&&document.querySelector('img')?.naturalWidth===192);
 assert.deepEqual(await manager.loginState(id),{phase:'qr',qrAgeMs:0,expired:false});assert.equal(frameLoads,2);assert.equal(manager.active,session);assert.equal(session.createdAt,0);assert.equal(session.expiresAt,SESSION_TTL);assert.ok((await session.context.cookies(START_URL)).some(cookie=>cookie.name==='synthetic_context_preserved'));checks.push('official-expiry-refresh-keeps-context-and-session-TTL');
 for(const prompt of ['已扫码','请在手机上确认登录','短信安全验证']){
  await frame.locator('#status').evaluate((element,text)=>{element.textContent=text},prompt);assert.equal((await manager.loginState(id)).phase,'verification');await assert.rejects(manager.refreshQr(id),{status:409});await assert.rejects(manager.qrcode(id),{status:409});
 }
 assert.equal(frameLoads,2);checks.push('scan-and-SMS-challenges-never-captured-or-refreshed');
 await frame.locator('#status').evaluate(element=>{element.textContent='请使用手机扫码登录';const input=document.createElement('input');input.id='challenge';input.placeholder='Synthetic private prompt';document.body.append(input)});
 assert.equal((await manager.loginState(id)).phase,'unknown');await assert.rejects(manager.refreshQr(id),{status:409});await frame.locator('#challenge').evaluate(element=>element.remove());
 await page.evaluate(()=>{const overlay=document.createElement('div');overlay.id='overlay';overlay.style.cssText='position:absolute;left:80px;top:80px;width:420px;height:450px;background:white;z-index:99';overlay.textContent='SYNTHETIC PRIVATE OVERLAY';document.body.append(overlay)});
 assert.equal((await manager.loginState(id)).phase,'unknown');await assert.rejects(manager.qrcode(id),{status:409});await assert.rejects(manager.refreshQr(id),{status:409});
 await frame.locator('#status').evaluate(element=>{element.textContent='二维码已过期，请刷新'});assert.equal((await manager.loginState(id)).phase,'unknown');await assert.rejects(manager.refreshQr(id),{status:409});
 await page.locator('#overlay').evaluate(element=>element.remove());await frame.locator('#status').evaluate(element=>{element.textContent='请使用手机扫码登录'});checks.push('unknown-editable-prompt-and-parent-overlay-including-expiry-refuse-capture-refresh');
 await page.evaluate(()=>{const challenge=document.createElement('iframe');challenge.id='unknown-challenge';challenge.srcdoc='<p>Unknown synthetic challenge</p>';challenge.style.cssText='left:700px;top:80px;width:200px;height:200px';document.body.append(challenge)});
 await page.locator('#unknown-challenge').waitFor({state:'visible'});assert.equal((await manager.loginState(id)).phase,'unknown');await assert.rejects(manager.refreshQr(id),{status:409});await assert.rejects(manager.qrcode(id),{status:409});await page.locator('#unknown-challenge').evaluate(element=>element.remove());checks.push('visible-unknown-challenge-frame-refuses-capture-refresh');
 await frame.locator('img').evaluate(element=>{element.style.marginLeft='350px'});assert.equal((await manager.loginState(id)).phase,'unknown');await assert.rejects(manager.qrcode(id),{status:409});checks.push('iframe-clipping-boundaries-refuse-capture');
 await page.locator('iframe').evaluate(element=>{element.style.display='none';const link=document.createElement('a');link.textContent='退出登录';document.body.append(link)});
 assert.deepEqual(await manager.loginState(id),{phase:'authenticated',qrAgeMs:null,expired:false});await assert.rejects(manager.refreshQr(id),{status:409});await assert.rejects(manager.qrcode(id),{status:409});checks.push('authenticated-page-cannot-be-captured-or-refreshed');
 assert.equal(blockedRequests,0);assert.equal((await manager.cookie(id)).cookie,null);
 console.log(JSON.stringify({ok:true,checks,...launchModeDetails(manager.launchOptions.chromiumSandbox),externalNetworkRequests:0,officialURLsIntercepted:true,actualAccountUsed:false,sendsMessages:false}));
}finally{await manager.stop()}

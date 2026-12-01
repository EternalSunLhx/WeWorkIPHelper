import {writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {chromium} from "playwright-core";
import {BrowserManager} from "../src/manager.mjs";
import {createNetworkPolicy} from "../src/policy.mjs";
import {launchModeDetails} from "../src/launch.mjs";
const allowed=new Set(),blocked=new Set(),blockedPaths=new Set();let namespaceDenied=false,stage="create-session";
const policy=createNetworkPolicy();
const manager=new BrowserManager({launch:async options=>{try{return await chromium.launch(options)}catch(error){namespaceDenied=/namespace|sandbox|operation not permitted/i.test(String(error));throw error}},networkPolicy:async(url,options)=>{const ok=await policy(url,options);try{const parsed=new URL(url);(ok?allowed:blocked).add(parsed.hostname);if(!ok)blockedPaths.add(parsed.hostname+parsed.pathname)}catch{}return ok}});
try{
 const id="anonymous-smoke-session-0000000000000000000001";
 const meta=await manager.create(id);
 stage="read-page";
 await new Promise(resolve=>setTimeout(resolve,2500));
 const screenshot=await manager.screenshot(id);
 const page=manager.currentPage(manager.active);
 const title=await page.title();
 const text=(await page.locator('body').innerText()).replace(/https?:\/\/\S+/g,'[URL]').slice(0,350);
 const qr=await page.locator('img').evaluateAll(images=>images.filter(image=>image.src.includes('/qrcode')||image.alt.includes('二维码')).map(image=>({loaded:image.complete&&image.naturalWidth>0,width:image.naturalWidth,height:image.naturalHeight})));
 const frames=[];for(const frame of page.frames()){let origin='opaque',path='';try{const u=new URL(frame.url());origin=u.origin;path=u.pathname}catch{}frames.push({origin,path,images:await frame.locator('img').evaluateAll(images=>images.map(image=>({loaded:image.complete&&image.naturalWidth>0,width:image.naturalWidth,height:image.naturalHeight,qrContainer:!!image.closest('[id*=qrcode],[class*=qrcode]')}))),canvases:await frame.locator('canvas').count()})}
 const capture=await manager.cookie(id);
 stage="crop-login-qr";
 const loginState=await manager.loginState(id);
 if(loginState.phase!=="qr"||loginState.expired)throw Error("Public QR fixture not ready");
 const qrCrop=await manager.qrcode(id);
 stage="refresh-login-qr";
 const originalExpiry=meta.expiresAt;
 await manager.refreshQr(id);
 await new Promise(resolve=>setTimeout(resolve,2500));
 const replacementCrop=await manager.qrcode(id);
 const qrChanged=createHash("sha256").update(qrCrop).digest("hex")!==createHash("sha256").update(replacementCrop).digest("hex");
 if(!qrChanged||manager.get(id).expiresAt!==originalExpiry)throw Error("QR refresh did not replace the image while preserving the deadline");
 stage="save-screenshot";
 writeFileSync("/tmp/wework-anonymous-smoke.jpg",screenshot,{mode:0o600});
 stage="report";
 console.log(JSON.stringify({ok:true,width:meta.width,height:meta.height,screenshotBytes:screenshot.length,jpeg:screenshot[0]===255&&screenshot[1]===216,title,anonymousPageText:text,qrImages:qr,frames,qrCropBytes:qrCrop.length,qrChanged,loginPhase:loginState.phase,cookieAvailable:capture.cookie!==null,allowedHosts:[...allowed].sort(),blockedHosts:[...blocked].sort(),blockedPaths:[...blockedPaths].sort(),...launchModeDetails(manager.launchOptions.chromiumSandbox),evidence:"requested-configuration-only",actualAccountUsed:false}));
}catch(error){
 console.log(JSON.stringify({ok:false,code:"SMOKE_FAILED",stage,errorType:error?.constructor?.name||"Error",namespaceDenied,...launchModeDetails(manager.launchOptions.chromiumSandbox),evidence:"requested-configuration-only",actualAccountUsed:false}));
 process.exitCode=1;
}finally{await manager.stop()}

import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {typeRemoteText} from '../src/keyboard.mjs';
import {WorkerError} from '../src/errors.mjs';
import {chromiumLaunchOptions,launchModeDetails} from '../src/launch.mjs';

// Entirely synthetic login fields. No WeCom navigation, account, real OTP,
// verification submission, external requests, or Cookie capture is involved.
const fixture=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<form id="fixture"><div id="otp">${Array.from({length:6},(_,index)=>`<input aria-label="digit ${index+1}" maxlength="1" inputmode="numeric">`).join('')}</div>
<input id="phone" type="tel"><textarea id="unicode"></textarea><button id="verify" disabled>验证</button></form>
<script>
(()=>{
window.events=[];window.submissions=0;
const fields=[...document.querySelectorAll('#otp input')];
document.querySelector('#fixture').addEventListener('submit',event=>{event.preventDefault();window.submissions++});
for(const kind of ['keydown','keypress','input','keyup'])document.addEventListener(kind,event=>{
 window.events.push({kind,id:event.target.id||event.target.getAttribute('aria-label'),key:event.key});
});
fields.forEach((field,index)=>field.addEventListener('keyup',event=>{
 if(/^[0-9]$/.test(event.key)&&field.value&&fields[index+1])fields[index+1].focus();
 document.querySelector('#verify').disabled=!fields.every(input=>/^[0-9]$/.test(input.value));
}));
})();
</script></html>`;

let browser,browserServer;
const launchOptions=chromiumLaunchOptions();
const checks=[];
try{
 assert.notEqual(process.getuid?.(),0,'Run this regression with the production non-root user');
 browserServer=await chromium.launchServer({...launchOptions,host:'127.0.0.1',port:0});
 const noSandboxFlagPresent=browserServer.process().spawnargs.includes('--no-sandbox');
 assert.equal(noSandboxFlagPresent,!launchOptions.chromiumSandbox,'Actual Chromium flag must match the explicitly requested mode');
 browser=await chromium.connect(browserServer.wsEndpoint());
 const context=await browser.newContext({viewport:{width:1280,height:800},permissions:[],acceptDownloads:false,serviceWorkers:'block'});
 let requests=0;
 context.on('request',()=>requests++);
 await context.route('**/*',route=>route.abort());
 const page=await context.newPage();
 const fixtureErrors=[];page.on('pageerror',error=>fixtureErrors.push(error.message));
 const reset=async()=>{await page.setContent(fixture);await page.locator('#otp input').first().focus()};
 const values=()=>page.locator('#otp input').evaluateAll(inputs=>inputs.map(input=>input.value));
 await reset();
 await page.keyboard.insertText('123456');
 assert.notEqual((await values()).join(''),'123456');
 assert.deepEqual(await values(),['1','','','','','']);
 assert.equal((await page.evaluate(()=>window.events)).filter(event=>event.kind==='keyup').length,0);
 checks.push('old-bulk-insert-reproduces-six-cell-truncation');

 await reset();
 await typeRemoteText(page,'123456');
 assert.deepEqual(await values(),['1','2','3','4','5','6']);
 const events=await page.evaluate(()=>window.events);
 for(const kind of ['keydown','keypress','input','keyup'])assert.equal(events.filter(event=>event.kind===kind).length,6,kind);
 assert.equal(await page.locator('#verify').isDisabled(),false);
 assert.equal(await page.evaluate(()=>window.submissions),0);
 checks.push('same-production-helper-types-six-cells-with-key-events-and-focus-advance');

 await page.locator('#phone').focus();
 await typeRemoteText(page,'13800000000');
 assert.equal(await page.locator('#phone').inputValue(),'13800000000');
 await page.keyboard.press('Control+A');await page.keyboard.press('Backspace');
 await typeRemoteText(page,'123');await page.keyboard.press('ArrowLeft');await page.keyboard.press('Delete');
 assert.equal(await page.locator('#phone').inputValue(),'12');
 await page.keyboard.press('Tab');
 assert.equal(await page.locator('#unicode').evaluate(element=>element===document.activeElement),true);
 await page.keyboard.press('Shift+Tab');
 assert.equal(await page.locator('#phone').evaluate(element=>element===document.activeElement),true);
 checks.push('phone-edit-delete-and-forward-reverse-tab');

 await page.locator('#unicode').focus();
 await typeRemoteText(page,'中文🙂abc\n\t');
 assert.equal(await page.locator('#unicode').inputValue(),'中文🙂abc\n\t');
 assert.equal(await page.evaluate(()=>window.submissions),0);
 checks.push('unicode-ime-commit-and-pasted-controls-stay-literal');

 await reset();let guards=0;
 await assert.rejects(typeRemoteText(page,'123456',{assertCurrent:()=>{if(++guards===4)throw new WorkerError(404,'SESSION_NOT_FOUND','Synthetic cancellation')}}),{code:'SESSION_NOT_FOUND'});
 assert.deepEqual(await values(),['1','2','','','','']);
 checks.push('cancellation-stops-remaining-characters');
 assert.equal(requests,0);
 assert.deepEqual(fixtureErrors,[]);
 console.log(JSON.stringify({ok:true,checks,...launchModeDetails(launchOptions.chromiumSandbox),noSandboxFlagPresent,evidence:'launch-option-and-process-flag',uid:process.getuid(),networkRequests:requests,actualAccountUsed:false}));
 await context.close();
}finally{await browser?.close();await browserServer?.close()}

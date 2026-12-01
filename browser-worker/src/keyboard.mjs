import {WorkerError} from "./errors.mjs";

export const TEXT_DELAY_MS=8,TEXT_TIMEOUT_MS=20000;

// Dispatch one character at a time so maxlength=1 fields can advance focus on
// keyup, just as when the user types. Unicode stays intact at codepoint borders;
// Playwright commits non-US characters as input, matching completed IME text.
export async function typeRemoteText(page,text,{assertCurrent=()=>{},onTimeout=()=>{},delay=TEXT_DELAY_MS,timeout=TEXT_TIMEOUT_MS}={}){
 let expired=false,timer;
 const check=()=>{if(expired)throw new WorkerError(408,"TEXT_INPUT_TIMEOUT","文字输入超时，请重新打开浏览器会话");assertCurrent()};
 const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{
  expired=true;
  try{Promise.resolve(onTimeout()).catch(()=>{})}catch{}
  reject(new WorkerError(408,"TEXT_INPUT_TIMEOUT","文字输入超时，请重新打开浏览器会话"));
 },timeout)});
 const typing=(async()=>{
  for(const character of text){
   check();
   // Pasted line breaks/control characters must not become Enter/Tab shortcuts
   // that submit a verification form or navigate away from its input field.
   if(/^[\x00-\x1f\x7f]$/.test(character))await page.keyboard.insertText(character);
   else await page.keyboard.type(character,{delay});
   check();
  }
 })();
 try{await Promise.race([typing,deadline])}
 catch(error){if(error instanceof WorkerError)throw error;throw new WorkerError(502,"TEXT_INPUT_FAILED","文字输入失败，请重新选择输入框后再试")}
 finally{clearTimeout(timer)}
}

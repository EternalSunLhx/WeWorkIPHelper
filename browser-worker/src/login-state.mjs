import {WorkerError} from './errors.mjs';

const ORIGIN='https://work.weixin.qq.com';
export const QR_FRAME_PATH='/wework_admin/wwqrlogin/mng/login_qrcode';
export const QR_IMAGE_PATH='/wework_admin/wwqrlogin/mng/qrcode';
export const MAX_QR_BYTES=512*1024;
const VERIFICATION=[
 '已扫码','扫码成功','请在手机上确认登录','请在企业微信中确认登录','请在微信中确认登录',
 '请在手机上确认','请在手机端确认登录','短信安全验证','手机安全验证','手机号验证',
 '请输入短信验证码','请输入验证码','输入短信验证码',
 /^扫码成功[，,。]?\s*请在手机上确认登录[。！!]?$/,
];
const EXPIRED=[/^二维码(?:已)?(?:失效|过期)(?:[，,。！!]?\s*(?:请)?(?:点击)?刷新(?:二维码)?)?[。！!]?$/];
const unknown=()=>({phase:'unknown',expired:false,frame:null,image:null,fingerprint:null});
function official(value,path){try{const url=new URL(value);return url.origin===ORIGIN&&!url.username&&!url.password&&(!path||url.pathname===path)}catch{return false}}
async function visibleText(frame,labels){for(const label of labels)if(await frame.getByText(label,{exact:true}).first().isVisible())return true;return false}
async function visibleFrame(frame,page){if(frame===page.mainFrame())return true;return await (await frame.frameElement()).isVisible()}
function boxValid(box,width,height){return !!box&&Number.isFinite(box.x)&&Number.isFinite(box.y)&&box.x>=0&&box.y>=0&&box.width>=64&&box.height>=64&&box.width<=512&&box.height<=512&&Math.abs(box.width-box.height)<=2&&box.x+box.width<=width&&box.y+box.height<=height}

/** Only known official QR DOM is eligible. Returned locators never leave the worker. */
export async function inspectLoginPage(page){
 try{
  if(!official(page.url()))return unknown();
  const all=page.frames();if(all.length>24)return unknown();
  const frames=[];
  for(const frame of all){
   if(!await visibleFrame(frame,page))continue;
   if(!official(frame.url())){
    // A meaningful visible foreign/about:srcdoc frame can hold an unknown
    // challenge. Ignore only invisible/tiny tracking frames, never an input UI.
    const box=await(await frame.frameElement()).boundingBox();if(box&&box.width>4&&box.height>4)return unknown();
    continue;
   }
   frames.push(frame);
  }
  for(const frame of frames)if(await visibleText(frame,VERIFICATION))return {...unknown(),phase:'verification'};
  // Any unexplained editable prompt can contain a phone number, password or
  // verification challenge. Never capture/reload a QR behind that prompt.
  for(const frame of frames){
   const inputs=await frame.locator('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]), textarea, [contenteditable="true"], dialog[open], [role="dialog"], [aria-modal="true"]').all();
   if(inputs.length>50)return unknown();
   for(const input of inputs)if(await input.isVisible())return unknown();
  }
  const qrFrames=frames.filter(frame=>official(frame.url(),QR_FRAME_PATH));
  if(qrFrames.length!==1){
   if(!qrFrames.length&&await visibleText(page.mainFrame(),['退出登录']))return {...unknown(),phase:'authenticated'};
   return unknown();
  }
  const frame=qrFrames[0],expired=await visibleText(frame,EXPIRED);
  if(expired&&!await qrFrameSafe(frame,page))return unknown();
  const images=await frame.locator('img').all();if(images.length>20)return unknown();
  const candidates=[];
  for(const image of images){
   const src=await image.getAttribute('src');
   if(src&&official(new URL(src,frame.url()).href,QR_IMAGE_PATH)&&await image.isVisible())candidates.push({image,src:new URL(src,frame.url()).href});
  }
  if(candidates.length!==1)return expired?{phase:'qr',expired:true,frame,image:null,fingerprint:null}:unknown();
  const inspection={phase:'qr',expired,frame,image:candidates[0].image,fingerprint:candidates[0].src};
  if(!expired&&!await qrImageSafe(inspection,page))return unknown();
  return inspection;
 }catch{return unknown()}
}

async function parentFramesClear(frame,page,points){
 for(let current=frame;current&&current!==page.mainFrame();current=current.parentFrame()){
  const element=await current.frameElement(),bounds=await element.boundingBox();
  if(!bounds||points.some(([x,y])=>x<bounds.x||y<bounds.y||x>=bounds.x+bounds.width||y>=bounds.y+bounds.height))return false;
  const clear=await element.evaluate((el,{points,bounds})=>{
   const r=el.getBoundingClientRect(),dx=bounds.x-r.left,dy=bounds.y-r.top;
   return points.every(([x,y])=>el.ownerDocument.elementFromPoint(x-dx,y-dy)===el);
  },{points,bounds});if(!clear)return false;
 }
 return true;
}

/** Expiry overlays inside the official frame are fine; an outside dialog is not. */
export async function qrFrameSafe(frame,page,width=1280,height=800){
 try{
  if(!frame||frame===page.mainFrame())return false;
  const box=await(await frame.frameElement()).boundingBox();
  if(!box||box.x<0||box.y<0||box.width<64||box.height<64||box.x+box.width>width||box.y+box.height>height)return false;
  return await parentFramesClear(frame,page,[[box.x+2,box.y+2],[box.x+box.width-2,box.y+2],[box.x+2,box.y+box.height-2],[box.x+box.width-2,box.y+box.height-2],[box.x+box.width/2,box.y+box.height/2]]);
 }catch{return false}
}

/** Check the exact image and every ancestor iframe against clipping/overlays. */
export async function qrImageSafe(inspection,page,width=1280,height=800){
 try{
  if(inspection.phase!=='qr'||inspection.expired||!inspection.image)return false;
  const image=inspection.image,box=await image.boundingBox();if(!boxValid(box,width,height))return false;
  const imageOk=await image.evaluate(element=>{
   if(element.tagName!=='IMG'||!element.complete||element.naturalWidth<64||element.naturalHeight<64||element.naturalWidth!==element.naturalHeight)return false;
   const r=element.getBoundingClientRect();
   // The official page clips/rounds the displayed image corners: their hit
   // target may be the image's own ancestor. The center must still be the IMG;
   // unrelated overlays never qualify. PNG export uses only the source bitmap.
   const corners=[[r.left+2,r.top+2],[r.right-2,r.top+2],[r.left+2,r.bottom-2],[r.right-2,r.bottom-2]];
   return element.ownerDocument.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===element&&corners.every(([x,y])=>{const target=element.ownerDocument.elementFromPoint(x,y);return target===element||!!target?.contains(element)});
  });if(!imageOk)return false;
  const points=[[box.x+2,box.y+2],[box.x+box.width-2,box.y+2],[box.x+2,box.y+box.height-2],[box.x+box.width-2,box.y+box.height-2],[box.x+box.width/2,box.y+box.height/2]];
  return await parentFramesClear(inspection.frame,page,points);
 }catch{return false}
}

export function validateQrPng(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<24||bytes.length>MAX_QR_BYTES||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new WorkerError(413,'QR_IMAGE_INVALID','登录二维码图像无效或过大');
 const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
 if(width<64||height<64||width>512||height>512||Math.abs(width-height)>2)throw new WorkerError(413,'QR_IMAGE_INVALID','登录二维码图像边界不正确');
 return bytes;
}

/** Copy only the official image bitmap, never pixels from a page or overlay. */
export async function qrImagePng(inspection){
 let data;
 try{
  data=await inspection.image.evaluate(element=>{
   const url=new URL(element.currentSrc||element.src);
   if(url.origin!=='https://work.weixin.qq.com'||url.pathname!=='/wework_admin/wwqrlogin/mng/qrcode'||url.username||url.password)return null;
   const width=element.naturalWidth,height=element.naturalHeight;
   if(element.tagName!=='IMG'||!element.complete||width<64||height<64||width>512||height>512||width!==height)return null;
   const canvas=element.ownerDocument.createElement('canvas');canvas.width=width;canvas.height=height;
   const context=canvas.getContext('2d');if(!context)return null;
   context.drawImage(element,0,0);return canvas.toDataURL('image/png');
  });
 }catch{throw new WorkerError(409,'QR_IMAGE_UNAVAILABLE','官方登录二维码图像暂不可用')}
 const prefix='data:image/png;base64,';
 if(typeof data!=='string')throw new WorkerError(409,'QR_IMAGE_UNAVAILABLE','官方登录二维码图像暂不可用');
 if(data.length>prefix.length+4*Math.ceil(MAX_QR_BYTES/3)||!data.startsWith(prefix)||!/^[A-Za-z0-9+/]+={0,2}$/.test(data.slice(prefix.length)))throw new WorkerError(413,'QR_IMAGE_INVALID','登录二维码图像无效或过大');
 return validateQrPng(Buffer.from(data.slice(prefix.length),'base64'));
}

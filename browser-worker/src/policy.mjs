import {lookup} from "node:dns/promises";
import {isIP} from "node:net";
export const START_URL="https://work.weixin.qq.com/wework_admin/frame";
const NAV_HOSTS=new Set(["work.weixin.qq.com","open.work.weixin.qq.com","login.work.weixin.qq.com","open.weixin.qq.com","login.weixin.qq.com","wx.qq.com","login.wx.qq.com","ssl.ptlogin2.qq.com"]);
const RESOURCE_HOSTS=new Set(["js.aq.qq.com"]);
const RESOURCE_SUFFIXES=["weixin.qq.com","wx.qq.com","qpic.cn","gtimg.com","gtimg.cn","captcha.qq.com","captcha.qcloud.com"];
export function publicAddress(address){
 if(isIP(address)===4){const[a,b,c]=address.split(".").map(Number);return !(a===0||a===10||a===127||a>=224||a===100&&b>=64&&b<=127||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===168||b===0||b===88&&c===99)||a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113)}
 if(isIP(address)===6){const s=address.toLowerCase();return /^[23]/.test(s)&&!s.startsWith("2001:db8:")&&!s.startsWith("2001:0:")&&!s.startsWith("2001::")&&!s.startsWith("2001:10:")&&!s.startsWith("2001:20:")&&!s.startsWith("2001:2:")&&!s.startsWith("2002:")}
 return false;
}
export function allowedUrl(value,navigation=false,websocket=false){
 let u;try{u=new URL(value)}catch{return false}
 if(u.username||u.password||u.port||u.protocol!==(websocket?"wss:":"https:"))return false;
 const host=u.hostname.toLowerCase();
 return navigation?NAV_HOSTS.has(host):NAV_HOSTS.has(host)||RESOURCE_HOSTS.has(host)||RESOURCE_SUFFIXES.some(s=>host===s||host.endsWith("."+s));
}
export function createNetworkPolicy({lookupImpl=lookup,now=Date.now}={}){
 const cache=new Map();
 return async(value,{navigation=false,websocket=false}={})=>{
  if(!allowedUrl(value,navigation,websocket))return false;
  const host=new URL(value).hostname;const prior=cache.get(host);
  if(prior&&prior.expires>now())return prior.allowed;
  let allowed=false;try{const addresses=await lookupImpl(host,{all:true,verbatim:true});allowed=addresses.length>0&&addresses.every(x=>publicAddress(x.address))}catch{}
  if(cache.size>=100)cache.clear();cache.set(host,{allowed,expires:now()+5000});return allowed;
 };
}

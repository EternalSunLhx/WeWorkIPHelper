import {badRequest} from "./errors";
import {isPublicIPv4} from "./public-ip";
import {validateWebhookUrl} from "./notifications";
import type {Settings} from "./types";
export function record(value:unknown):Record<string,unknown>{if(!value||typeof value!=="object"||Array.isArray(value))throw badRequest();return value as Record<string,unknown>}
export function string(value:unknown,max=200){if(typeof value!=="string"||value.length>max||/[\x00-\x1f\x7f]/.test(value))throw badRequest();return value.trim()}
export function appId(value:unknown){const id=string(value,24);if(!/^\d{8,20}$/.test(id))throw badRequest("应用 ID 应为管理后台地址中的 8～20 位数字，不是 AgentID");return id}
export function bool(value:unknown){if(typeof value!=="boolean")throw badRequest();return value}
export function interval(value:unknown){if(typeof value!=="number"||!Number.isInteger(value)||value<1||value>1440)throw badRequest("检查间隔应为 1～1440 分钟");return value}
export function ipList(value:unknown){if(!Array.isArray(value)||value.length>100)throw badRequest("保留 IP 最多 100 项");const items=value.map(x=>string(x,15));if(items.some(x=>!isPublicIPv4(x)))throw badRequest("仅接受有效的公网 IPv4 地址");return [...new Set(items)]}
export function verifyName(value:unknown){const name=string(value,100);if(!/^WW_verify_[A-Za-z0-9]{1,80}\.txt$/.test(name))throw badRequest("验证文件名须为 WW_verify_字母数字.txt");return name}
export function verifyContent(value:unknown){const content=string(value,256);if(!/^[A-Za-z0-9_-]{1,256}$/.test(content))throw badRequest("验证文件内容应为企微提供的单行校验码");return content}
export function parsedSettings(value:unknown,current:Settings):{settings:Settings,secrets:Record<string,string>}{
 const input=record(value);const settings={...current};const secrets:Record<string,string>={};
 for(const key of ["autoUpdate","allowManagedIpReplace","webhookEnabled","qrNotificationEnabled","botEnabled"] as const)if(input[key]!==undefined)settings[key]=bool(input[key]);
 for(const key of ["checkIntervalMinutes","loginCheckIntervalMinutes"] as const)if(input[key]!==undefined)settings[key]=interval(input[key]);
 if(input.pinnedIps!==undefined)settings.pinnedIps=ipList(input.pinnedIps);
 if(input.botAllowedUsers!==undefined){if(!Array.isArray(input.botAllowedUsers)||input.botAllowedUsers.length>30)throw badRequest();settings.botAllowedUsers=[...new Set(input.botAllowedUsers.map(x=>{const id=string(x,64);if(!/^[A-Za-z0-9_.@-]{1,64}$/.test(id))throw badRequest("机器人成员 UserID 格式不正确");return id}))]}
 if(input.botNotificationChatId!==undefined){settings.botNotificationChatId=string(input.botNotificationChatId,128);if(settings.botNotificationChatId&&!/^[A-Za-z0-9_.@-]{1,128}$/.test(settings.botNotificationChatId))throw badRequest("机器人通知会话 ID 格式不正确")}
 for(const key of ["webhookUrl","botId","botSecret"] as const)if(input[key]!==undefined){const v=string(input[key],2048);if(v){if(key==="webhookUrl"){try{validateWebhookUrl(v)}catch{throw badRequest("仅接受企业微信官方机器人 Webhook 地址")}}secrets[key]=v}}
 if(settings.autoUpdate&&!settings.allowManagedIpReplace)throw badRequest("启用自动更新前，请确认可信 IP 列表的接管方式");
 if(settings.qrNotificationEnabled&&!settings.webhookEnabled)throw badRequest("推送登录二维码需要先启用群机器人 Webhook 通知");
 if(settings.botEnabled&&(!settings.botAllowedUsers.length||!settings.botNotificationChatId))throw badRequest("启用机器人必须填写允许的 UserID 和固定通知会话 ID");
 return {settings,secrets};
}

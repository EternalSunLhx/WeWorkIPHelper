export interface AppEntry {id:string;name:string;enabled:boolean;trustedIps:string[];updatedAt:string|null}
export interface Settings {autoUpdate:boolean;checkIntervalMinutes:number;loginCheckIntervalMinutes:number;pinnedIps:string[];allowManagedIpReplace:boolean;webhookEnabled:boolean;qrNotificationEnabled:boolean;botEnabled:boolean;botAllowedUsers:string[];botNotificationChatId:string}
export const defaultSettings:Settings={autoUpdate:false,checkIntervalMinutes:5,loginCheckIntervalMinutes:60,pinnedIps:[],allowManagedIpReplace:false,webhookEnabled:false,qrNotificationEnabled:false,botEnabled:false,botAllowedUsers:[],botNotificationChatId:""};
export type LogLevel="info"|"warn"|"error";
export interface LogEntry{id:number;at:string;level:LogLevel;event:string;message:string}
export interface LoginState{configured:boolean;valid:boolean|null;checkedAt:string|null}

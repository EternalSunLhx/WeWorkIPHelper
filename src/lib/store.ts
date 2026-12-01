import { DatabaseSync } from "node:sqlite";
import {existsSync,mkdirSync,readFileSync,writeFileSync,chmodSync,unlinkSync,lstatSync} from "node:fs";
import {resolve,join} from "node:path";
import {randomBytes} from "node:crypto";
import {encryptSecret,decryptSecret,randomToken,tokenHash} from "./crypto";
import {defaultSettings,type Settings,type AppEntry,type LogEntry,type LogLevel} from "./types";
export const SESSION_TTL=12*60*60*1000;
export class Store {
 readonly db:DatabaseSync; readonly key:Buffer; readonly dir:string;
 constructor(dir=process.env.DATA_DIR||resolve("data")){
  this.dir=resolve(dir);mkdirSync(this.dir,{recursive:true,mode:0o700});if(lstatSync(this.dir).isSymbolicLink())throw new Error("Data directory must not be a symlink");
  const keyPath=process.env.MASTER_KEY_FILE||join(this.dir,"master.key");const dbPath=join(this.dir,"helper.sqlite");
  if(!existsSync(keyPath)){if(existsSync(dbPath))throw new Error("Encryption key missing; restore the original key before starting");writeFileSync(keyPath,randomBytes(32),{flag:"wx",mode:0o600})}
  if(lstatSync(keyPath).isSymbolicLink()||existsSync(dbPath)&&lstatSync(dbPath).isSymbolicLink())throw new Error("Sensitive files must not be symlinks");
  this.key=readFileSync(keyPath);if(this.key.length!==32)throw new Error("Invalid encryption key");
  this.db=new DatabaseSync(dbPath);this.db.exec("PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;PRAGMA foreign_keys=ON;");
  this.db.exec(`CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS apps(id TEXT PRIMARY KEY,name TEXT NOT NULL,enabled INTEGER NOT NULL,trusted_ips TEXT NOT NULL DEFAULT '[]',updated_at TEXT);
   CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,expires INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS attempts(kind TEXT PRIMARY KEY,failures INTEGER NOT NULL,started INTEGER NOT NULL,blocked_until INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT NOT NULL,level TEXT NOT NULL,event TEXT NOT NULL,message TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS verification(name TEXT PRIMARY KEY,content TEXT NOT NULL);`);
  try{chmodSync(this.dir,0o700);chmodSync(dbPath,0o600);if(!process.env.MASTER_KEY_FILE)chmodSync(keyPath,0o600)}catch{if(process.platform!=="win32")throw new Error("Cannot secure data directory permissions")}
  if(!this.initialized&&!existsSync(join(this.dir,"setup-token")))writeFileSync(join(this.dir,"setup-token"),randomToken(),{mode:0o600,flag:"wx"});
 }
 close(){this.db.close()}
 transaction<T>(fn:()=>T):T{this.db.exec("BEGIN IMMEDIATE");try{const result=fn();this.db.exec("COMMIT");return result}catch(e){this.db.exec("ROLLBACK");throw e}}
 get(key:string):string|null{return (this.db.prepare("SELECT value FROM kv WHERE key=?").get(key) as {value:string}|undefined)?.value??null}
 set(key:string,value:string){this.db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key,value)}
 get initialized(){return this.get("password")!==null}
 setupToken(){return this.initialized?"":readFileSync(join(this.dir,"setup-token"),"utf8").trim()}
 finishSetup(passwordHash:string){return this.transaction(()=>{if(this.initialized)return false;this.set("password",passwordHash);return true})}
 removeSetupToken(){try{unlinkSync(join(this.dir,"setup-token"))}catch{}}
 secret(name:string){const ciphertext=this.get("secret:"+name);return ciphertext?decryptSecret(this.key,name,ciphertext):""}
 setSecret(name:string,value:string){if(value)this.set("secret:"+name,encryptSecret(this.key,name,value));else this.db.prepare("DELETE FROM kv WHERE key=?").run("secret:"+name)}
 settings():Settings{const saved=this.get("settings");return {...defaultSettings,...(saved?JSON.parse(saved):{})}}
 setSettings(value:Settings){this.set("settings",JSON.stringify(value))}
 apps():AppEntry[]{return (this.db.prepare("SELECT * FROM apps ORDER BY name,id").all() as Array<{id:string,name:string,enabled:number,trusted_ips:string,updated_at:string|null}>).map(x=>({id:x.id,name:x.name,enabled:!!x.enabled,trustedIps:JSON.parse(x.trusted_ips),updatedAt:x.updated_at}))}
 addApp(id:string,name:string,enabled:boolean){return this.db.prepare("INSERT OR IGNORE INTO apps(id,name,enabled) VALUES(?,?,?)").run(id,name,enabled?1:0).changes!==0}
 changeApp(id:string,name:string,enabled:boolean){return this.db.prepare("UPDATE apps SET name=?,enabled=? WHERE id=?").run(name,enabled?1:0,id).changes!==0}
 removeApp(id:string){return this.db.prepare("DELETE FROM apps WHERE id=?").run(id).changes!==0}
 recordAppIps(id:string,ips:string[]){this.db.prepare("UPDATE apps SET trusted_ips=?,updated_at=? WHERE id=?").run(JSON.stringify(ips),new Date().toISOString(),id)}
 createSession(now=Date.now()){const token=randomToken();this.db.prepare("DELETE FROM sessions WHERE expires<=?").run(now);this.db.prepare("INSERT INTO sessions(hash,expires) VALUES(?,?)").run(tokenHash(token),now+SESSION_TTL);this.db.exec("DELETE FROM sessions WHERE rowid NOT IN(SELECT rowid FROM sessions ORDER BY expires DESC LIMIT 10)");return token}
 session(token:string,now=Date.now()){if(!/^[A-Za-z0-9_-]{43}$/.test(token))return null;const hash=tokenHash(token);return this.db.prepare("SELECT hash,expires FROM sessions WHERE hash=? AND expires>?").get(hash,now) as {hash:string,expires:number}|undefined??null}
 revoke(token:string){this.db.prepare("DELETE FROM sessions WHERE hash=?").run(tokenHash(token))}
 revokeAll(){this.db.exec("DELETE FROM sessions")}
 locked(kind:string,now=Date.now()){const x=this.db.prepare("SELECT blocked_until FROM attempts WHERE kind=?").get(kind) as {blocked_until:number}|undefined;return !!x&&x.blocked_until>now}
 failed(kind:string,now=Date.now()){this.transaction(()=>{const x=this.db.prepare("SELECT * FROM attempts WHERE kind=?").get(kind) as {failures:number,started:number,blocked_until:number}|undefined;const started=x&&now-x.started<600000?x.started:now;const failures=started===x?.started?x.failures+1:1;this.db.prepare("INSERT INTO attempts VALUES(?,?,?,?) ON CONFLICT(kind) DO UPDATE SET failures=excluded.failures,started=excluded.started,blocked_until=excluded.blocked_until").run(kind,failures,started,failures>=5?now+600000:0)})}
 clearFailures(kind:string){this.db.prepare("DELETE FROM attempts WHERE kind=?").run(kind)}
 log(level:LogLevel,event:string,message:string){const safe=message.replace(/(cookie|secret|password|token|authorization)\s*[:=]\s*[^\s,;]+/gi,"$1=[REDACTED]").replace(/https?:\/\/\S+/g,"[URL]").replace(/[\r\n\x00-\x1f]/g," ").slice(0,300);this.transaction(()=>{this.db.prepare("INSERT INTO logs(at,level,event,message) VALUES(?,?,?,?)").run(new Date().toISOString(),level,event.replace(/[^a-z0-9_.-]/gi,"").slice(0,60),safe);this.db.exec("DELETE FROM logs WHERE id NOT IN(SELECT id FROM logs ORDER BY id DESC LIMIT 1000)")})}
 logs():LogEntry[]{return this.db.prepare("SELECT * FROM logs ORDER BY id DESC LIMIT 100").all() as unknown as LogEntry[]}
 verification(){return this.db.prepare("SELECT name,content FROM verification ORDER BY name").all() as Array<{name:string,content:string}>}
 putVerification(name:string,content:string){this.db.prepare("INSERT INTO verification VALUES(?,?) ON CONFLICT(name) DO UPDATE SET content=excluded.content").run(name,content)}
 deleteVerification(name:string){this.db.prepare("DELETE FROM verification WHERE name=?").run(name)}
 loginState(){const s=this.get("login-state");return {configured:!!this.get("secret:cookie"),valid:null,checkedAt:null,...(s?JSON.parse(s):{})}}
 setLoginState(valid:boolean|null){this.set("login-state",JSON.stringify({valid,checkedAt:new Date().toISOString()}))}
}

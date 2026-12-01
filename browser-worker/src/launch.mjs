import {WorkerError} from './errors.mjs';

/** Only an explicit false enables compatibility mode; there is no automatic fallback. */
export function chromiumLaunchOptions(environment=process.env){
 const value=environment.CHROMIUM_SANDBOX;
 if(value!==undefined&&value!=='true'&&value!=='false')throw new WorkerError(500,'INVALID_BROWSER_CONFIGURATION','CHROMIUM_SANDBOX 必须精确填写 true 或 false');
 return {headless:true,chromiumSandbox:value!=='false',timeout:20000,args:['--force-webrtc-ip-handling-policy=disable_non_proxied_udp']};
}

/** These fields report requested configuration, never a complete runtime sandbox audit. */
export function launchModeDetails(chromiumSandbox){
 if(typeof chromiumSandbox!=='boolean')throw new WorkerError(500,'INVALID_BROWSER_CONFIGURATION','浏览器启动配置不正确');
 return {chromiumSandbox,mode:chromiumSandbox?'sandbox-requested':'nas-compatibility',runtimeSandboxVerified:false};
}

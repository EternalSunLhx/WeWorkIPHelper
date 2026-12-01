import {chromium} from "playwright-core";
import {chromiumLaunchOptions,launchModeDetails} from "../src/launch.mjs";
const options=chromiumLaunchOptions();let browserServer;
try{browserServer=await chromium.launchServer({...options,host:"127.0.0.1",port:0});const noSandboxFlagPresent=browserServer.process().spawnargs.includes("--no-sandbox");if(noSandboxFlagPresent!==!options.chromiumSandbox)throw Error();console.log(JSON.stringify({ok:true,...launchModeDetails(options.chromiumSandbox),noSandboxFlagPresent,evidence:"launch-option-and-process-flag"}))}catch{console.log(JSON.stringify({ok:false,...launchModeDetails(options.chromiumSandbox),evidence:"requested-configuration-only"}));process.exitCode=1}finally{await browserServer?.close()}

import {Store} from "./store";import {Engine} from "./engine";
import {prepareBrowserWorkerControl} from "./browser-login";
const holder=globalThis as unknown as {weworkRuntime?:{store:Store,engine:Engine}};
export function getRuntime(){if(!holder.weworkRuntime){const store=new Store();const engine=new Engine(store);holder.weworkRuntime={store,engine};prepareBrowserWorkerControl();console.info("[IP 助手] 本地数据目录已就绪。首次初始化请读取数据目录内的 setup-token 文件。");if(process.env.DISABLE_SCHEDULER!=="1")engine.start()}return holder.weworkRuntime}

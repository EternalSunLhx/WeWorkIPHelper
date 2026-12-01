import {Store} from "./store";import {Engine} from "./engine";
import {prepareBrowserWorkerControl,getBrowserLoginManager} from "./browser-login";
import {LoginQrNotifications} from "./login-qr-notifications";
const holder=globalThis as unknown as {weworkRuntime?:{store:Store,engine:Engine,loginQr:LoginQrNotifications}};
export function getRuntime(){if(!holder.weworkRuntime){const store=new Store();const engine=new Engine(store);prepareBrowserWorkerControl();const loginQr=new LoginQrNotifications(store,engine,getBrowserLoginManager(store,engine));engine.setLoginQrController(loginQr);holder.weworkRuntime={store,engine,loginQr};console.info("[IP 助手] 本地数据目录已就绪。首次初始化请读取数据目录内的 setup-token 文件。");if(process.env.DISABLE_SCHEDULER!=="1")engine.start()}return holder.weworkRuntime}

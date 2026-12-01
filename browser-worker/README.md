# 群晖内的独立浏览器服务

此目录构建 `weworkiphelper-browser:1.0.0`。浏览器在群晖 Docker 中运行，使用者只需要打开主应用网页。主应用代理画面与输入，用户在企业微信原页面中完成扫码、手机号/短信验证或其他验证；服务不会绕过企业微信风控。

本服务不是通用远程桌面，也不提供任意 URL、任意脚本、文件上传或 CDP 控制接口。

## 固定版本

- Node.js 24 基础镜像：
  `node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530`
- `playwright-core:1.65.1`，使用锁文件安装。
- Chromium Headless Shell 159.0.8154.6，Playwright revision 1255。
- 安装中文 Noto CJK 字体，画面固定为 1280×800。

构建时只安装 Chromium Headless Shell，不安装 Firefox/WebKit。

## 与主应用一起部署

请使用项目根目录的 Compose，不要单独把 3001 端口映射到群晖或公网。服务只在 Compose 内部网络接受主应用的控制请求，没有 noVNC 或公开 WebSocket 端口。

主应用先生成 `control.key`，浏览器服务再启动：

- 文件路径：`/run/browser-control/control.key`。
- 主应用写入共享卷，浏览器服务只读挂载。
- 两个容器均使用 `1026:100`，密钥文件权限为 `0600`。
- 密钥为随机 32 字节的 43 字符 base64url 表示，不能填示例值或重复字符。
- 缺失、格式错误、符号链接或权限过宽的密钥文件会导致服务启动失败。
- `BROWSER_CONTROL_KEY_FILE` 可指定文件路径；密钥本身不通过环境变量传递。
- `BROWSER_WORKER_PORT` 默认为 3001，用户通常不需要修改。

运行限制：

- 非 root 用户，丢弃所有容器 capabilities。
- 只读根文件系统，`/tmp` 使用临时文件系统，建议 768 MiB。
- 建议独立 `shm_size: 256m`，不使用宿主机 IPC。
- 建议内存上限 1536 MiB。
- `no-new-privileges:true`。
- 配套群晖 Compose 显式设置 `CHROMIUM_SANDBOX: "false"`，不添加自定义 seccomp。
- 不挂载用户浏览器目录、群晖共享文件或 Docker socket。

## 沙箱与 seccomp

代码默认启用 Chromium 内部沙箱：未设置 `CHROMIUM_SANDBOX` 时为 `true`。配套群晖 Compose 则显式设置 `CHROMIUM_SANDBOX: "false"`，关闭内部沙箱，不要求宿主机加载自定义 seccomp。这是为当前目标 NAS 的兼容性选择，减少了浏览器内部防护，不能称为完整 Chromium 沙箱；服务不会根据启动错误自动切换模式。

非 root、只读根文件系统、`no-new-privileges:true`、`cap_drop: ALL`、内部控制接口鉴权及正常请求的允许域名检查仍保留。配置 ZIP 无需手工部署 profile 文件，镜像 `/app/security/` 仍保留原始及派生 profile、第三方声明和许可，供支持的主机选用。

在支持 Chromium 用户命名空间沙箱及自定义 seccomp 的主机上，可将 `/app/security/seccomp_profile.json` 另行保存为宿主机的 `browser-worker/seccomp_profile.json`，再为浏览器服务配置：

```yaml
environment:
  CHROMIUM_SANDBOX: "true"
security_opt:
  - no-new-privileges:true
  - seccomp=./browser-worker/seccomp_profile.json
```

这段为可选配置，不用于当前不支持自定义 seccomp 的 NAS；其余非 root、权限和卷配置仍沿用完整 Compose。

上游 Playwright 配置原件保存在 `seccomp_profile.upstream.json`：

- 来源：[固定提交的官方文件](https://github.com/microsoft/playwright/blob/ae935a43d9e376e4759548f6b3c6905c7b282333/utils/docker/seccomp_profile.json)
- SHA-256：`cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`

可选的 `seccomp_profile.json` 由 `scripts/derive-seccomp.py` 生成。相对上述原件只增加一条无 capabilities 条件的 `chroot` 系统调用许可：

- SHA-256：`64490b72410a759afb58c9e80b9c3ae314148dc6dfddf7aee740710305133168`。
- 原配置已有创建用户命名空间所需的 `clone/setns/unshare` 许可。
- 原配置的 `chroot` 许可依赖容器初始拥有 `CAP_SYS_CHROOT`，在 `cap_drop: ALL` 下会被移除，导致 Chromium 的命名空间沙箱启动失败。
- 新规则允许 Chromium 在它创建的用户命名空间内完成该操作，没有给容器增加任何 capabilities。
- 没有使用 `SYS_ADMIN`、`privileged`、`seccomp=unconfined` 或宿主机 IPC。

此前本机 WSL Docker 已验证启用沙箱并加载上述派生配置的组合可以显示企业微信官方登录二维码。当前目标群晖已确认不支持所用自定义 seccomp，因此新版配套 Compose 选择显式关闭内部沙箱；新版本在该 NAS 的实际启动与登录仍需用户验证。用户命名空间数量非零不代表完整沙箱条件已满足；启用模式启动失败时不会自动关闭沙箱。

配置文件许可证见 `THIRD-PARTY-LICENSE.txt`，来源及修改说明见 `THIRD_PARTY_NOTICES.md`。

## 会话与数据

- 整个服务同时只有一个浏览器会话。
- 主应用的群 Webhook 二维码通知与网页登录共用此会话；管理员点击“继续群二维码登录”时接管原会话，不重新扫码或重建当前短信验证页面。
- 单次最长 15 分钟；连续 90 秒未收到主应用的有效会话请求会关闭。
- 截图、元数据、输入和 Cookie 查询均作为会话心跳。
- 每次创建新的非持久化浏览器上下文，关闭后不保留浏览器登录目录。
- 已由网页创建或接管的交互会话，其刷新、关闭页面、退出主应用或修改凭据导致的取消由主应用协调；未接管的后台群二维码等待由主应用维护，服务仍独立执行超时清理。
- 启动中的会话取消后，稍后返回的浏览器也会关闭，不会复活旧会话。
- 最多允许 3 个官方域名页面/弹窗；后台页面导航不会抢走当前手机号验证弹窗。
- 不记录原始键盘输入、手机号、验证码、Cookie、截图内容或控制密钥。

群二维码通知由主应用负责开启、投递和维护等待流程。二维码通常约 5 分钟过期，未扫码时主应用约每 4 分钟更新；已扫码后的手机确认及短信验证不因定时换码而重启。本轮最长 15 分钟，到期停止，需管理员在概览手动发起下一轮。二维码仅投递到单独启用的群 Webhook，智能机器人仍发送文本告警。

Cookie 读取限定为适用于 `https://work.weixin.qq.com/wework_admin/frame` 的 Cookie。只有 `wwrtx.sid`、`wwrtx.ltype`、`wwrtx.refid` 都存在时才向内部主应用返回候选值；这只是格式上的完整性，主应用还必须访问企业微信验证，成功后才能加密保存。浏览器页面中有临时 Cookie 不代表用户已经完成手机验证。

## 网络限制

首次地址固定为企业微信管理后台，控制接口不接受调用方提供的地址。

正常主页面导航按明确列出的企业微信、微信登录域名检查。Playwright `route` / `routeWebSocket` 对正常资源请求检查腾讯 HTTPS 域名和相应 WSS 地址，并拒绝原始 IP、私网 DNS 结果、任意文件地址和非允许目标。TLS 证书验证保持启用。这些是应用层校验，不是宿主机防火墙，也不能保证浏览器进程遭到利用后仍只访问允许列表。

已观察到的匿名登录资源包括 `work.weixin.qq.com`、`wwcdn.weixin.qq.com` 和安全脚本域名 `js.aq.qq.com`。可选的 `cdn-go.cn/aegis/...` 统计脚本被拒绝，未影响测试中的二维码显示。这里的允许列表不是所有未来登录流程的兼容性保证，企业微信改版后可能需要重新审查具体官方目标。

## 内部 HTTP 协议

除 `GET /health` 外，所有请求必须携带控制密钥的 `Authorization: Bearer ...`。直接带浏览器 `Origin` 的请求也会被拒绝。主应用不能把该密钥返回给前端。

| 请求 | 用途 |
| --- | --- |
| `POST /sessions`，JSON `{id}` | 创建固定登录地址的独立会话 |
| `GET /sessions/:id` | 返回固定画面尺寸、到期时间及状态 |
| `GET /sessions/:id/screenshot` | 返回不缓存的 JPEG，最多 2 MiB |
| `POST /sessions/:id/input` | 有界的鼠标、拖动、文本、指定按键和滚动 |
| `GET /sessions/:id/cookie` | **仅内部主应用**读取候选 Cookie，不得向用户网页转发 |
| `DELETE /sessions/:id` | 关闭会话与独立浏览器 |

输入 JSON 请求体最多 16 KiB。文本最多 1024 字符，坐标限制在固定视口内。按键仅允许 Tab、Shift+Tab、Enter、Backspace、Delete、Escape、方向键、Home、End、Control+A。没有执行脚本、读取本地文件或修改浏览器启动参数的接口。

## 构建与验证

在项目根目录运行：

```sh
docker build --platform linux/amd64 -t weworkiphelper-browser:1.0.0 browser-worker
```

如果仅 BuildKit 网络不能解析官方 Debian 下载域名，而 WSL 主机网络正常，可在本地构建时加 `--network host`。这只是构建阶段的 DNS 排障方式，正式容器仍使用隔离网络；无需修改全局 Docker DNS 或关闭 TLS 校验。

测试：

```sh
cd browser-worker
npm ci --ignore-scripts
npm test
```

自动化测试覆盖鉴权、来源限制、超时与取消、并发启动、输入边界、截图大小、弹窗焦点、Cookie 范围与请求体上限。测试使用虚拟浏览器对象，不涉及真实账号。

项目根目录可运行：

```sh
CHROMIUM_SANDBOX=false bash browser-worker/scripts/smoke-container.sh
```

该验证只打开公开企业微信登录页面，检查兼容模式下的画面及二维码是否加载，不扫码、不登录账号、不输出 Cookie；支持沙箱的主机可明确设置 `CHROMIUM_SANDBOX=true` 测试启用模式。通过本机验证不等于群晖实机验证。测试截图仅保存到本机 `browser-worker/artifacts/`，测试会话关闭后二维码不再可用，不应放进发布包。

实际手机号验证、验证码、组织策略及最终真实 Cookie 导入，需要由用户在正式页面中完成联调。

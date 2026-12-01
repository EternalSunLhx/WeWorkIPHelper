# WeWorkIPHelper

企业微信可信 IP 助手。使用 Next.js 16 构建，部署在自己的服务器上，检测公网 IPv4，并更新所选企业微信应用的可信 IP。

在管理网页中打开完整浏览器，扫码并完成企业微信要求的短信或其他验证；登录凭据经服务端验证后自动加密保存。客户端无需安装辅助程序，也无需复制 Cookie。

[下载 Release](https://github.com/EternalSunLhx/WeWorkIPHelper/releases) · [构建记录](https://github.com/EternalSunLhx/WeWorkIPHelper/actions) · [安全说明](docs/SECURITY.md)

## 功能与验证范围

- 公网 IPv4 交叉检测：花生壳、IPIP、ITDOG 三个国内 HTTPS 来源，至少两个结果一致才继续更新。
- 完整浏览器登录：网页内直接点击、打字、粘贴和操作滑块，支持分格验证码输入；验证并保存成功后自动关闭登录窗口。
- 应用列表同步、手动添加及按应用启用；同步得到的新应用默认停用。
- 手动检查与定时更新，自动更新默认关闭；支持额外保留固定出口 IP。
- 可选群机器人 Webhook 通知，支持登录失效时推送并更新登录二维码；另有受成员白名单限制的机器人指令。
- 登录状态检查、清除凭据、管理密码修改、域名验证文件及有界运行日志。

**目前已在本地确认真实账号登录、凭据自动加密保存、应用列表同步，以及单个应用可信 IP 保存接口的成功确认。目标群晖已确认不支持所用的自定义 seccomp 配置；本版兼容配置关闭 Chromium 内部沙箱，新版本在该 NAS 上的启动和登录仍待用户验证，也尚未独立返回企微管理后台核对该次写入结果。** 首次使用应先手动运行并在企微后台核对，再开启自动更新。

企微登录及应用管理依赖其管理后台网页接口，不是具有稳定兼容承诺的开放 API。接口变化、管理员权限或风控都可能影响功能；本工具不会绕过企微的可信 IP、域名校验、短信验证或登录有效期限制，不能保证登录永久有效。

## Release 版本与下载内容

发布版本采用北京时间 `Asia/Shanghai`，格式为 **`YYYYMMDD-HHmm`**，精确到分钟。Release 镜像、文件名和部署配置使用同一个日期版本。

每个 Release 提供三个部署附件，GitHub 自动生成的源码下载除外：

| 附件 | 用途 |
| --- | --- |
| `weworkiphelper-YYYYMMDD-HHmm-linux-amd64.tar` | 双镜像归档，包含 `weworkiphelper:YYYYMMDD-HHmm` 和 `weworkiphelper-browser:YYYYMMDD-HHmm` |
| `weworkiphelper-YYYYMMDD-HHmm-synology-amd64.zip` | 群晖部署配置、说明及第三方声明；**不包含镜像或用户数据** |
| `SHA256SUMS` | 同一 Release 中上述 tar、zip 两个文件的 SHA-256 校验值 |

以下文档中的 `YYYYMMDD-HHmm` 均为占位符，请替换为实际下载的版本；从 Release ZIP 解压的 Compose 已填写对应镜像版本。主服务和浏览器服务必须使用同一 Release，不能只升级其中一个。

当前采用下载归档后导入的方式部署，本文不提供 Docker Hub 或 GHCR 镜像拉取地址。不要把本地镜像名当成已发布的注册表镜像。

## 群晖部署

### 1. 准备环境并校验下载

目标为支持 Container Manager / Docker 的 **Linux/amd64 群晖**。需要一个可用宿主机端口，以及能访问企业微信和检测源的出站 HTTPS 网络。

从同一个 Release 下载三个附件。在 Windows PowerShell 中计算两个归档的 SHA-256，并与 `SHA256SUMS` 对应行核对：

```powershell
Get-FileHash .\weworkiphelper-YYYYMMDD-HHmm-linux-amd64.tar -Algorithm SHA256
Get-FileHash .\weworkiphelper-YYYYMMDD-HHmm-synology-amd64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS
```

提供 `sha256sum` 的 Linux 环境也可将三个文件放在同一目录，执行：

```sh
sha256sum -c SHA256SUMS
```

解压 ZIP，保留其中的目录结构。镜像 tar 无需解压。

### 2. 导入两个镜像

在 Container Manager 中选择“映像 → 新增 → 从文件添加”，导入 tar；或使用群晖 SSH：

```sh
# 【修改】替换上传路径和实际日期版本。
sudo docker load -i /实际上传路径/weworkiphelper-YYYYMMDD-HHmm-linux-amd64.tar
```

一次导入会取得主服务和浏览器两个镜像。在映像列表确认两者均存在，且日期标签一致。

### 3. 创建目录并设置权限

全新部署建议使用：

```text
/volume1/docker/only-office/weworkiphelper/
├── compose.yaml
├── README.md
├── docs/
├── browser-worker/              # 随包浏览器说明及第三方声明
└── data/                        # 自行创建，不随部署包分发
    ├── helper.sqlite
    ├── master.key               # 加密密钥，升级和备份必须保留
    └── setup-token              # 仅初始化前存在
```

数据库运行时还可能产生 `helper.sqlite-wal` 和 `helper.sqlite-shm`。**已有部署请继续使用实际的数据目录及原密钥，不要为配合示例盲目改名或切换到空目录。**

在群晖 SSH 中用 `id 你的运行账号` 核对 UID/GID。示例使用 UID `1026`、GID `100`；若不同，修改下方命令及 Compose 中两个服务的 `user`。

```sh
# 以下为全新部署示例；【修改】目录、UID 和 GID。
sudo mkdir -p /volume1/docker/only-office/weworkiphelper/data
sudo chown 1026:100 /volume1/docker/only-office/weworkiphelper/data
sudo chmod 700 /volume1/docker/only-office/weworkiphelper/data
```

把 ZIP 中的 Compose 和说明文件复制到项目目录。本版群晖配置不使用自定义 seccomp，无需另外下载或手工部署 profile 文件。

### 4. 修改 Compose 并创建项目

优先修改 Release ZIP 内的 `compose.yaml`。不需要 `.env`，两个容器均使用 `restart: always`。

需要核对的值：

| 配置 | 怎样填写 |
| --- | --- |
| 两个 `image` 日期标签 | ZIP 已填好；手写配置时替换为已导入的同一日期版本 |
| 两个 `user` | 实际运行账号的 `UID:GID`，示例为 `1026:100` |
| `APP_ORIGIN` | 浏览器访问助手的完整来源，含协议和非默认端口，不含路径 |
| `ports` 左侧端口 | 群晖上未被占用的端口，示例为 `18093`；右侧 `3000` 保持不变 |
| 主服务数据挂载左侧路径 | 实际专用数据目录；升级时必须沿用原目录 |

完整示例：

```yaml
services:
  office-weworkiphelper:
    image: weworkiphelper:YYYYMMDD-HHmm # 【修改】实际 Release 日期版本
    container_name: office-weworkiphelper
    restart: always
    platform: linux/amd64
    user: "1026:100" # 【核对】实际 UID:GID；两个服务保持一致
    environment:
      TZ: Asia/Shanghai
      # 【修改】与浏览器访问地址完全一致；示例 IP 不可直接照抄。
      APP_ORIGIN: "http://192.168.1.100:18093"
      DATA_DIR: /app/data
      BROWSER_WORKER_URL: http://office-weworkiphelper-browser:3001
      BROWSER_CONTROL_DIR: /app/browser-control
    ports:
      - "18093:3000" # 【可修改】左侧宿主机端口
    volumes:
      # 【修改】实际目录；升级请保留原 data 路径及 master.key。
      - /volume1/docker/only-office/weworkiphelper/data:/app/data
      - browser-control:/app/browser-control
    read_only: true
    tmpfs:
      - /tmp:size=64m,mode=1777
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    init: true
    stop_grace_period: 30s
    logging:
      driver: json-file
      options:
        max-size: "5m"
        max-file: "2"

  office-weworkiphelper-browser:
    image: weworkiphelper-browser:YYYYMMDD-HHmm # 【修改】与主服务日期一致
    container_name: office-weworkiphelper-browser
    restart: always
    platform: linux/amd64
    user: "1026:100" # 【核对】与主服务一致
    depends_on:
      office-weworkiphelper:
        condition: service_healthy
    environment:
      TZ: Asia/Shanghai
      BROWSER_WORKER_PORT: "3001"
      BROWSER_CONTROL_KEY_FILE: /run/browser-control/control.key
      CHROMIUM_SANDBOX: "false" # 群晖兼容模式：显式关闭 Chromium 内部沙箱
    # 仅供主服务在 Docker 网络内访问，不映射宿主机端口。
    expose:
      - "3001"
    volumes:
      - browser-control:/run/browser-control:ro
    read_only: true
    tmpfs:
      - /tmp:size=768m,mode=1777
    shm_size: 256m
    mem_limit: 1536m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    init: true
    stop_grace_period: 30s
    logging:
      driver: json-file
      options:
        max-size: "5m"
        max-file: "2"

volumes:
  browser-control:
```

`browser-control` 为服务间控制密钥卷，由主服务初始化，浏览器服务只读使用，无需手工填写密钥。不要给浏览器服务增加宿主机端口、Docker socket 或个人浏览器资料挂载。

该 Compose 显式设置 `CHROMIUM_SANDBOX: "false"`，减少了浏览器内部防护，不能描述为完整的 Chromium 沙箱。非 root、只读文件系统、`no-new-privileges`、`cap_drop: ALL` 和正常页面请求的允许域名检查仍保留。代码在未设置此变量时默认启用沙箱；支持所需内核及自定义 seccomp 的主机可改为 `"true"`，再自行添加可选 profile，见 [浏览器服务说明](browser-worker/README.md)。原始、派生 profile 和第三方许可仍保留在镜像 `/app/security/` 中。

在 Container Manager 的“项目”中选择上述目录及 Compose 文件创建项目；或在该目录执行：

```sh
cd /volume1/docker/only-office/weworkiphelper
sudo docker compose up -d
sudo docker compose logs --tail=80 office-weworkiphelper
```

### 5. 初始化并登录助手

打开配置的访问地址，读取一次性初始化令牌：

```sh
sudo docker exec office-weworkiphelper cat /app/data/setup-token
```

将令牌填入页面，设置至少 12 个字符的独立管理密码。**没有默认管理密码。** 初始化成功后令牌文件会删除；随后使用刚设置的密码登录助手。初始化令牌不是企业微信凭据，完成初始化也不代表已登录企业微信。

### 6. 登录企业微信并配置更新

1. 在“运行概览 → 完整浏览器登录”点击“开启浏览器登录”，使用具有所需应用管理权限的企业微信账号扫码。
2. 如有手机号、短信或图形验证，在官方页面自行完成。点击画面中的输入框后可直接打字或粘贴；支持 Tab、Shift+Tab、Enter、退格、方向键及 Ctrl+A。按 Esc 释放远程键盘，再按 Esc 可取消窗口。
3. 验证并保存成功后，窗口自动关闭。若已进入企微后台但窗口未关闭，查看顶部阶段提示，点击“我已完成登录，重新验证”；该按钮复用当前会话，不跳过校验。
4. 概览上方“企业微信登录”卡片显示状态及上次检查时间，可检查登录状态，或在确认后清除凭据。页面不显示原始 Cookie，也不提供独立二维码或手动 Cookie 导入入口。
5. 到“应用管理”同步或添加应用，核对后仅启用需要维护的项目。

网页交互浏览器最长保留 15 分钟，页面心跳中断约 90 秒后结束；未接管的后台群二维码等待由服务维护，本轮上限同为 15 分钟。远程窗口内的“取消登录”仅取消本次临时会话；概览卡片的“清除凭据”才会删除已保存的企微登录态。

应用 ID 是企微管理后台应用详情地址栏中的管理 ID，可能是一串较长数字，**不是 AgentID**。管理后台入口为 [work.weixin.qq.com/wework_admin/frame](https://work.weixin.qq.com/wework_admin/frame)。

## 可信 IP 更新规则

**保存操作会替换所选应用的完整可信 IP 列表，不会自动读取并合并原白名单。**

先核对企微后台已有 IP，将其他服务器或固定出口填入“任务与通知 → 额外保留的可信 IPv4”，再勾选并保存“确认由助手维护完整可信 IP 列表”。未保存确认时，服务端拒绝手动和自动更新。最终列表为：

```text
额外保留的固定公网 IPv4 + 本次交叉确认的当前公网 IPv4
```

首次配置后，在“运行概览”执行一次“立即检查并更新”，并返回企微管理后台核对实际结果；确认正确后，再开启自动检查和可选通知。不要让两个 Helper 同时维护同一批应用。

默认公网 IP 检查间隔为 **5 分钟**，登录检查间隔为 **60 分钟**。自动 IP 更新默认关闭；已有凭据时，登录有效性按配置间隔检查。

公网 IP 仅从以下固定 HTTPS 地址取得，不发送企微 Cookie：

| 来源 | 地址 |
| --- | --- |
| 花生壳 Oray | `https://ddns.oray.com/checkip` |
| IPIP | `https://myip.ipip.net` |
| ITDOG | `https://4.itdog.cn/` |

至少两个来源必须返回相同的可公开路由 IPv4；只有一个有效结果、无一致结果或无法解析时停止更新，不用猜测结果继续。使用代理或多出口网络时，应自行确认检测源与企微请求使用相同公网出口。

## 访问地址与 HTTPS 反向代理

`APP_ORIGIN` 必须与浏览器地址栏的来源完全一致，只包含协议、主机和可选端口：

| 访问方式 | 示例 |
| --- | --- |
| 内网直连 | `http://192.168.1.100:18093` |
| HTTPS 域名 | `https://helper.example.com` |
| HTTPS 非标准端口 | `https://helper.example.com:16666` |

示例主机和域名需替换。`localhost` 与 `127.0.0.1` 不能混用。修改环境变量后要重新创建容器，单纯重启不会更新旧容器的配置。

反向代理应保留实际访问的 `Host`，包括非标准端口。不要把 `APP_ORIGIN` 填成容器内部地址，也不要通过关闭 Origin/CSRF 校验解决来源不匹配。项目不自动配置 DNS、证书或反向代理。

管理端建议只向受信任的内网或 VPN 开放，并使用受信任 HTTPS。HTTPS 来源使用 Secure 管理 Cookie；普通 HTTP 的密码、登录画面和输入仍受网络传输条件限制。

## 通知与域名验证

群机器人 Webhook 为可选通知功能，不必启用机器人指令。Webhook 只接受企业微信官方规范 HTTPS 地址，保存后不回显。

在“任务与通知 → 群机器人 Webhook 通知”中，可以单独开启“登录失效时推送登录二维码”，默认关闭。先启用 Webhook、填写地址并保存；开启二维码选项后，只有已有企微凭据被确认失效时才自动推送，不会在首次未登录或登录仍有效时自动发送。二维码发往该 Webhook 绑定的群，关闭 Webhook 时会同时关闭此选项。

登录二维码通常约 5 分钟过期。未扫码时，助手约每 4 分钟更新并推送新码；扫码后不再定时换码，以保留手机确认和短信验证。本轮最多等待 15 分钟，之后停止；可在“运行概览”点击“重新推送登录二维码”再发起一轮。已有等待或验证流程时不会重复推送，避免中断验证。

如扫码后需要在网页完成手机号或短信验证，在概览点击“继续群二维码登录”。页面会接管同一个浏览器会话，保留当前验证页面，验证通过后仍由服务器校验并加密保存凭据。概览显示的“本轮等待截止”是整个 15 分钟轮次的截止时间，不是单张二维码的有效期。

请将此功能用于受信任的群：有人扫码并完成确认后，该账号的管理后台登录态将授权给本 NAS 使用。登录二维码不应作为通用链接公开转发。

需要智能机器人指令时，还需配置 Bot ID、Bot Secret、允许执行指令的成员 UserID 和固定通知会话 ID；空白名单不放行。智能机器人仍只发送文本状态告警，不提供扫码登录，也不发送二维码或 Cookie；二维码选项仅适用于上面的群机器人 Webhook。管理员仍需亲自完成企业微信验证。

“域名验证”可保存企业微信提供的规范验证文件名及内容，在本站根路径提供对应纯文本，例如 `https://helper.example.com/WW_verify_xxxxxxxx.txt`。它不是任意文件上传入口，也不会绕过企微的域名归属或访问要求。

## 升级、备份与迁移

1. 记录实际的数据挂载路径、UID/GID 和 `APP_ORIGIN`，停止旧服务。
2. 完整备份专用 `data` 目录，包括数据库、可能存在的 WAL/SHM 文件及 **`master.key`**。停机备份避免仅复制运行中数据库造成不一致。
3. 下载、校验并导入同一新 Release 的 tar；同步更新 ZIP 中的部署文件和说明。
4. 把原有环境值和实际数据路径带入新 Compose，确认两个镜像标签一致，再创建容器。
5. 检查登录、应用及设置；先手动验证更新结果，再恢复自动任务。

从原本的 `weworkiphelper-next` 路径或本地构建部署升级时，可以继续挂载原目录。**不要因为公开镜像改名为 `weworkiphelper` 就移动、删除或重新初始化原数据。** 新旧容器名称不同也不应同时运行。

必须保留数据库对应的原密钥。不要删除密钥后沿用旧数据库；程序会拒绝这种情况。数据库与密钥默认在同一目录，取得完整备份的人同时具备解密条件，应将备份视为敏感资料。

从旧 Python Helper 迁移时，使用独立目录重新初始化、扫码和配置，不自动读取旧数据库或继承旧管理密码。确认新工具正常后，再由管理员停止旧工具。

本服务要求一个持续运行的 Node.js 进程、一个副本及独占数据目录。不要使用 serverless、自动休眠、多副本共享卷或集群多 worker 方式部署。

## 常见问题

| 现象 | 检查方式 |
| --- | --- |
| `bind: address already in use` | 宿主机端口已被占用。修改 `ports` 左侧端口；直连时同步修改 `APP_ORIGIN` 的端口并重新创建容器。 |
| `EACCES`、数据目录不可写 | 核对两个服务的 UID/GID、数据目录所有者及 DSM ACL。主服务需要写入 `/app/data` 和控制密钥卷；不要用开放整个共享目录的权限代替核对。 |
| 来源不匹配、登录后立即失效 | 核对浏览器协议、域名/IP、端口、`APP_ORIGIN`、反代 Host 和 HTTPS 证书；使用同一个地址重新登录。 |
| 浏览器服务未启用或无法取得画面 | 确认两个匹配镜像均已导入、主服务健康、浏览器容器运行、共享控制卷及内部服务地址正确。浏览器无需对外开放端口。 |
| 旧配置报自定义 seccomp 不受支持 | 使用本版配套 Compose，确认浏览器服务为 `CHROMIUM_SANDBOX: "false"` 且未添加自定义 seccomp；无需在 NAS 手工放置 profile。支持沙箱的其他主机可按浏览器说明单独配置。 |
| 已进入企微后台，窗口仍未关闭 | 查看窗口顶部验证阶段，点击“我已完成登录，重新验证”。服务端未确认并保存前，不会把网页跳转当成成功。 |
| `PUBLIC_IP_UNCONFIRMED` | 尚无至少两个一致的公网 IP 结果，查看检测源错误类别，检查 DNS、HTTPS 及网络出口。 |
| `PARTIAL_UPDATE` | 已进入企微更新阶段，但至少一个应用保存失败。核对失败应用、权限和受限错误码；失败项不会被本地记录为成功。 |
| 自动更新一段时间后失效 | 企业微信可能撤销登录态或要求额外验证；到概览重新登录。定时检查不能保证管理员登录永不过期。 |

保存接口仅接受已核对的确认响应：兼容不带状态码的 `data.reject_subadmin_ids: []`；矛盾错误码、失败标志或非空拒绝列表仍判失败。HTTP 200、空对象或未知 HTML 不能单独证明成功。接口确认与管理员独立回看实际 IP 列表是两项不同验证。

查看容器状态和最近日志：

```sh
sudo docker compose ps
sudo docker compose logs --tail=80 office-weworkiphelper office-weworkiphelper-browser
```

提交问题时提供版本、脱敏错误码和复现步骤；不要上传生产数据目录、密钥、Cookie、二维码、短信验证码或未脱敏日志。

## 源码开发与发布流程

推荐 Node.js 24 LTS，具体范围见 [package.json](package.json)。依赖由锁文件固定，使用 `npm ci`：

```powershell
npm ci
npm run check
```

`check` 包含类型检查、测试及生产构建。测试使用模拟上游，不应放入真实凭据或生产数据。

本地开发网页：

```powershell
$env:DATA_DIR = Join-Path (Get-Location) 'data-local'
$env:APP_ORIGIN = 'http://127.0.0.1:18093'
npm run dev
```

网页默认仅绑定本机 `127.0.0.1:18093`。单独启动 Web 不会同时启动配套 Chromium；完整登录联调仍需要浏览器服务及对应控制密钥配置。

源码中的 [compose.yaml](compose.yaml) 和本地构建脚本保留原开发标签 **`weworkiphelper-next:1.0.0` / `weworkiphelper-browser:1.0.0`**，区别于公开 Release 的日期标签。Linux/amd64 本地双镜像构建与导出可使用：

```powershell
.\scripts\build-synology.ps1
```

或在 Bash 中执行 `bash scripts/build-synology.sh`。需要可用的 Docker Linux 容器环境；仅安装 Node.js 无法生成镜像。使用本地脚本产物时配套使用源码 Compose，不要与 Release ZIP 中的日期镜像配置混用。

[GitHub Actions](https://github.com/EternalSunLhx/WeWorkIPHelper/actions) 在 `main` 推送或手动触发时执行检查和打包，发布日期版本及上述三个附件。当前不包含定时监控上游更新的流程；新版本内容及构建结果以 [Releases](https://github.com/EternalSunLhx/WeWorkIPHelper/releases) 和对应 Actions 记录为准。

## 安全与来源说明

主服务及浏览器采用非 root、只读根文件系统、权限收缩和独立控制密钥；敏感凭据加密存储且不回显。完整浏览器窗口绑定所属管理会话，直接输入仅在远程画面取得键盘焦点时启用，不自动读取剪贴板。详细边界见 [安全说明](docs/SECURITY.md)。这些措施不构成“绝对没有漏洞或后门”的保证。

功能及协议参考来源为 [gldl137/WeWorkIPHelper](https://github.com/gldl137/WeWorkIPHelper)。参考来源的授权状态不能仅由源码公开推定，本仓库不据此声明上游采用 MIT 等许可证，也不授予上游代码的额外再分发许可。第三方组件按各自许可证使用，浏览器相关说明见 [第三方声明](browser-worker/THIRD_PARTY_NOTICES.md) 及随附许可文件。

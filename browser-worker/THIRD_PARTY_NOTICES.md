# 第三方来源

`seccomp_profile.upstream.json` 原件来自 microsoft/playwright 的官方 Docker 配置，固定提交 `ae935a43d9e376e4759548f6b3c6905c7b282333`，原件 SHA-256 为 `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`。

来源：https://github.com/microsoft/playwright/blob/ae935a43d9e376e4759548f6b3c6905c7b282333/utils/docker/seccomp_profile.json

Apache License 2.0 全文保留在 `THIRD-PARTY-LICENSE.txt`。

`seccomp_profile.json` 是本地派生文件，仅增加无 capabilities 条件的 `chroot` 许可，理由及复现脚本见 README 和 `scripts/derive-seccomp.py`。该派生修改没有增加容器 capabilities；profile 本身不决定 Chromium 的启动模式。

新版群晖 Compose 通过 `CHROMIUM_SANDBOX: "false"` 显式关闭 Chromium 内部沙箱，不加载该 profile，也不要求在宿主机手工部署它。代码默认仍启用沙箱；支持的主机可另行选择 `"true"` 并加载此可选配置。原件、派生件、本声明和 `THIRD-PARTY-LICENSE.txt` 仍随镜像保存在 `/app/security/`，其来源、内容和许可不因默认部署方式改变。

Playwright-core 使用该包分发的许可证；Chromium 与字体等系统依赖的版权文件保留在镜像相应软件包目录中。

# 第三方来源与许可

本仓库发布独立实现的 WeWorkIPHelper 应用、测试与部署流程，目前尚未为项目自身指定统一开源许可证。公开仓库不代表这里替其他项目授予再分发许可。

## 功能参考

功能与企业微信网页接口协议参考 [gldl137/WeWorkIPHelper](https://github.com/gldl137/WeWorkIPHelper)，核对提交为 `d268900d3dcdf78795a99a57c9f7802630e876cf`。检查时未在该参考仓库找到明确的 `LICENSE` 文件，本仓库不声明它采用 MIT 或其他许可证，也不包含本地参考目录及原版 Python/前端文件。

## npm 依赖

主应用和浏览器服务的依赖版本分别锁定在根目录与 `browser-worker/` 的 `package-lock.json` 中，各依赖保留其自身许可。不能将某一个依赖的许可证理解为整个应用的许可证。

主应用镜像在构建时从实际安装的生产依赖收集许可、版权和 NOTICE 文件，保存在容器内 `/app/third-party-notices/`，并生成来源清单。该目录包含依赖本身分发的完整文本，而不是重新拟定许可内容。浏览器镜像保留安装的软件包及其许可文件；操作系统、Chromium、字体等系统软件的版权文件保留在各自安装目录。

## Playwright seccomp 配置

`browser-worker/seccomp_profile.upstream.json` 来自 [Microsoft Playwright 的固定提交](https://github.com/microsoft/playwright/blob/ae935a43d9e376e4759548f6b3c6905c7b282333/utils/docker/seccomp_profile.json)。

派生的 `seccomp_profile.json` 仅新增 Chromium 沙箱所需的 `chroot` 许可。来源哈希、修改说明及 Apache License 2.0 全文见：

- [浏览器第三方说明](browser-worker/THIRD_PARTY_NOTICES.md)
- [Apache License 2.0 原文](browser-worker/THIRD-PARTY-LICENSE.txt)
- [安全配置说明](browser-worker/README.md)

发布的群晖配置包保留上述配置原件、派生件、说明和许可证文件。
